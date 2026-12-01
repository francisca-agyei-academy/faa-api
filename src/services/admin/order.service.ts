import { and, or } from "@prisma/orm-postgres/orm-client";
import { db } from "../../lib/db.js";
import { notFound } from "../../lib/errors.js";
import { orderListSchema, paginate } from "../../types/admin.types.js";

const userFields = ["id", "email", "firstName", "lastName"] as const;

async function list(query: unknown) {
  const input = orderListSchema.parse(query);
  const pattern = input.search ? `%${input.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;

  // A relation's fields can't be filtered here, so match buyers by email first.
  const buyerIds = pattern
    ? (await db.orm.public.User.where((u) => u.email.ilike(pattern)).select("id").limit(500).all()).map((u) => u.id)
    : [];

  const filtered = db.orm.public.Order.where((o) => {
    const conditions = [o.id.isNotNull()];
    if (input.status) conditions.push(o.status.eq(input.status));
    if (input.type === "module") conditions.push(o.moduleId.isNotNull());
    if (input.type === "course") conditions.push(o.courseId.isNotNull());
    if (input.type === "consultation") conditions.push(o.moduleId.isNull(), o.courseId.isNull());
    if (pattern) {
      conditions.push(buyerIds.length ? or(o.reference.ilike(pattern), o.userId.in(buyerIds)) : o.reference.ilike(pattern));
    }
    return and(...conditions);
  });

  const [{ total }, items] = await Promise.all([
    filtered.aggregate((a) => ({ total: a.count() })),
    filtered
      .include("user", (user) => user.select(...userFields))
      .include("purchases", (purchases) => purchases.count())
      .include("module", (module) => module.select("id", "title"))
      .include("course", (course) => course.select("id", "title"))
      .include("consultationBookings", (bookings) =>
        bookings.select("id", "status").include("slot", (slot) => slot.select("title", "startsAt", "durationMinutes")),
      )
      .orderBy([(o) => o.createdAt.desc(), (o) => o.id.desc()])
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize)
      .all(),
  ]);

  return paginate(items.map(withKind), total, input.page, input.pageSize);
}

/** Labels an order by what it paid for, and replaces the bookings list with the one booking it paid for. */
function withKind<T extends { moduleId: string | null; courseId: string | null; consultationBookings: unknown[] }>(order: T) {
  const { consultationBookings, ...rest } = order;
  const kind = order.moduleId ? "module" : order.courseId ? "course" : "consultation";
  return { ...rest, kind, consultation: (consultationBookings[0] ?? null) as T["consultationBookings"][number] | null };
}

async function get(id: string) {
  const order = await db.orm.public.Order.where({ id })
    .include("user", (user) => user.select(...userFields, "phone"))
    .include("purchases", (purchases) =>
      purchases
        .select("id", "expiresAt", "createdAt")
        .include("module", (module) => module.select("id", "title", "price")),
    )
    .include("module", (module) => module.select("id", "title"))
    .include("course", (course) => course.select("id", "title"))
    .include("consultationBookings", (bookings) =>
      bookings
        .select("id", "status", "topic", "confirmedAt", "cancelledAt")
        .include("slot", (slot) => slot.select("id", "title", "startsAt", "durationMinutes", "meetingUrl")),
    )
    .include("transactions", (transactions) =>
      transactions
        .select("id", "reference", "paystackId", "amount", "currency", "status", "gatewayResponse", "channel", "paidAt", "createdAt")
        .orderBy((t) => t.createdAt.desc()),
    )
    .first();
  if (!order) throw notFound("Order not found");
  return withKind(order);
}

export const adminOrderService = { list, get };
