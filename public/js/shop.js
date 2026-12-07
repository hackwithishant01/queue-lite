import { api, formatPaise, toast } from "./api.js";

const shopId = new URL(location.href).searchParams.get("shop") || "local-shop";
const cart = new Map();
let products = [];

async function init() {
  try {
    const [shop, catalogue, categories] = await Promise.all([
      api(`/api/shops/${encodeURIComponent(shopId)}`),
      api(`/api/shops/${encodeURIComponent(shopId)}/products`),
      api(`/api/shops/${encodeURIComponent(shopId)}/categories`)
    ]);
    document.getElementById("shopName").textContent = shop.data.name;
    document.getElementById("shopAddress").textContent = shop.data.address;
    document.getElementById("shopInitials").textContent = shop.data.logo_initials || shop.data.name.slice(0,2).toUpperCase();
    document.title = `${shop.data.name} - QueueLite`;
    products = catalogue.data;
    const categorySelect = document.getElementById("category");
    for (const category of categories.data) {
      const option = document.createElement("option");
      option.value = category.id; option.textContent = category.name;
      categorySelect.append(option);
    }
    renderProducts();
  } catch (error) { toast(error.message, "error"); }
}

function renderProducts() {
  const query = document.getElementById("search").value.toLowerCase();
  const category = document.getElementById("category").value;
  const filtered = products.filter((p) =>
    (!query || p.name.toLowerCase().includes(query)) && (!category || p.category_id === category)
  );
  const host = document.getElementById("products");
  host.replaceChildren();
  if (!filtered.length) {
    host.innerHTML = '<div class="card card-pad">No products match your search.</div>'; return;
  }
  for (const p of filtered) {
    const card = document.createElement("article");
    card.className = "product";
    const quantity = cart.get(p.id)?.quantity || 0;
    card.innerHTML = `
      <span class="status">${p.available > 0 ? "Available" : "Unavailable"}</span>
      <h3></h3><p></p>
      <div class="price"></div><div class="stock">${p.available} ${p.unit} available</div>
      <div class="controls">
        <button class="icon-btn minus" ${quantity === 0 ? "disabled" : ""} aria-label="Decrease quantity">−</button>
        <strong>${quantity}</strong>
        <button class="icon-btn plus" ${p.available === 0 || quantity >= p.available ? "disabled" : ""} aria-label="Increase quantity">+</button>
      </div>`;
    card.querySelector("h3").textContent = p.name;
    card.querySelector("p").textContent = p.description;
    card.querySelector(".price").textContent = `${formatPaise(p.price_paise)} / ${p.unit}`;
    card.querySelector(".minus").addEventListener("click", () => change(p, -1));
    card.querySelector(".plus").addEventListener("click", () => change(p, 1));
    host.append(card);
  }
}

function change(product, delta) {
  const current = cart.get(product.id)?.quantity || 0;
  const next = Math.max(0, Math.min(product.available, current + delta));
  if (next) cart.set(product.id, { product, quantity: next }); else cart.delete(product.id);
  renderProducts(); renderCart();
}

function renderCart() {
  const host = document.getElementById("cartLines");
  host.replaceChildren();
  let total = 0;
  for (const {product, quantity} of cart.values()) {
    total += quantity * product.price_paise;
    const line = document.createElement("div");
    line.className = "cart-line";
    line.innerHTML = "<span></span><button class='icon-btn remove' aria-label='Remove item'>Remove</button>";
    line.querySelector("span").textContent = `${quantity} × ${product.name} — ${formatPaise(quantity * product.price_paise)}`;
    line.querySelector(".remove").addEventListener("click", () => { cart.delete(product.id); renderProducts(); renderCart(); });
    host.append(line);
  }
  document.getElementById("cartTotal").textContent = formatPaise(total);
  document.getElementById("checkout").disabled = cart.size === 0;
}

document.getElementById("search").addEventListener("input", renderProducts);
document.getElementById("category").addEventListener("change", renderProducts);
document.getElementById("clearCart").addEventListener("click", () => { cart.clear(); renderProducts(); renderCart(); });
document.getElementById("checkout").addEventListener("click", async () => {
  const customerName = document.getElementById("customerName").value.trim();
  if (!customerName) { toast("Please enter your name", "error"); return; }
  const button = document.getElementById("checkout");
  button.disabled = true; button.textContent = "Placing order...";
  try {
    const idempotencyKey = crypto.randomUUID();
    const result = await api(`/api/shops/${encodeURIComponent(shopId)}/orders`, {
      method:"POST",
      body:JSON.stringify({
        customerName,
        contact: document.getElementById("contact").value.trim(),
        idempotencyKey,
        items:[...cart.values()].map(({product,quantity}) => ({productId:product.id,quantity}))
      })
    });
    location.href = `/track.html?token=${encodeURIComponent(result.data.trackingToken)}`;
  } catch (error) { toast(error.message, "error"); button.disabled=false; button.textContent="Place order"; }
});
init(); renderCart();
