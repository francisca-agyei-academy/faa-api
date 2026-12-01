/**
 * Confirming a consultation booking. Kept apart from consultation.service so the payment
 * service can call it without the two importing each other.
 */
import { and } from "@prisma/orm-postgres/orm-client";
import { db } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { sendEmailInBackground } from "../lib/mailer.js";
import { consultationConfirmedEmail } from "./email.templates.js";

const log = logger.child({ module: "consultations" });

type Tx = Pick<typeof db, "orm">;

/**
 * Books the slot for a booking, inside the caller's transaction. Only one booking can win a slot:
 * the update succeeds only while the slot is unbooked. Returns the booking's new status.
 * A paid booking that loses (its hold ran out and someone else booked first) is flagged for the
 * admin to reschedule or refund rather than silently dropped.
 */
export async function confirmBooking(t: Tx, bookingId: string, at: Date) {
  const booking = await t.orm.public.ConsultationBooking.where({ id: bookingId })
    .select("id", "slotId", "userId", "status")
    .first();
  if (!booking || booking.status !== "PENDING") return booking?.status ?? null;

  const won = await t.orm.public.ConsultationSlot.where((s) => and(s.id.eq(booking.slotId), s.bookedAt.isNull()))
    .select("id")
    .update({ bookedAt: at, heldUntil: null, heldByUserId: null });
  const status = won ? ("CONFIRMED" as const) : ("NEEDS_ATTENTION" as const);
  await t.orm.public.ConsultationBooking.where({ id: booking.id }).update({ status, confirmedAt: won ? at : null });
  if (!won) {
    log.error({ event: "consultation.slot_taken_after_payment", bookingId, slotId: booking.slotId }, "paid booking lost its slot");
  }
  return status;
}

/** The booking paid for by an order, if the order is for a consultation. */
export async function bookingForOrder(orderId: string) {
  return db.orm.public.ConsultationBooking.where({ orderId })
    .select("id", "status", "topic")
    .include("slot", (s) => s.select("id", "title", "startsAt", "durationMinutes", "meetingUrl"))
    .first();
}

/** Emails the student their confirmation. Never throws. */
export async function sendConfirmation(bookingId: string) {
  try {
    const b = await db.orm.public.ConsultationBooking.where({ id: bookingId })
      .select("topic", "status")
      .include("user", (u) => u.select("email", "firstName"))
      .include("slot", (s) => s.select("title", "startsAt", "durationMinutes", "meetingUrl"))
      .first();
    if (!b?.user || !b.slot || b.status !== "CONFIRMED") return;
    sendEmailInBackground(consultationConfirmedEmail(b.user.email, b.user.firstName, { ...b.slot, topic: b.topic }));
  } catch (err) {
    log.error({ err, bookingId }, "could not send consultation confirmation");
  }
}
