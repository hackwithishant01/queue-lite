const meta = document.querySelector('meta[name="api-base"]');
export const API_BASE = (meta?.content || "").replace(/\/$/, "");

export async function api(path, options = {}) {
  const csrf = document.cookie.split("; ").find((part) => part.startsWith("queuelite_csrf="))
    ?.split("=")[1];
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (csrf && ["POST","PATCH","DELETE"].includes((options.method || "GET").toUpperCase()))
    headers.set("X-CSRF-Token", decodeURIComponent(csrf));
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
    credentials: "include"
  });
  let payload;
  try { payload = await response.json(); } catch { throw new Error("The server returned an invalid response"); }
  if (!response.ok) throw new Error(payload?.error?.message || `Request failed (${response.status})`);
  return payload;
}

export function formatPaise(paise) {
  return `₹${(Number(paise) / 100).toFixed(2)}`;
}

export function toast(message, type = "") {
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 4200);
}
