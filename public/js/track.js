import { api, formatPaise, toast } from "./api.js";

const token = new URL(location.href).searchParams.get("token");
let timer;

async function load() {
  if (!token) { document.getElementById("result").textContent="Missing tracking token."; return; }
  try {
    const result = await api(`/api/orders/${encodeURIComponent(token)}/status`);
    const data = result.data;
    document.getElementById("result").innerHTML = `
      <div class="queue-token">${data.queueToken}</div>
      <p><span class="status">${data.status}</span></p>
      <p>${data.statusExplanation}</p>
      <p><strong>Orders ahead:</strong> ${data.ordersAhead}</p>
      <p><strong>Estimated total:</strong> ${formatPaise(data.subtotalPaise)}</p>
      <p><strong>Reservation expires:</strong> ${data.expiresAt ? new Date(data.expiresAt).toLocaleString() : "Not applicable"}</p>
      <p><strong>Last updated:</strong> ${new Date(data.updatedAt).toLocaleString()}</p>
      <ul>${data.items.map((item)=>`<li>${item.quantity} ${item.unit} × ${item.product_name}</li>`).join("")}</ul>`;
    document.getElementById("cancel").classList.toggle("hidden", !["pending","confirmed","preparing","ready"].includes(data.status));
  } catch (error) { document.getElementById("result").textContent=error.message; }
}
document.getElementById("cancel").addEventListener("click", async () => {
  if (!confirm("Cancel this order and release reserved stock?")) return;
  try { await api(`/api/orders/${encodeURIComponent(token)}/cancel`, {method:"POST"}); toast("Order cancelled"); load(); }
  catch (error) { toast(error.message,"error"); }
});

document.addEventListener("visibilitychange", () => {
  clearInterval(timer);
  if (!document.hidden) { load(); timer=setInterval(load,15000); } 
});
load();
timer=setInterval(load,15000);
