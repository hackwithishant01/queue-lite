export function availableStock(onHand, reservedStock) {
  return Math.max(0, onHand - reservedStock);
}

export function validateCartItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) return false;
  const ids = new Set();
  for (const item of items) {
    if (!item || typeof item.productId !== "string" || !item.productId ||
        !Number.isInteger(item.quantity) || item.quantity <= 0 || ids.has(item.productId)) {
      return false;
    }
    ids.add(item.productId);
  }
  return true;
}

export function calculateSubtotal(items) {
  return items.reduce((total, item) =>
    total + item.quantity * item.unitPricePaise, 0);
}

export const allowedTransitions = Object.freeze({
  pending: ["confirmed", "cancelled", "expired"],
  confirmed: ["preparing", "cancelled", "expired"],
  preparing: ["ready", "cancelled", "expired"],
  ready: ["completed", "cancelled", "expired"],
  completed: [],
  cancelled: [],
  expired: []
});

export function canTransition(current, next) {
  return allowedTransitions[current]?.includes(next) === true;
}
