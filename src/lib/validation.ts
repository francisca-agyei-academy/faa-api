import type { z } from "zod";

/**
 * Parses a partial update and keeps only the fields the request actually sent.
 * `schema.partial()` still fills in a field's `.default()` (and transforms run on a missing value),
 * so without this, updating one field would silently reset others, e.g. a slot's title.
 */
export function parseUpdate<T extends z.ZodType>(schema: T, body: unknown): Partial<z.output<T>> {
  const parsed = schema.parse(body) as Record<string, unknown>;
  const sent = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return Object.fromEntries(
    Object.entries(parsed).filter(([key]) => Object.prototype.hasOwnProperty.call(sent, key)),
  ) as Partial<z.output<T>>;
}
