import { and, or } from "@prisma/orm-postgres/orm-client";
import { db } from "../lib/db.js";
import { AppError, conflict, notFound, unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { parseUpdate } from "../lib/validation.js";
import { sendEmailInBackground } from "../lib/mailer.js";
import {
  adminSlotsQuerySchema,
  bookSchema,
  cancelBookingSchema,
  slotCreateSchema,
  slotUpdateSchema,
} from "../types/consultation.types.js";
import { confirmBooking, sendConfirmation } from "./consultation.booking.js";
import { consultationCancelledEmail, formatConsultationTime } from "./email.templates.js";
import { startPayment } from "./payment.service.js";

const log = logger.child({ module: "consultations" });

const MINUTE = 60_000;
/** How long a slot is held while the student is on Paystack's page. */
const HOLD_MINUTES = 30;
/** Slots starting sooner than this can't be booked, so there's time to prepare. */
const MIN_NOTICE_MINUTES = 60;

const slotFields = ["id", "title", "startsAt", "durationMinutes", "price"] as const;

/* ───────── Students ───────── */

/**
 * Times students can book: published, far enough ahead, not booked, and not held by someone
 * else who is paying. A student's own hold doesn't hide the slot from them (they may retry).
 */
async function openSlots(userId: string | null) {
  const now = new Date();
  const earliest = new Date(now.getTime() + MIN_NOTICE_MINUTES * MINUTE);
  return db.orm.public.ConsultationSlot.where((s) =>
    and(
      s.isPublished.eq(true),
      s.startsAt.gt(earliest),
      s.bookedAt.isNull(),
      userId
        ? or(s.heldUntil.isNull(), s.heldUntil.lt(now), s.heldByUserId.eq(userId))
        : or(s.heldUntil.isNull(), s.heldUntil.lt(now)),
    ),
  )
    .select(...slotFields)
    .orderBy((s) => s.startsAt.asc())
    .limit(300)
    .all();
}

/**
 * Books a slot. It's held for the student first, so nobody else can take it while they pay;
 * a free slot is confirmed at once, a paid one when Paystack confirms the payment.
 */
async function book(userId: string, body: unknown) {
  const { slotId, topic } = bookSchema.parse(body);
  const user = await db.orm.public.User.where({ id: userId }).select("id", "email").first();
  if (!user) throw unauthorized("Account no longer exists");

  const now = new Date();
  const slot = await db.orm.public.ConsultationSlot.where({ id: slotId })
    .select(...slotFields, "isPublished", "bookedAt")
    .first();
  if (!slot || !slot.isPublished) throw notFound("This consultation time isn't available.");
  if (slot.bookedAt) throw conflict("Sorry, someone has just booked this time. Please pick another one.");
  if (slot.startsAt.getTime() <= now.getTime() + MIN_NOTICE_MINUTES * MINUTE) {
    throw new AppError(409, "TOO_LATE", "This time is too soon to book. Please pick a later one.");
  }

  // Hold it: only succeeds if it isn't booked and isn't held by someone else.
  const held = await db.orm.public.ConsultationSlot.where((s) =>
    and(
      s.id.eq(slot.id),
      s.bookedAt.isNull(),
      or(s.heldUntil.isNull(), s.heldUntil.lt(now), s.heldByUserId.eq(userId)),
    ),
  )
    .select("id")
    .update({ heldUntil: new Date(now.getTime() + HOLD_MINUTES * MINUTE), heldByUserId: userId });
  if (!held) {
    throw conflict("Someone is booking this time right now. Please pick another one, or try again in a few minutes.");
  }

  const booking = await db.orm.public.ConsultationBooking.select("id").create({ slotId: slot.id, userId, topic });
  log.info({ event: "consultation.booking_started", userId, slotId: slot.id, bookingId: booking.id, price: slot.price }, "booking started");

  if (slot.price === 0) {
    const status = await db.transaction((t) => confirmBooking(t, booking.id, new Date()));
    if (status === "CONFIRMED") await sendConfirmation(booking.id);
    return { status: status ?? "PENDING", bookingId: booking.id };
  }

  try {
    const payment = await startPayment(
      user,
      { bookingId: booking.id, amount: slot.price },
      { consultation: slot.title, startsAt: slot.startsAt.toISOString(), bookingId: booking.id },
    );
    return { status: "PAYMENT_REQUIRED" as const, bookingId: booking.id, ...payment };
  } catch (err) {
    // Paystack couldn't start: let the time go so the student (or anyone) can try again.
    await db.orm.public.ConsultationSlot.where({ id: slot.id, heldByUserId: userId }).update({ heldUntil: null, heldByUserId: null });
    // The booking never got as far as a payment, so it isn't kept.
    await db.orm.public.ConsultationBooking.where({ id: booking.id }).delete();
    throw err;
  }
}

/** The student's consultations (unfinished checkouts left out). The call link only shows once confirmed. */
async function myBookings(userId: string) {
  const bookings = await db.orm.public.ConsultationBooking.where((b) =>
    and(b.userId.eq(userId), b.status.in(["CONFIRMED", "NEEDS_ATTENTION", "CANCELLED"])),
  )
    .select("id", "status", "topic", "confirmedAt", "cancelledAt", "createdAt")
    .include("slot", (s) => s.select("id", "title", "startsAt", "durationMinutes", "price", "meetingUrl"))
    .orderBy((b) => b.createdAt.desc())
    .all();
  return bookings.map((b) => ({
      ...b,
      slot: b.slot && { ...b.slot, meetingUrl: b.status === "CONFIRMED" ? b.slot.meetingUrl : null },
    }));
}

/* ───────── Admin ───────── */

/** Slots with their bookings. Upcoming includes anything that started in the last 24 hours. */
async function adminListSlots(query: unknown) {
  const { scope } = adminSlotsQuerySchema.parse(query);
  const cutoff = new Date(Date.now() - 24 * 60 * MINUTE);
  const slots = await db.orm.public.ConsultationSlot.where((s) => (scope === "upcoming" ? s.startsAt.gte(cutoff) : s.startsAt.lt(cutoff)))
    .orderBy((s) => (scope === "upcoming" ? s.startsAt.asc() : s.startsAt.desc()))
    .limit(300)
    .all();
  const ids = slots.map((s) => s.id);
  const bookings = ids.length
    ? await db.orm.public.ConsultationBooking.where((b) => and(b.slotId.in(ids), b.status.in(["CONFIRMED", "NEEDS_ATTENTION", "CANCELLED"])))
        .select("id", "slotId", "status", "topic", "confirmedAt", "cancelledAt", "createdAt")
        .include("user", (u) => u.select("id", "firstName", "lastName", "email", "phone"))
        .include("order", (o) => o.select("reference", "amount", "status"))
        .orderBy((b) => b.createdAt.asc())
        .all()
    : [];
  const now = Date.now();
  return slots.map((s) => ({
    ...s,
    isHeld: !s.bookedAt && Boolean(s.heldUntil && s.heldUntil.getTime() > now),
    bookings: bookings.filter((b) => b.slotId === s.id),
  }));
}

/** Refuses a slot that overlaps another one (there's one consultant, so times can't clash). */
async function assertNoOverlap(startsAt: Date, durationMinutes: number, exceptId?: string) {
  const end = startsAt.getTime() + durationMinutes * MINUTE;
  const nearby = await db.orm.public.ConsultationSlot.where((s) =>
    and(s.startsAt.lt(new Date(end)), s.startsAt.gt(new Date(startsAt.getTime() - 240 * MINUTE))),
  )
    .select("id", "startsAt", "durationMinutes", "title")
    .all();
  const clash = nearby.find(
    (s) => s.id !== exceptId && s.startsAt.getTime() + s.durationMinutes * MINUTE > startsAt.getTime(),
  );
  if (clash) {
    throw conflict(`This overlaps “${clash.title}” at ${formatConsultationTime(clash.startsAt)}.`);
  }
}

async function adminCreateSlots(body: unknown, adminId: string) {
  const { repeatWeeks, ...input } = slotCreateSchema.parse(body);
  if (input.startsAt.getTime() <= Date.now()) throw new AppError(400, "IN_THE_PAST", "Pick a time in the future.");
  const starts = Array.from({ length: repeatWeeks + 1 }, (_, week) => new Date(input.startsAt.getTime() + week * 7 * 24 * 60 * MINUTE));
  // Check every week first, so either all of them are created or none.
  for (const startsAt of starts) await assertNoOverlap(startsAt, input.durationMinutes);
  const created = [];
  for (const startsAt of starts) {
    created.push(await db.orm.public.ConsultationSlot.create({ ...input, startsAt }));
  }
  log.info({ event: "admin.consultation_slots_created", adminId, count: created.length }, "consultation slots created");
  return created;
}

async function adminUpdateSlot(id: string, body: unknown, adminId: string) {
  const input = parseUpdate(slotUpdateSchema, body);
  const slot = await db.orm.public.ConsultationSlot.where({ id }).select("id", "startsAt", "durationMinutes", "bookedAt", "heldUntil").first();
  if (!slot) throw notFound("Slot not found");
  const changesTerms = input.startsAt !== undefined || input.durationMinutes !== undefined || input.price !== undefined;
  const busy = slot.bookedAt || (slot.heldUntil && slot.heldUntil.getTime() > Date.now());
  if (changesTerms && busy) {
    throw conflict("This time is booked (or being paid for), so its time, length and price can't change. Cancel the booking first.");
  }
  if (input.startsAt || input.durationMinutes) {
    const startsAt = input.startsAt ?? slot.startsAt;
    if (input.startsAt && input.startsAt.getTime() <= Date.now()) throw new AppError(400, "IN_THE_PAST", "Pick a time in the future.");
    await assertNoOverlap(startsAt, input.durationMinutes ?? slot.durationMinutes, id);
  }
  const updated = await db.orm.public.ConsultationSlot.where({ id }).update(input);
  log.info({ event: "admin.consultation_slot_updated", adminId, slotId: id, fields: Object.keys(input) }, "consultation slot updated");
  return updated;
}

async function adminDeleteSlot(id: string, adminId: string) {
  const slot = await db.orm.public.ConsultationSlot.where({ id }).select("id", "bookedAt", "heldUntil").first();
  if (!slot) throw notFound("Slot not found");
  const history = await db.orm.public.ConsultationBooking.where({ slotId: id }).select("id").first();
  if (slot.bookedAt || history || (slot.heldUntil && slot.heldUntil.getTime() > Date.now())) {
    throw conflict("Someone has booked or started booking this time. Unpublish it instead of deleting it.");
  }
  await db.orm.public.ConsultationSlot.where({ id }).delete();
  log.info({ event: "admin.consultation_slot_deleted", adminId, slotId: id }, "consultation slot deleted");
}

/**
 * Cancels a confirmed booking (or closes one flagged for attention). The student is emailed. Refunds
 * of paid bookings are made in the Paystack dashboard.
 */
async function adminCancelBooking(id: string, body: unknown, adminId: string) {
  const { reopen } = cancelBookingSchema.parse(body ?? {});
  const booking = await db.orm.public.ConsultationBooking.where({ id })
    .select("id", "status", "slotId", "topic")
    .include("user", (u) => u.select("email", "firstName"))
    .include("slot", (s) => s.select("title", "startsAt", "durationMinutes", "meetingUrl"))
    .include("order", (o) => o.select("status", "amount"))
    .first();
  if (!booking) throw notFound("Booking not found");
  if (booking.status !== "CONFIRMED" && booking.status !== "NEEDS_ATTENTION") {
    throw conflict("Only confirmed bookings (or ones needing attention) can be cancelled.");
  }
  const now = new Date();
  await db.transaction(async (t) => {
    await t.orm.public.ConsultationBooking.where({ id }).update({ status: "CANCELLED", cancelledAt: now });
    // A confirmed booking held the slot; free it (or close it).
    if (booking.status === "CONFIRMED") {
      await t.orm.public.ConsultationSlot.where({ id: booking.slotId }).update(
        reopen ? { bookedAt: null, heldUntil: null, heldByUserId: null } : { bookedAt: null, isPublished: false },
      );
    }
  });
  if (booking.user && booking.slot) {
    const paid = booking.order?.status === "SUCCESS" && booking.order.amount > 0;
    sendEmailInBackground(consultationCancelledEmail(booking.user.email, booking.user.firstName, { ...booking.slot, topic: booking.topic }, paid));
  }
  log.info({ event: "admin.consultation_cancelled", adminId, bookingId: id, reopen }, "consultation booking cancelled");
}

export const consultationService = {
  openSlots,
  book,
  myBookings,
  adminListSlots,
  adminCreateSlots,
  adminUpdateSlot,
  adminDeleteSlot,
  adminCancelBooking,
};
