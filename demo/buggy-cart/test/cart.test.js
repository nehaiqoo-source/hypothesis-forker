import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "../src/cart.js";

const items = [
  { name: "mug", price: 12.5, qty: 2 },
  { name: "beans", price: 17.5, qty: 1 },
  { name: "grinder", price: 157.5, qty: 1 },
]; // subtotal 200

test("plain subtotal", () => {
  assert.equal(cartTotal(items), 200);
});

test("cents add up without float drift", () => {
  assert.equal(cartTotal([{ price: 0.1, qty: 1 }, { price: 0.2, qty: 1 }]), 0.3);
});

test("percentage discount is capped", () => {
  assert.equal(cartTotal(items, { discountPercent: 40 }), 150); // 80 off, capped at 50
});

test("coupon alone", () => {
  assert.equal(cartTotal(items, { coupon: { amount: 20 } }), 180);
});

test("coupon comes off before the percentage discount", () => {
  // (200 - 20) * 0.9 = 162
  assert.equal(cartTotal(items, { discountPercent: 10, coupon: { amount: 20 } }), 162);
});

test("total never goes negative", () => {
  assert.equal(cartTotal([{ price: 5, qty: 1 }], { coupon: { amount: 20 } }), 0);
});
