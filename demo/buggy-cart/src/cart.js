import { round2, sum } from "./money.js";

/** Store-wide percentage discounts never take more than this off one order. */
export const MAX_DISCOUNT = 50;

/**
 * Order total.
 *
 * Pricing rules (from the store's pricing policy):
 *   1. subtotal = sum of price * qty
 *   2. a coupon is a fixed amount off the subtotal
 *   3. the percentage discount applies to what is left after the coupon,
 *      capped at MAX_DISCOUNT
 *   4. the total never goes below zero
 */
export function cartTotal(items, { discountPercent = 0, coupon = null } = {}) {
  const subtotal = sum(items.map((it) => it.price * it.qty));
  const discount = Math.min((subtotal * discountPercent) / 100, MAX_DISCOUNT);
  let total = subtotal - discount;
  if (coupon) total -= coupon.amount;
  return Math.max(0, round2(total));
}
