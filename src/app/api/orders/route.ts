import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { D, money, netPrice, pct } from "@/lib/money";
import { apiError, HttpError, requireRole } from "@/lib/authorize";
import { withSerializableRetry } from "@/lib/transaction-retry";
import { z } from "zod";

const schema = z.object({
  items: z.array(z.object({ productId: z.string().min(1), quantity: z.number().int().positive().max(999) })).min(1).max(100)
    .refine((items) => new Set(items.map((item) => item.productId)).size === items.length, "DUPLICATE_PRODUCT"),
  redeemCashback: z.boolean().default(false),
  idempotencyKey: z.string().uuid(),
});

function startOfToday() {
  const now = new Date();
  const dateParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hebron", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type: string) => dateParts.find((entry) => entry.type === type)?.value ?? "";
  const localDay = `${part("year")}-${part("month")}-${part("day")}`;
  // Midnight in Palestine can be UTC+2 or UTC+3 depending on daylight saving time.
  // Find the UTC instant corresponding to the first minute of the local day.
  const localDate = new Date(`${localDay}T00:00:00Z`);
  for (let minutes = -180; minutes <= -120; minutes += 60) {
    const candidate = new Date(localDate.getTime() + minutes * 60_000);
    const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hebron", hour: "2-digit", minute: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(candidate);
    const get = (type: string) => local.find((entry) => entry.type === type)?.value;
    if (`${get("year")}-${get("month")}-${get("day")}` === localDay && get("hour") === "00" && get("minute") === "00") return candidate;
  }
  throw new Error("BUSINESS_TIMEZONE_MIDNIGHT_NOT_FOUND");
}

type OrderLine = { productId: string; quantity: number };
function sameItems(stored: OrderLine[], requested: OrderLine[]): boolean {
  if (stored.length !== requested.length) return false;
  const quantities = new Map(stored.map((item) => [item.productId, item.quantity]));
  return requested.every((item) => quantities.get(item.productId) === item.quantity);
}

export async function POST(req: Request) {
  try {
    const session = await requireRole(["RETAILER"]);
    const input = schema.parse(await req.json());
    const store = await prisma.retailerStore.findUnique({ where: { ownerId: session.user.id } });
    if (!store?.isActive) throw new HttpError(403, "RETAILER_STORE_INACTIVE");

    const existing = await prisma.order.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: { items: true } });
    if (existing) {
      if (existing.retailerId !== store.id || !sameItems(existing.items, input.items)) throw new HttpError(409, "IDEMPOTENCY_KEY_CONFLICT");
      return Response.json(existing);
    }

    const result = await withSerializableRetry(() => prisma.$transaction(async (tx) => {
      const currentStore = await tx.retailerStore.findUnique({ where: { id: store.id } });
      if (!currentStore?.isActive) throw new HttpError(403, "RETAILER_STORE_INACTIVE");

      const [today, lastOrder] = await Promise.all([
        tx.order.aggregate({
          where: { retailerId: currentStore.id, createdAt: { gte: startOfToday() } },
          _count: true,
          _sum: { finalPayableCod: true },
        }),
        tx.order.findFirst({ where: { retailerId: currentStore.id }, orderBy: { createdAt: "desc" } }),
      ]);
      if (today._count >= currentStore.dailyOrderLimit) throw new HttpError(429, "DAILY_ORDER_LIMIT_REACHED");
      if (lastOrder && Date.now() - lastOrder.createdAt.getTime() < currentStore.orderCooldownMinutes * 60_000) {
        throw new HttpError(429, "ORDER_COOLDOWN_ACTIVE");
      }

      const ids = input.items.map((item) => item.productId);
      const products = await tx.product.findMany({ where: { id: { in: ids }, isActive: true } });
      if (products.length !== ids.length) throw new HttpError(400, "INVALID_PRODUCT");
      const productById = new Map(products.map((product) => [product.id, product]));

      let subtotal = D(0);
      let saved = D(0);
      let earned = D(0);
      const lines = input.items.map((item) => {
        const product = productById.get(item.productId)!;
        const net = netPrice(product.wholesalePrice, product.discountPercentage);
        const quantity = D(item.quantity);
        subtotal = subtotal.add(net.mul(quantity));
        saved = saved.add(product.wholesalePrice.sub(net).mul(quantity));
        const cashback = pct(net, product.cashbackPercentage).mul(quantity).toDecimalPlaces(4);
        earned = earned.add(cashback);
        return {
          productId: product.id,
          quantity: item.quantity,
          unitWholesalePrice: product.wholesalePrice,
          appliedDiscountPct: product.discountPercentage,
          unitNetPrice: net,
          cashbackPct: product.cashbackPercentage,
          earnedCashbackAmount: cashback,
        };
      });

      subtotal = money(subtotal);
      saved = money(saved);
      const redeemed = input.redeemCashback ? Prisma.Decimal.min(D(currentStore.cashbackBalance), subtotal) : D(0);
      const finalPayable = money(subtotal.sub(redeemed));
      const projectedDailySpend = D(today._sum.finalPayableCod ?? 0).add(finalPayable);
      if (projectedDailySpend.gt(currentStore.maxDailySpend)) throw new HttpError(422, "DAILY_SPEND_LIMIT_EXCEEDED");

      const order = await tx.order.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          retailerId: currentStore.id,
          subtotalAmount: subtotal,
          totalDiscountSaved: saved,
          totalCashbackEarned: earned.toDecimalPlaces(4),
          redeemedCashback: redeemed.toDecimalPlaces(4),
          finalPayableCod: finalPayable,
          items: { createMany: { data: lines } },
        },
        include: { items: true },
      });
      if (redeemed.gt(0)) {
        await tx.retailerStore.update({ where: { id: currentStore.id }, data: { cashbackBalance: { decrement: redeemed } } });
        await tx.cashbackLedger.create({ data: { retailerId: currentStore.id, orderId: order.id, type: "REDEEMED", amount: redeemed } });
      }
      return order;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));

    return Response.json(result, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}

export async function GET() {
  try {
    const session = await requireRole(["RETAILER", "ADMIN", "ACCOUNTANT"]);
    const where = session.user.role === "RETAILER" ? { retailer: { ownerId: session.user.id } } : {};
    const rows = await prisma.order.findMany({ where, include: { retailer: true, items: { include: { product: true } } }, orderBy: { createdAt: "desc" }, take: 50 });
    return Response.json(rows);
  } catch (error) {
    return apiError(error);
  }
}
