import { api, formatPaise, toast } from "./api.js";

let shopId;

async function requireLogin() {
  try {
    const me = await api("/api/auth/me");
    shopId = me.data.shopId;
  } catch {
    location.href="/login.html";
  }
}

async function loadSummary() {
  const result = await api("/api/admin/summary");
  const labels = [
    ["Active orders",result.data.activeOrders],["Awaiting",result.data.awaitingConfirmation],
    ["Preparing",result.data.preparing],["Ready",result.data.ready],
    ["Completed today",result.data.completedToday],["Low stock",result.data.lowStock]
  ];
  document.getElementById("stats").innerHTML=labels.map(([label,value]) =>
    `<article class="card stat"><strong>${value}</strong><span>${label}</span></article>`).join("");
}

async function loadProducts() {
  const result=await api("/api/admin/products");
  document.getElementById("productRows").innerHTML=result.data.map((p)=>`
    <tr><td>${escapeHtml(p.name)}<br><small>${escapeHtml(p.unit)}</small></td>
    <td>${p.on_hand}</td><td>${p.reserved_stock}</td><td>${p.available}</td>
    <td>${formatPaise(p.price_paise)}</td>
    <td><button class="btn adjust" data-id="${p.id}" data-delta="1">+1</button>
    <button class="btn adjust" data-id="${p.id}" data-delta="-1">−1</button></td></tr>`).join("");
  document.querySelectorAll(".adjust").forEach((button)=>button.addEventListener("click",async()=>{
    try { await api(`/api/admin/products/${encodeURIComponent(button.dataset.id)}/adjust-stock`,{
      method:"POST",body:JSON.stringify({delta:Number(button.dataset.delta),note:"Quick dashboard adjustment"})
    }); toast("Stock adjusted"); loadProducts(); loadSummary(); } catch(error){toast(error.message,"error");}
  }));
}

async function loadOrders() {
  const result=await api("/api/admin/queue");
  document.getElementById("orderRows").innerHTML=result.data.length ? result.data.map((order)=>{
    const next = {pending:"confirmed",confirmed:"preparing",preparing:"ready",ready:"completed"}[order.status];
    return `<tr><td><strong>${order.queue_token}</strong></td><td><span class="status">${order.status}</span></td>
      <td>${new Date(order.created_at).toLocaleString()}</td><td>${order.reservation_expires_at?new Date(order.reservation_expires_at).toLocaleString():"-"}</td>
      <td>${formatPaise(order.subtotal_paise)}</td><td>
      ${next?`<button class="btn transition" data-id="${order.id}" data-status="${next}">${next}</button>`:""}
      <button class="btn btn-danger transition" data-id="${order.id}" data-status="cancelled">Cancel</button></td></tr>`;
  }).join(""):"<tr><td colspan='6'>No active orders</td></tr>";
  document.querySelectorAll(".transition").forEach((button)=>button.addEventListener("click",async()=>{
    if(!confirm(`Change order status to ${button.dataset.status}?`))return;
    try{await api(`/api/admin/orders/${encodeURIComponent(button.dataset.id)}/transition`,{
      method:"POST",body:JSON.stringify({status:button.dataset.status})
    });toast("Order updated");loadOrders();loadProducts();loadSummary();}
    catch(error){toast(error.message,"error");}
  }));
}

function escapeHtml(value) {
  const node=document.createElement("span");node.textContent=value==null?"":String(value);return node.innerHTML;
}

document.getElementById("addProduct").addEventListener("click",async()=>{
  try{
    await api("/api/admin/products",{method:"POST",body:JSON.stringify({
      name:document.getElementById("productName").value,
      description:document.getElementById("productDescription").value,
      unit:document.getElementById("productUnit").value,
      pricePaise:Number(document.getElementById("productPrice").value),
      openingStock:Number(document.getElementById("productStock").value),
      lowStockThreshold:Number(document.getElementById("productLow").value),
      active:true
    })});
    toast("Product added");loadProducts();loadSummary();
  }catch(error){toast(error.message,"error");}
});

document.getElementById("walkSubmit").addEventListener("click",async()=>{
  try{
    const result=await api("/api/admin/walk-in-sales",{method:"POST",body:JSON.stringify({
      customerName:"",items:[{productId:document.getElementById("walkProduct").value,
      quantity:Number(document.getElementById("walkQuantity").value)}]
    })});
    toast(`Walk-in sale recorded: ${formatPaise(result.data.subtotalPaise)}`);
    loadProducts();loadSummary();
  }catch(error){toast(error.message,"error");}
});

document.getElementById("logout").addEventListener("click",async(event)=>{
  event.preventDefault();
  try{await api("/api/auth/logout",{method:"POST"});}catch{}
  document.cookie="queuelite_csrf=; Path=/; Max-Age=0";
  location.href="/login.html";
});

document.addEventListener("visibilitychange",()=>{if(!document.hidden){loadSummary();loadOrders();}});

(async()=>{
  await requireLogin();
  await Promise.all([loadSummary(),loadProducts(),loadOrders()]);
  const qrUrl=`${document.querySelector('meta[name="api-base"]').content}/api/admin/shops/${encodeURIComponent(shopId)}/qr`;
  try {
    const qrResponse=await fetch(qrUrl,{credentials:"include"});
    if(!qrResponse.ok) throw new Error("QR code could not be loaded");
    const qrBlob=await qrResponse.blob();
    const qrObjectUrl=URL.createObjectURL(qrBlob);
    document.getElementById("qrImage").src=qrObjectUrl;
    document.getElementById("downloadQr").href=qrObjectUrl;
  } catch(error) { toast(error.message,"error"); }
  setInterval(()=>{if(!document.hidden)loadOrders()},15000);
})();
