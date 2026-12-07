import test from "node:test";
import assert from "node:assert/strict";
import {
  availableStock,
  validateCartItems,
  calculateSubtotal,
  canTransition
} from "../worker/src/business.js";

test("available stock excludes active reservations", () => {
  assert.equal(availableStock(10, 4), 6);
  assert.equal(availableStock(3, 5), 0);
});

test("cart rejects invalid quantities and duplicate products", () => {
  assert.equal(validateCartItems([{ productId:"p1", quantity:1 }]), true);
  assert.equal(validateCartItems([{ productId:"p1", quantity:0 }]), false);
  assert.equal(validateCartItems([{ productId:"p1", quantity:1.5 }]), false);
  assert.equal(validateCartItems([
    { productId:"p1", quantity:1 },
    { productId:"p1", quantity:2 }
  ]), false);
});

test("server-side subtotal uses integer paise", () => {
  assert.equal(calculateSubtotal([
    { quantity:2, unitPricePaise:18000 },
    { quantity:1, unitPricePaise:6500 }
  ]), 42500);
});

test("order lifecycle rejects invalid transitions", () => {
  assert.equal(canTransition("pending", "confirmed"), true);
  assert.equal(canTransition("pending", "completed"), false);
  assert.equal(canTransition("completed", "cancelled"), false);
  assert.equal(canTransition("ready", "completed"), true);
});
