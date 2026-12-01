import { z } from "zod";

const meetingUrl = z
  .union([z.url({ protocol: /^https?$/ }), z.literal("")])
  .nullish()
  .transform((value) => (value ? value : null));

export const bookSchema = z.object({
  slotId: z.string().min(1).max(64),
  topic: z
    .string()
    .trim()
    .min(10, "Tell us a little about what you'd like to discuss (at least 10 characters).")
    .max(2000),
});

export const slotCreateSchema = z.object({
  title: z.string().trim().min(3).max(120).default("Consultation"),
  /** ISO date-time; the website sends the admin's local time converted to UTC. */
  startsAt: z.coerce.date(),
  durationMinutes: z.number().int().min(15).max(240),
  /** Pesewas; 0 = free. */
  price: z.number().int().min(0).max(100_000_000),
  meetingUrl,
  isPublished: z.boolean().default(true),
  /** Also create the same slot on the following weeks (0 = just this one). */
  repeatWeeks: z.number().int().min(0).max(12).default(0),
});

export const slotUpdateSchema = slotCreateSchema.omit({ repeatWeeks: true }).partial();

export const cancelBookingSchema = z.object({
  /** Offer the time to other students again (default), or keep it closed. */
  reopen: z.boolean().default(true),
});

export const adminSlotsQuerySchema = z.object({
  scope: z.enum(["upcoming", "past"]).default("upcoming"),
});
