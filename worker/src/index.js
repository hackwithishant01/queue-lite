import qrcode from "qrcode-generator";

const encoder = new TextEncoder();
const textDecoder = new TextDecoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });
}

function error(message, status = 400, code = "BAD_REQUEST") {
  return json({ ok: false, error: { code, message } }, status);
}

function randomHex(bytes = 16) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((value) => value.toString(16).padStart(2, "0")).join("");
}

function nowIso(secondsOffset = 0) {
  return new Date(Date.now() + secondsOffset * 1000).toISOString();
}

function parseCookie(header) {
  const result = {};
  for (const part of (header || "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name) result[name] = decodeURIComponent(rest.join("="));
  }
  return result;
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = env.PAGES_ORIGIN || "";
  if (origin && allowed && origin === allowed) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Vary": "Origin"
    };
  }
  return {};
}

function withSecurityHeaders(response, cors = {}) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(cors)) headers.set(key, value);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' https: http:");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToHex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = 120000;
  const keyMaterial = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, keyMaterial, 256
  );
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPassword(password, stored) {
  const [algorithm, iterationText, saltHex, hashHex] = stored.split("$");
  if (algorithm !== "pbkdf2") return false;
  const iterations = Number(iterationText);
  if (!Number.isInteger(iterations) || iterations < 100000) return false;
  const salt = new Uint8Array(saltHex.match(/.{1,2}/g).map((part) => parseInt(part, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, keyMaterial, 256
  );
  const actual = bytesToHex(new Uint8Array(bits));
  if (actual.length !== hashHex.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) mismatch |= actual.charCodeAt(i) ^ hashHex.charCodeAt(i);
  return mismatch === 0;
}

async function readJson(request) {
  const length = Number(request.headers.get("Content-Length") || "0");
  if (length > 64 * 1024) throw new Error("REQUEST_TOO_LARGE");
  const text = await request.text();
  if (text.length > 64 * 1024) throw new Error("REQUEST_TOO_LARGE");
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error("INVALID_JSON"); }
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function safeText(value, max = 120) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isMutating(method) {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

async function requireAuth(request, env) {
  const cookies = parseCookie(request.headers.get("Cookie"));
  if (!cookies.queuelite_session) return null;
  const row = await env.DB.prepare(`
    SELECT s.id AS session_id, s.expires_at, s.shop_id,
           a.id AS account_id, a.username
    FROM sessions s
    JOIN shopkeeper_accounts a ON a.id = s.account_id
    WHERE s.id = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).bind(cookies.queuelite_session).first();
  if (!row) return null;
  return row;
}

function requireCsrf(request, env, auth) {
  if (!isMutating(request.method)) return null;
  if (!env.PAGES_ORIGIN) return null;
  const cookies = parseCookie(request.headers.get("Cookie"));
  const header = request.headers.get("X-CSRF-Token");
  if (!cookies.queuelite_csrf || !header || cookies.queuelite_csrf !== header) {
    return error("CSRF validation failed", 403, "FORBIDDEN");
  }
  return null;
}

async function generateQueueToken(db, shopId) {
  for (let i = 0; i < 20; i++) {
    const token = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const existing = await db.prepare(
      "SELECT 1 FROM orders WHERE shop_id = ? AND queue_token = ?"
    ).bind(shopId, token).first();
    if (!existing) return token;
  }
  throw new Error("QUEUE_TOKEN_GENERATION_FAILED");
}

async function expireReservations(db) {
  const expired = await db.prepare(`
    SELECT r.id, r.order_id, r.shop_id
    FROM reservations r
    WHERE r.status = 'active' AND r.expires_at <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).all();
  if (!expired.results.length) return 0;

  let statements = [];
  for (const reservation of expired.results) {
    statements.push(
      db.prepare("UPDATE reservations SET status = 'released', released_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'active'")
        .bind(reservation.id),
      db.prepare("UPDATE orders SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending','confirmed','preparing','ready')")
        .bind(reservation.order_id)
    );
    const items = await db.prepare(
      "SELECT product_id, quantity FROM order_items WHERE order_id = ?"
    ).bind(reservation.order_id).all();
    for (const item of items.results) {
      statements.push(
        db.prepare(`
          UPDATE products
          SET reserved_stock = reserved_stock - ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND shop_id = ? AND reserved_stock >= ?
        `).bind(item.quantity, item.product_id, reservation.shop_id, item.quantity),
        db.prepare(`
          INSERT INTO inventory_movements (
            id, shop_id, product_id, movement_type, quantity, balance_after,
            reference_type, reference_id, note
          )
          VALUES (?, ?, ?, 'reservation_expired', ?, (
            SELECT on_hand - reserved_stock FROM products WHERE id = ? AND shop_id = ?
          ), 'order', ?, 'Expired 10-minute reservation')
        `).bind(randomHex(8), reservation.shop_id, item.product_id, item.quantity,
          item.product_id, reservation.shop_id, reservation.order_id)
      );
    }
  }
  await db.batch(statements);
  return expired.results.length;
}

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return withSecurityHeaders(new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,X-CSRF-Token",
          "Access-Control-Max-Age": "86400"
        }
      }), cors);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    let response;
    try {
      if (path === "/api/health") {
        response = json({ ok: true, data: { service: "queuelite" } });
      } else if (path.match(/^\/api\/shops\/[^/]+$/) && request.method === "GET") {
        const shopId = decodeURIComponent(path.split("/")[3]);
        const shop = await env.DB.prepare(
          "SELECT id, name, address, logo_initials, is_open, updated_at FROM shops WHERE id = ?"
        ).bind(shopId).first();
        if (!shop) response = error("Shop not found", 404, "NOT_FOUND");
        else response = json({ ok: true, data: shop });
      } else if (path.match(/^\/api\/shops\/[^/]+\/products$/) && request.method === "GET") {
        const shopId = decodeURIComponent(path.split("/")[3]);
        const shop = await env.DB.prepare("SELECT id FROM shops WHERE id = ?").bind(shopId).first();
        if (!shop) response = error("Shop not found", 404, "NOT_FOUND");
        else {
          const search = safeText(url.searchParams.get("q") || "", 80);
          const category = safeText(url.searchParams.get("category") || "", 80);
          let sql = `
            SELECT p.id,p.name,p.description,p.price_paise,p.unit,p.on_hand,p.reserved_stock,
                   p.image_url,p.active,p.category_id,c.name AS category_name
            FROM products p LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.shop_id = ? AND p.active = 1
          `;
          const binds = [shopId];
          if (search) { sql += " AND lower(p.name) LIKE ?"; binds.push(`%${search.toLowerCase()}%`); }
          if (category) { sql += " AND c.id = ?"; binds.push(category); }
          sql += " ORDER BY p.name";
          const rows = await env.DB.prepare(sql).bind(...binds).all();
          const data = rows.results.map((p) => ({
            ...p,
            available: Math.max(0, p.on_hand - p.reserved_stock)
          }));
          response = json({ ok: true, data });
        }
      } else if (path.match(/^\/api\/shops\/[^/]+\/categories$/) && request.method === "GET") {
        const shopId = decodeURIComponent(path.split("/")[3]);
        const rows = await env.DB.prepare(
          "SELECT id, name FROM categories WHERE shop_id = ? ORDER BY name"
        ).bind(shopId).all();
        response = json({ ok: true, data: rows.results });
      } else if (path.match(/^\/api\/shops\/[^/]+\/orders$/) && request.method === "POST") {
        const shopId = decodeURIComponent(path.split("/")[3]);
        let body;
        try { body = await readJson(request); } catch (caught) {
          response = error(caught.message === "REQUEST_TOO_LARGE" ? "Request too large" : "Invalid JSON",
            413, "INVALID_REQUEST"); 
          return withSecurityHeaders(response, cors);
        }
        const items = Array.isArray(body.items) ? body.items : [];
        if (items.length < 1 || items.length > 100) {
          response = error("Cart must contain between 1 and 100 items");
        } else {
          const shop = await env.DB.prepare("SELECT id FROM shops WHERE id = ?").bind(shopId).first();
          if (!shop) {
            response = error("Shop not found", 404, "NOT_FOUND");
          } else {
            const customerName = safeText(body.customerName, 80);
            const contact = safeText(body.contact, 40);
            const idempotencyKey = safeText(body.idempotencyKey, 100);
            if (!customerName) {
              response = error("Customer name is required");
            } else {
              if (idempotencyKey) {
                const existing = await env.DB.prepare(
                  "SELECT id, queue_token, tracking_token, status, reservation_expires_at FROM orders WHERE shop_id = ? AND idempotency_key = ?"
                ).bind(shopId, idempotencyKey).first();
                if (existing) {
                  response = json({ ok: true, data: existing, idempotent: true });
                  return withSecurityHeaders(response, cors);
                }
              }
              const normalized = [];
              const ids = new Set();
              let invalid = false;
              for (const item of items) {
                const productId = safeText(item.productId, 100);
                const quantity = item.quantity;
                if (!productId || !positiveInteger(quantity) || ids.has(productId)) {
                  invalid = true; break;
                }
                ids.add(productId);
                normalized.push({ productId, quantity });
              }
              if (invalid) {
                response = error("Each product must be unique and have a positive whole-number quantity");
              } else {
                const productRows = await env.DB.batch(normalized.map((item) =>
                  env.DB.prepare(`
                    SELECT id, shop_id, name, price_paise, unit, on_hand, reserved_stock, active
                    FROM products WHERE id = ? AND shop_id = ? AND active = 1
                  `).bind(item.productId, shopId)
                ));
                const resolved = [];
                let unavailable = false;
                for (let i = 0; i < normalized.length; i++) {
                  const product = productRows[i].results[0];
                  if (!product) unavailable = true;
                  else {
                    const available = product.on_hand - product.reserved_stock;
                    if (normalized[i].quantity > available) unavailable = true;
                    resolved.push({ ...normalized[i], product });
                  }
                }
                if (unavailable) {
                  response = error("One or more products are unavailable or out of stock", 409, "OUT_OF_STOCK");
                } else {
                  const subtotal = resolved.reduce(
                    (sum, item) => sum + item.quantity * item.product.price_paise, 0
                  );
                  const orderId = randomHex(12);
                  const reservationId = randomHex(12);
                  const trackingToken = randomHex(24);
                  const queueToken = await generateQueueToken(env.DB, shopId);
                  const expiresAt = nowIso(10 * 60);
                  const statements = [
                    env.DB.prepare(`
                      INSERT INTO orders (
                        id, shop_id, customer_name, contact, status, subtotal_paise,
                        tracking_token, queue_token, idempotency_key, reservation_expires_at
                      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
                    `).bind(orderId, shopId, customerName, contact, subtotal, trackingToken,
                      queueToken, idempotencyKey || null, expiresAt)
                  ];
                  statements.push(env.DB.prepare(`
                    INSERT INTO reservations (id, order_id, shop_id, status, expires_at)
                    VALUES (?, ?, ?, 'active', ?)
                  `).bind(reservationId, orderId, shopId, expiresAt));
                  for (const item of resolved) {
                    const itemId = randomHex(12);
                    statements.push(env.DB.prepare(`
                      INSERT INTO order_items (
                        id, order_id, product_id, shop_id, product_name, unit,
                        quantity, unit_price_paise, line_total_paise
                      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).bind(itemId, orderId, item.productId, shopId, item.product.name,
                      item.product.unit, item.quantity, item.product.price_paise,
                      item.quantity * item.product.price_paise));
                    statements.push(env.DB.prepare(`
                      UPDATE products
                      SET reserved_stock = reserved_stock + ?,
                          updated_at = CURRENT_TIMESTAMP
                      WHERE id = ? AND shop_id = ? AND active = 1
                        AND on_hand - reserved_stock >= ?
                    `).bind(item.quantity, item.productId, shopId, item.quantity));
                  }
                  try {
                    await env.DB.batch(statements);
                    response = json({
                      ok: true,
                      data: {
                        orderId,
                        trackingToken,
                        queueToken,
                        expiresAt,
                        status: "pending",
                        subtotalPaise: subtotal
                      }
                    }, 201);
                  } catch (caught) {
                    response = caught.message?.includes("insufficient_stock")
                      ? error("Stock changed while the order was being placed", 409, "OUT_OF_STOCK")
                      : error("Order could not be created", 500, "INTERNAL_ERROR");
                  }
                }
              }
            }
          }
        }
      } else if (path.match(/^\/api\/orders\/[^/]+\/status$/) && request.method === "GET") {
        const trackingToken = decodeURIComponent(path.split("/")[3]);
        const order = await env.DB.prepare(`
          SELECT o.*, s.name AS shop_name
          FROM orders o JOIN shops s ON s.id = o.shop_id
          WHERE o.tracking_token = ?
        `).bind(trackingToken).first();
        if (!order) response = error("Order not found", 404, "NOT_FOUND");
        else {
          const items = await env.DB.prepare(
            "SELECT product_name, unit, quantity, unit_price_paise, line_total_paise FROM order_items WHERE order_id = ?"
          ).bind(order.id).all();
          const ahead = await env.DB.prepare(`
            SELECT COUNT(*) AS count FROM orders
            WHERE shop_id = ? AND status IN ('pending','confirmed','preparing','ready')
              AND (created_at < ? OR (created_at = ? AND id < ?))
              AND id != ?
          `).bind(order.shop_id, order.created_at, order.created_at, order.id, order.id).first();
          const explanations = {
            pending: "Your reservation is active and the shop has been notified.",
            confirmed: "The shop confirmed your order.",
            preparing: "Your order is being prepared.",
            ready: "Your order is ready for collection.",
            completed: "This order has been collected.",
            cancelled: "This order was cancelled.",
            expired: "The reservation expired and reserved stock was released."
          };
          response = json({
            ok: true,
            data: {
              orderId: order.id,
              shopName: order.shop_name,
              queueToken: order.queue_token,
              status: order.status,
              statusExplanation: explanations[order.status],
              subtotalPaise: order.subtotal_paise,
              expiresAt: order.reservation_expires_at,
              createdAt: order.created_at,
              updatedAt: order.updated_at,
              ordersAhead: ["pending","confirmed","preparing","ready"].includes(order.status)
                ? Number(ahead.count) : 0,
              items: items.results
            }
          });
        }
      } else if (path.match(/^\/api\/orders\/[^/]+\/cancel$/) && request.method === "POST") {
        const trackingToken = decodeURIComponent(path.split("/")[3]);
        const order = await env.DB.prepare(
          "SELECT * FROM orders WHERE tracking_token = ?"
        ).bind(trackingToken).first();
        if (!order) response = error("Order not found", 404, "NOT_FOUND");
        else if (!["pending","confirmed","preparing","ready"].includes(order.status)) {
          response = error("This order can no longer be cancelled", 409, "INVALID_TRANSITION");
        } else {
          const reservation = await env.DB.prepare(
            "SELECT * FROM reservations WHERE order_id = ? AND status = 'active'"
          ).bind(order.id).first();
          if (!reservation) {
            response = error("Reservation is no longer active", 409, "INVALID_TRANSITION");
          } else {
            const items = await env.DB.prepare(
              "SELECT product_id, quantity FROM order_items WHERE order_id = ?"
            ).bind(order.id).all();
            const statements = [
              env.DB.prepare("UPDATE orders SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE id=?")
                .bind(order.id),
              env.DB.prepare("UPDATE reservations SET status='cancelled', released_at=CURRENT_TIMESTAMP WHERE id=?")
                .bind(reservation.id)
            ];
            for (const item of items.results) {
              statements.push(
                env.DB.prepare("UPDATE products SET reserved_stock=reserved_stock-? WHERE id=? AND shop_id=?")
                  .bind(item.quantity, item.product_id, order.shop_id),
                env.DB.prepare(`
                  INSERT INTO inventory_movements (
                    id,shop_id,product_id,movement_type,quantity,balance_after,
                    reference_type,reference_id,note
                  ) VALUES (?, ?, ?, 'reservation_cancelled', ?, (
                    SELECT on_hand-reserved_stock FROM products WHERE id=? AND shop_id=?
                  ), 'order', ?, 'Customer cancelled reservation')
                `).bind(randomHex(8), order.shop_id, item.product_id, item.quantity,
                  item.product_id, order.shop_id, order.id)
              );
            }
            await env.DB.batch(statements);
            response = json({ ok: true, data: { status: "cancelled" } });
          }
        }
      } else if (path === "/api/auth/login" && request.method === "POST") {
        let body;
        try { body = await readJson(request); } catch { body = null; response = error("Invalid JSON"); }
        if (!body) {
          // Invalid JSON response is already assigned above.
        } else {
        const username = safeText(body.username, 80).toLowerCase();
        const password = typeof body.password === "string" ? body.password : "";
        if (!username || !password) response = error("Username and password are required");
        else {
          const account = await env.DB.prepare(
            "SELECT id, shop_id, password_hash FROM shopkeeper_accounts WHERE lower(username)=?"
          ).bind(username).first();
          if (!account || !(await verifyPassword(password, account.password_hash))) {
            response = error("Invalid username or password", 401, "UNAUTHORIZED");
          } else {
            const sessionId = randomHex(32);
            const csrfToken = randomHex(24);
            const ttl = Math.max(300, Number(env.SESSION_TTL_SECONDS || 28800));
            const expiresAt = nowIso(ttl);
            await env.DB.prepare(
              "INSERT INTO sessions (id, account_id, shop_id, expires_at) VALUES (?, ?, ?, ?)"
            ).bind(sessionId, account.id, account.shop_id, expiresAt).run();
            const secure = env.PAGES_ORIGIN && env.PAGES_ORIGIN.startsWith("https:");
            const sameSite = secure ? "None" : "Lax";
            const sessionCookie = `queuelite_session=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${ttl}${secure ? "; Secure" : ""}`;
            response = json({ ok: true, data: { csrfToken } }, 200,
              { "Set-Cookie": sessionCookie });
          }
        }
        }
      } else if (path === "/api/auth/logout" && request.method === "POST") {
        const auth = await requireAuth(request, env);
        if (!auth) response = error("Unauthorized", 401, "UNAUTHORIZED");
        else {
          const csrfError = requireCsrf(request, env, auth);
          if (csrfError) response = csrfError;
          else {
            await env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(auth.session_id).run();
            response = json({ ok: true, data: { loggedOut: true } },
              200, { "Set-Cookie": "queuelite_session=; Path=/; HttpOnly; Max-Age=0" });
          }
        }
      } else if (path === "/api/auth/me" && request.method === "GET") {
        const auth = await requireAuth(request, env);
        if (!auth) response = error("Unauthorized", 401, "UNAUTHORIZED");
        else response = json({ ok: true, data: { username: auth.username, shopId: auth.shop_id } });
      } else if (path.startsWith("/api/admin")) {
        const auth = await requireAuth(request, env);
        if (!auth) {
          response = error("Unauthorized", 401, "UNAUTHORIZED");
        } else {
          const csrfError = requireCsrf(request, env, auth);
          if (csrfError) response = csrfError;
          else if (path === "/api/admin/summary" && request.method === "GET") {
            const shopId = auth.shop_id;
            const [active, awaiting, preparing, ready, completed, low] = await env.DB.batch([
              env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status IN ('pending','confirmed','preparing','ready')").bind(shopId),
              env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status='pending'").bind(shopId),
              env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status='preparing'").bind(shopId),
              env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status='ready'").bind(shopId),
              env.DB.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status='completed' AND created_at>=strftime('%Y-%m-%d 00:00:00','now')").bind(shopId),
              env.DB.prepare("SELECT COUNT(*) c FROM products WHERE shop_id=? AND active=1 AND on_hand-reserved_stock<=low_stock_threshold").bind(shopId)
            ]);
            response = json({ ok: true, data: {
              activeOrders: active.results[0].c,
              awaitingConfirmation: awaiting.results[0].c,
              preparing: preparing.results[0].c,
              ready: ready.results[0].c,
              completedToday: completed.results[0].c,
              lowStock: low.results[0].c
            } });
          } else if (path === "/api/admin/products" && request.method === "GET") {
            const search = safeText(url.searchParams.get("q") || "", 80);
            let sql = `
              SELECT p.*, c.name AS category_name
              FROM products p LEFT JOIN categories c ON c.id=p.category_id
              WHERE p.shop_id=?
            `;
            const binds = [auth.shop_id];
            if (search) { sql += " AND lower(p.name) LIKE ?"; binds.push(`%${search.toLowerCase()}%`); }
            sql += " ORDER BY p.name";
            const rows = await env.DB.prepare(sql).bind(...binds).all();
            response = json({ ok: true, data: rows.results.map((p) => ({
              ...p, available: p.on_hand-p.reserved_stock
            })) });
          } else if (path === "/api/admin/products" && request.method === "POST") {
            let body; try { body = await readJson(request); } catch { response = error("Invalid JSON"); }
            if (!response) {
              const name = safeText(body.name, 120);
              const pricePaise = Number(body.pricePaise);
              const openingStock = Number(body.openingStock);
              const threshold = Number(body.lowStockThreshold ?? 0);
              const unit = safeText(body.unit, 20);
              if (!name || !Number.isInteger(pricePaise) || pricePaise < 0 ||
                  !Number.isInteger(openingStock) || openingStock < 0 ||
                  !Number.isInteger(threshold) || threshold < 0 || !unit) {
                response = error("Invalid product fields");
              } else {
                const id = randomHex(12);
                await env.DB.prepare(`
                  INSERT INTO products (
                    id,shop_id,name,description,price_paise,unit,on_hand,reserved_stock,
                    low_stock_threshold,image_url,active
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, '', ?)
                `).bind(id, auth.shop_id, name, safeText(body.description, 500),
                  pricePaise, unit, openingStock, threshold, body.active === false ? 0 : 1).run();
                if (openingStock) await env.DB.prepare(`
                  INSERT INTO inventory_movements (
                    id,shop_id,product_id,movement_type,quantity,balance_after,
                    reference_type,reference_id,note
                  ) VALUES (?, ?, ?, 'opening_stock', ?, ?, 'product', ?, 'Opening stock')
                `).bind(randomHex(8), auth.shop_id, id, openingStock, openingStock, id).run();
                response = json({ ok: true, data: { id } }, 201);
              }
            }
          } else if (path.match(/^\/api\/admin\/products\/[^/]+$/) && request.method === "PATCH") {
            const productId = decodeURIComponent(path.split("/")[4]);
            let body; try { body = await readJson(request); } catch { response = error("Invalid JSON"); }
            if (!response) {
              const owned = await env.DB.prepare(
                "SELECT id FROM products WHERE id=? AND shop_id=?"
              ).bind(productId, auth.shop_id).first();
              if (!owned) response = error("Product not found", 404, "NOT_FOUND");
              else {
                const fields = [];
                const binds = [];
                if (body.name !== undefined) { fields.push("name=?"); binds.push(safeText(body.name, 120)); }
                if (body.description !== undefined) { fields.push("description=?"); binds.push(safeText(body.description, 500)); }
                if (body.pricePaise !== undefined) { if (!Number.isInteger(body.pricePaise) || body.pricePaise < 0) { response = error("Invalid price"); } else { fields.push("price_paise=?"); binds.push(body.pricePaise); } }
                if (!response && body.unit !== undefined) { fields.push("unit=?"); binds.push(safeText(body.unit, 20)); }
                if (!response && body.lowStockThreshold !== undefined) { if (!Number.isInteger(body.lowStockThreshold) || body.lowStockThreshold < 0) response = error("Invalid low stock threshold"); else { fields.push("low_stock_threshold=?"); binds.push(body.lowStockThreshold); } }
                if (!response && body.active !== undefined) { if (typeof body.active !== "boolean") response = error("Invalid active flag"); else { fields.push("active=?"); binds.push(body.active ? 1 : 0); } }
                if (!response) {
                  if (!fields.length) response = error("No supported fields supplied");
                  else {
                    fields.push("updated_at=CURRENT_TIMESTAMP");
                    await env.DB.prepare(`UPDATE products SET ${fields.join(",")} WHERE id=? AND shop_id=?`)
                      .bind(...binds, productId, auth.shop_id).run();
                    response = json({ ok: true, data: { id: productId } });
                  }
                }
              }
            }
          } else if (path.match(/^\/api\/admin\/products\/[^/]+\/adjust-stock$/) && request.method === "POST") {
            const productId = decodeURIComponent(path.split("/")[4]);
            let body; try { body = await readJson(request); } catch { response = error("Invalid JSON"); }
            if (!response) {
              const delta = Number(body.delta);
              if (!Number.isInteger(delta) || delta === 0) response = error("Stock delta must be a non-zero integer");
              else {
                const product = await env.DB.prepare(
                  "SELECT id,on_hand,reserved_stock FROM products WHERE id=? AND shop_id=?"
                ).bind(productId, auth.shop_id).first();
                if (!product) response = error("Product not found", 404, "NOT_FOUND");
                else if (product.on_hand + delta < product.reserved_stock) response = error("Cannot set on-hand stock below reserved stock", 409, "INVALID_STOCK");
                else {
                  await env.DB.prepare(
                    "UPDATE products SET on_hand=on_hand+?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=?"
                  ).bind(delta, productId, auth.shop_id).run();
                  await env.DB.prepare(`
                    INSERT INTO inventory_movements (
                      id,shop_id,product_id,movement_type,quantity,balance_after,
                      reference_type,reference_id,note
                    ) VALUES (?, ?, ?, 'manual_adjustment', ?, (
                      SELECT on_hand-reserved_stock FROM products WHERE id=? AND shop_id=?
                    ), 'product', ?, ?)
                  `).bind(randomHex(8), auth.shop_id, productId, delta,
                    productId, auth.shop_id, productId, safeText(body.note, 200)).run();
                  response = json({ ok: true, data: { id: productId } });
                }
              }
            }
          } else if (path === "/api/admin/orders" && request.method === "GET") {
            const status = safeText(url.searchParams.get("status") || "", 20);
            let sql = "SELECT * FROM orders WHERE shop_id=?";
            const binds = [auth.shop_id];
            if (status) { sql += " AND status=?"; binds.push(status); }
            sql += " ORDER BY created_at DESC LIMIT 100";
            const rows = await env.DB.prepare(sql).bind(...binds).all();
            response = json({ ok: true, data: rows.results });
          } else if (path === "/api/admin/queue" && request.method === "GET") {
            const rows = await env.DB.prepare(`
              SELECT * FROM orders
              WHERE shop_id=? AND status IN ('pending','confirmed','preparing','ready')
              ORDER BY created_at
            `).bind(auth.shop_id).all();
            const data = [];
            for (const order of rows.results) {
              const items = await env.DB.prepare(
                "SELECT product_name,quantity,unit FROM order_items WHERE order_id=?"
              ).bind(order.id).all();
              data.push({ ...order, items: items.results });
            }
            response = json({ ok: true, data });
          } else if (path.match(/^\/api\/admin\/orders\/[^/]+\/transition$/) && request.method === "POST") {
            const orderId = decodeURIComponent(path.split("/")[4]);
            let body; try { body = await readJson(request); } catch { response = error("Invalid JSON"); }
            if (!response) {
              const next = safeText(body.status, 20);
              const allowed = {
                pending: ["confirmed","cancelled","expired"],
                confirmed: ["preparing","cancelled","expired"],
                preparing: ["ready","cancelled","expired"],
                ready: ["completed","cancelled","expired"],
                completed: [],
                cancelled: [],
                expired: []
              };
              const order = await env.DB.prepare(
                "SELECT * FROM orders WHERE id=? AND shop_id=?"
              ).bind(orderId, auth.shop_id).first();
              if (!order) response = error("Order not found", 404, "NOT_FOUND");
              else if (!allowed[order.status]?.includes(next)) response = error("Invalid order status transition", 409, "INVALID_TRANSITION");
              else {
                const reservation = await env.DB.prepare(
                  "SELECT * FROM reservations WHERE order_id=?"
                ).bind(orderId).first();
                const items = await env.DB.prepare(
                  "SELECT product_id,quantity FROM order_items WHERE order_id=?"
                ).bind(orderId).all();
                const statements = [
                  env.DB.prepare("UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=?")
                    .bind(next, orderId, auth.shop_id)
                ];
                if (next === "completed" && reservation?.status === "active") {
                  statements.push(env.DB.prepare(
                    "UPDATE reservations SET status='consumed', released_at=CURRENT_TIMESTAMP WHERE id=?"
                  ).bind(reservation.id));
                  for (const item of items.results) {
                    statements.push(
                      env.DB.prepare(
                        "UPDATE products SET on_hand=on_hand-?,reserved_stock=reserved_stock-?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=? AND reserved_stock>=?"
                      ).bind(item.quantity,item.quantity,item.product_id,auth.shop_id,item.quantity),
                      env.DB.prepare(`
                        INSERT INTO inventory_movements (
                          id,shop_id,product_id,movement_type,quantity,balance_after,
                          reference_type,reference_id,note
                        ) VALUES (?, ?, ?, 'order_completed', ?, (
                          SELECT on_hand-reserved_stock FROM products WHERE id=? AND shop_id=?
                        ), 'order', ?, 'Order fulfilled')
                      `).bind(randomHex(8),auth.shop_id,item.product_id,-item.quantity,
                        item.product_id,auth.shop_id,orderId)
                    );
                  }
                } else if (["cancelled","expired"].includes(next) && reservation?.status === "active") {
                  statements.push(env.DB.prepare(
                    "UPDATE reservations SET status=?, released_at=CURRENT_TIMESTAMP WHERE id=?"
                  ).bind(next === "cancelled" ? "cancelled" : "released", reservation.id));
                  for (const item of items.results) {
                    statements.push(
                      env.DB.prepare(
                        "UPDATE products SET reserved_stock=reserved_stock-?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=? AND reserved_stock>=?"
                      ).bind(item.quantity,item.product_id,auth.shop_id,item.quantity),
                      env.DB.prepare(`
                        INSERT INTO inventory_movements (
                          id,shop_id,product_id,movement_type,quantity,balance_after,
                          reference_type,reference_id,note
                        ) VALUES (?, ?, ?, ?, ?, (
                          SELECT on_hand-reserved_stock FROM products WHERE id=? AND shop_id=?
                        ), 'order', ?, ?)
                      `).bind(randomHex(8),auth.shop_id,item.product_id,
                        next === "cancelled" ? "reservation_cancelled" : "reservation_expired",
                        item.quantity,item.product_id,auth.shop_id,orderId,
                        next === "cancelled" ? "Shop cancelled reservation" : "Reservation expired")
                    );
                  }
                }
                await env.DB.batch(statements);
                response = json({ ok: true, data: { status: next } });
              }
            }
          } else if (path === "/api/admin/walk-in-sales" && request.method === "POST") {
            let body; try { body = await readJson(request); } catch { response = error("Invalid JSON"); }
            if (!response) {
              const items = Array.isArray(body.items) ? body.items : [];
              if (!items.length || items.length > 100) response = error("Sale must contain 1 to 100 items");
              else {
                const ids = new Set();
                let invalid = false;
                const normalized = [];
                for (const item of items) {
                  const productId=safeText(item.productId,100), quantity=Number(item.quantity);
                  if (!productId || !positiveInteger(quantity) || ids.has(productId)) { invalid=true; break; }
                  ids.add(productId); normalized.push({productId,quantity});
                }
                if (invalid) response = error("Invalid walk-in sale items");
                else {
                  const productRows = await env.DB.batch(normalized.map((item) =>
                    env.DB.prepare("SELECT id,name,price_paise,unit,on_hand,reserved_stock FROM products WHERE id=? AND shop_id=? AND active=1")
                      .bind(item.productId,auth.shop_id)
                  ));
                  const resolved=[];
                  let unavailable=false;
                  for(let i=0;i<normalized.length;i++){
                    const product=productRows[i].results[0];
                    if(!product || normalized[i].quantity>product.on_hand-product.reserved_stock) unavailable=true;
                    else resolved.push({...normalized[i],product});
                  }
                  if(unavailable) response=error("One or more products are unavailable",409,"OUT_OF_STOCK");
                  else {
                    const subtotal=resolved.reduce((sum,item)=>sum+item.quantity*item.product.price_paise,0);
                    const saleId=randomHex(12);
                    const statements=[env.DB.prepare(
                      "INSERT INTO walk_in_sales(id,shop_id,subtotal_paise,customer_name) VALUES(?,?,?,?)"
                    ).bind(saleId,auth.shop_id,subtotal,safeText(body.customerName,80))];
                    for(const item of resolved){
                      const saleItemId=randomHex(12);
                      statements.push(
                        env.DB.prepare(`
                          INSERT INTO walk_in_sale_items(id,sale_id,product_id,shop_id,product_name,quantity,unit_price_paise,line_total_paise)
                          VALUES(?,?,?,?,?,?,?,?)
                        `).bind(saleItemId,saleId,item.productId,auth.shop_id,item.product.name,
                          item.quantity,item.product.price_paise,item.quantity*item.product.price_paise),
                        env.DB.prepare(
                          "UPDATE products SET on_hand=on_hand-?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=? AND on_hand-reserved_stock>=?"
                        ).bind(item.quantity,item.productId,auth.shop_id,item.quantity),
                        env.DB.prepare(`
                          INSERT INTO inventory_movements(
                            id,shop_id,product_id,movement_type,quantity,balance_after,
                            reference_type,reference_id,note
                          ) VALUES(?,?,?,?,(
                            SELECT on_hand-reserved_stock FROM products WHERE id=? AND shop_id=?
                          ),'walk_in_sale',?,?)
                        `).bind(randomHex(8),auth.shop_id,item.productId,"walk_in_sale",
                          -item.quantity,item.productId,auth.shop_id,saleId,"Walk-in sale")
                      );
                    }
                    try { await env.DB.batch(statements); response=json({ok:true,data:{id:saleId,subtotalPaise:subtotal}},201); }
                    catch(caught){ response=caught.message?.includes("insufficient_stock")?
                      error("Reserved or on-hand stock changed",409,"OUT_OF_STOCK"):
                      error("Walk-in sale could not be created",500,"INTERNAL_ERROR"); }
                  }
                }
              }
            }
          } else if (path.match(/^\/api\/admin\/shops\/[^/]+\/qr$/) && request.method === "GET") {
            const shopId = decodeURIComponent(path.split("/")[4]);
            if (shopId !== auth.shop_id) response=error("Forbidden",403,"FORBIDDEN");
            else {
              const shopUrl = new URL(`/shop.html?shop=${encodeURIComponent(shopId)}`, env.PAGES_ORIGIN || request.url).toString();
              const qr = qrcode(0, "M");
              qr.addData(shopUrl);
              qr.make();
              const svg = qr.createSvgTag({ scalable:true, margin:4 });
              response=new Response(svg,{
                status:200,
                headers:{ "content-type":"image/svg+xml","cache-control":"private,max-age=300" }
              });
            }
          } else {
            response=error("Endpoint not found",404,"NOT_FOUND");
          }
        }
      } else if (path === "/api/internal/expire" && request.method === "POST") {
        const secret=request.headers.get("Authorization");
        if (!env.EXPIRE_SECRET || secret !== `Bearer ${env.EXPIRE_SECRET}`) response=error("Forbidden",403,"FORBIDDEN");
        else {
          const count=await expireReservations(env.DB);
          response=json({ok:true,data:{expiredReservations:count}});
        }
      } else {
        response=error("Endpoint not found",404,"NOT_FOUND");
      }
    } catch (caught) {
      console.error(caught);
      response=error("Unexpected server error",500,"INTERNAL_ERROR");
    }
    return withSecurityHeaders(response, cors);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(expireReservations(env.DB).catch((error) => console.error(error)));
  }
};
