import { api, toast } from "./api.js";
document.getElementById("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const result = await api("/api/auth/login", {
      method:"POST",
      body:JSON.stringify({
        username:document.getElementById("username").value,
        password:document.getElementById("password").value
      })
    });
    const secure = location.protocol === "https:";
    document.cookie = `queuelite_csrf=${encodeURIComponent(result.data.csrfToken)}; Path=/; SameSite=${secure?"None":"Lax"}${secure?"; Secure":""}`;
    location.href="/dashboard.html";
  } catch (error) { toast(error.message,"error"); }
});
