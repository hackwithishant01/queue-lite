import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import qrcode from "qrcode-generator";

const root = process.cwd();
const publicDir = path.join(root, "public");
const dbPath = path.join(root, "queue-dev.sqlite");
const db = new Database(dbPath);
db.pragma("foreign_keys = ON");
const initialized = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND name='shops'"
).get();
if (!initialized) {
  db.exec(fs.readFileSync(path.join(root, "migrations", "0001_init.sql"), "utf8"));
  db.exec(fs.readFileSync(path.join(root, "migrations", "0002_seed.sql"), "utf8"));
}

if (process.env.DEV_OWNER_USERNAME && process.env.DEV_OWNER_PASSWORD) {
  const salt = crypto.randomBytes(16);
  const iterations = 120000;
  const hash = crypto.pbkdf2Sync(process.env.DEV_OWNER_PASSWORD, salt, iterations, 32, "sha256");
  db.prepare(`
    INSERT OR REPLACE INTO shopkeeper_accounts
      (id,shop_id,username,password_hash)
    VALUES (?,?,?,?)
  `).run(
    crypto.randomBytes(12).toString("hex"),
    "local-shop",
    process.env.DEV_OWNER_USERNAME.toLowerCase(),
    `pbkdf2$${iterations}$${salt.toString("hex")}$${hash.toString("hex")}`
  );
}

const sessions = new Map();
const csrfTokens = new Map();
const mutating = new Set(["POST", "PATCH", "DELETE"]);

function send(res, status, data, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(data));
}
function ok(res, data, status = 200, headers) {
  send(res, status, { ok: true, data }, headers);
}
function fail(res, message, status = 400, code = "BAD_REQUEST") {
  send(res, status, { ok: false, error: { code, message } });
}
async function body(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 65536) throw new Error("REQUEST_TOO_LARGE");
  }
  return raw ? JSON.parse(raw) : {};
}
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((part) => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}
function auth(req, res) {
  const sessionId = cookies(req).queuelite_session;
  const auth = sessions.get(sessionId);
  if (!auth) { fail(res, "Unauthorized", 401, "UNAUTHORIZED"); return null; }
  if (mutating.has(req.method) && req.headers["x-csrf-token"] !== auth.csrf) {
    fail(res, "CSRF validation failed", 403, "FORBIDDEN"); return null;
  }
  return auth;
}
function verifyPassword(password, stored) {
  const [algorithm, iterationText, saltHex, hashHex] = stored.split("$");
  if (algorithm !== "pbkdf2") return false;
  const actual = crypto.pbkdf2Sync(password, Buffer.from(saltHex, "hex"),
    Number(iterationText), 32, "sha256").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(hashHex, "hex"));
}
function paise(value) { return Number(value) || 0; }
function randomHex(bytes = 12) { return crypto.randomBytes(bytes).toString("hex"); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  try {
    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/health") return ok(res, { service: "queuelite" });

      const shopMatch = pathname.match(/^\/api\/shops\/([^/]+)(?:\/(.*))?$/);
      if (shopMatch && req.method === "GET") {
        const shopId = decodeURIComponent(shopMatch[1]);
        const shop = db.prepare("SELECT id,name,address,logo_initials,is_open,updated_at FROM shops WHERE id=?").get(shopId);
        if (!shop) return fail(res, "Shop not found", 404, "NOT_FOUND");
        if (!shopMatch[2]) return ok(res, shop);
        if (shopMatch[2] === "categories") {
          return ok(res, db.prepare("SELECT id,name FROM categories WHERE shop_id=? ORDER BY name").all(shopId));
        }
        if (shopMatch[2] === "products") {
          const search = (url.searchParams.get("q") || "").toLowerCase();
          const category = url.searchParams.get("category") || "";
          let rows = db.prepare(`
            SELECT p.id,p.name,p.description,p.price_paise,p.unit,p.on_hand,p.reserved_stock,
                   p.image_url,p.active,p.category_id,c.name AS category_name
            FROM products p LEFT JOIN categories c ON c.id=p.category_id
            WHERE p.shop_id=? AND p.active=1
          `).all(shopId);
          rows = rows.filter((p) =>
            (!search || p.name.toLowerCase().includes(search)) &&
            (!category || p.category_id === category)
          );
          return ok(res, rows.map((p) => ({ ...p, available: Math.max(0, p.on_hand-p.reserved_stock) })));
        }
      }

      const createOrder = pathname.match(/^\/api\/shops\/([^/]+)\/orders$/);
      if (createOrder && req.method === "POST") {
        const shopId = decodeURIComponent(createOrder[1]);
        const shop = db.prepare("SELECT id FROM shops WHERE id=?").get(shopId);
        if (!shop) return fail(res, "Shop not found", 404, "NOT_FOUND");
        const input = await body(req);
        if (!input.customerName?.trim()) return fail(res, "Customer name is required");
        if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100)
          return fail(res, "Cart must contain between 1 and 100 items");

        const ids = new Set();
        for (const item of input.items) {
          if (!Number.isInteger(item.quantity) || item.quantity <= 0 || ids.has(item.productId))
            return fail(res, "Each product must be unique and have a positive whole-number quantity");
          ids.add(item.productId);
        }
        if (input.idempotencyKey) {
          const existing = db.prepare(
            "SELECT id,queue_token,tracking_token,status,reservation_expires_at FROM orders WHERE shop_id=? AND idempotency_key=?"
          ).get(shopId, input.idempotencyKey);
          if (existing) return ok(res, {
            orderId: existing.id,
            trackingToken: existing.tracking_token,
            queueToken: existing.queue_token,
            expiresAt: existing.reservation_expires_at,
            status: existing.status
          });
        }

        const tx = db.transaction(() => {
          let subtotal = 0;
          const resolved = [];
          for (const item of input.items) {
            const product = db.prepare(
              "SELECT * FROM products WHERE id=? AND shop_id=? AND active=1"
            ).get(item.productId, shopId);
            if (!product || product.on_hand-product.reserved_stock < item.quantity)
              throw new Error("OUT_OF_STOCK");
            subtotal += item.quantity*product.price_paise;
            resolved.push({ item, product });
          }
          const orderId = randomHex();
          const trackingToken = randomHex(24);
          let queueToken;
          do { queueToken = String(crypto.randomInt(1000000)).padStart(6,"0"); }
          while (db.prepare("SELECT 1 FROM orders WHERE shop_id=? AND queue_token=?").get(shopId, queueToken));
          const expiresAt = new Date(Date.now()+10*60*1000).toISOString();
          db.prepare(`
            INSERT INTO orders (
              id,shop_id,customer_name,contact,status,subtotal_paise,tracking_token,
              queue_token,idempotency_key,reservation_expires_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
          `).run(orderId,shopId,input.customerName.trim(),input.contact?.trim()||"",
            "pending",subtotal,trackingToken,queueToken,input.idempotencyKey||null,expiresAt);
          db.prepare("INSERT INTO reservations (id,order_id,shop_id,status,expires_at) VALUES (?,?,?,?,?)")
            .run(randomHex(),orderId,shopId,"active",expiresAt);
          for (const {item,product} of resolved) {
            db.prepare(`
              INSERT INTO order_items (
                id,order_id,product_id,shop_id,product_name,unit,quantity,
                unit_price_paise,line_total_paise
              ) VALUES (?,?,?,?,?,?,?,?,?)
            `).run(randomHex(),orderId,product.id,shopId,product.name,product.unit,
              item.quantity,product.price_paise,item.quantity*product.price_paise);
            const changed = db.prepare(`
              UPDATE products SET reserved_stock=reserved_stock+?,updated_at=CURRENT_TIMESTAMP
              WHERE id=? AND shop_id=? AND on_hand-reserved_stock>=?
            `).run(item.quantity,product.id,shopId,item.quantity);
            if (changed.changes !== 1) throw new Error("OUT_OF_STOCK");
          }
          return { orderId,trackingToken,queueToken,expiresAt,status:"pending",subtotalPaise:subtotal };
        });
        try { return ok(res, tx(), 201); }
        catch (error) {
          if (error.message === "OUT_OF_STOCK") return fail(res,"Stock changed while the order was being placed",409,"OUT_OF_STOCK");
          throw error;
        }
      }

      const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
      if (statusMatch && req.method === "GET") {
        const order = db.prepare(`
          SELECT o.*,s.name AS shop_name FROM orders o JOIN shops s ON s.id=o.shop_id
          WHERE o.tracking_token=?
        `).get(decodeURIComponent(statusMatch[1]));
        if (!order) return fail(res,"Order not found",404,"NOT_FOUND");
        const items = db.prepare(
          "SELECT product_name,unit,quantity,unit_price_paise,line_total_paise FROM order_items WHERE order_id=?"
        ).all(order.id);
        const ahead = db.prepare(`
          SELECT COUNT(*) count FROM orders
          WHERE shop_id=? AND status IN ('pending','confirmed','preparing','ready')
            AND id!=?
        `).get(order.shop_id,order.id).count;
        const explanations = {pending:"Your reservation is active.",confirmed:"The shop confirmed your order.",
          preparing:"Your order is being prepared.",ready:"Your order is ready for collection.",
          completed:"This order has been collected.",cancelled:"This order was cancelled.",
          expired:"The reservation expired."};
        return ok(res,{
          orderId: order.id,
          shopName: order.shop_name,
          queueToken: order.queue_token,
          status: order.status,
          statusExplanation: explanations[order.status],
          ordersAhead:["pending","confirmed","preparing","ready"].includes(order.status)?ahead:0,
          items,
          subtotalPaise: order.subtotal_paise,
          expiresAt: order.reservation_expires_at,
          createdAt: order.created_at,
          updatedAt: order.updated_at
        });
      }

      const cancelMatch = pathname.match(/^\/api\/orders\/([^/]+)\/cancel$/);
      if (cancelMatch && req.method === "POST") {
        const order = db.prepare("SELECT * FROM orders WHERE tracking_token=?")
          .get(decodeURIComponent(cancelMatch[1]));
        if (!order) return fail(res,"Order not found",404,"NOT_FOUND");
        if (!["pending","confirmed","preparing","ready"].includes(order.status))
          return fail(res,"This order can no longer be cancelled",409,"INVALID_TRANSITION");
        const reservation = db.prepare(
          "SELECT * FROM reservations WHERE order_id=? AND status='active'"
        ).get(order.id);
        if (!reservation) return fail(res,"Reservation is no longer active",409,"INVALID_TRANSITION");
        db.transaction(()=>{
          db.prepare("UPDATE orders SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(order.id);
          db.prepare("UPDATE reservations SET status='cancelled',released_at=CURRENT_TIMESTAMP WHERE id=?").run(reservation.id);
          for(const item of db.prepare("SELECT * FROM order_items WHERE order_id=?").all(order.id)){
            db.prepare("UPDATE products SET reserved_stock=reserved_stock-? WHERE id=? AND shop_id=?")
              .run(item.quantity,item.product_id,order.shop_id);
          }
        })();
        return ok(res,{status:"cancelled"});
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        const input = await body(req);
        const account = db.prepare(
          "SELECT id,shop_id,username,password_hash FROM shopkeeper_accounts WHERE lower(username)=?"
        ).get((input.username||"").trim().toLowerCase());
        if (!account || !verifyPassword(input.password||"",account.password_hash))
          return fail(res,"Invalid username or password",401,"UNAUTHORIZED");
        const sessionId=randomHex(32), csrf=randomHex(24);
        sessions.set(sessionId,{shopId:account.shop_id,username:account.username,csrf});
        res.setHeader("Set-Cookie",`queuelite_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax`);
        return ok(res,{csrfToken:csrf});
      }
      if (pathname === "/api/auth/logout" && req.method === "POST") {
        const a=auth(req,res); if(!a)return;
        for(const [id,value] of sessions) if(value===a) sessions.delete(id);
        res.setHeader("Set-Cookie","queuelite_session=; Path=/; HttpOnly; Max-Age=0");
        return ok(res,{loggedOut:true});
      }
      if (pathname === "/api/auth/me" && req.method === "GET") {
        const a=auth(req,res); if(!a)return;
        return ok(res,{username:a.username,shopId:a.shopId});
      }

      if (pathname.startsWith("/api/admin")) {
        const a=auth(req,res); if(!a)return;
        if(pathname==="/api/admin/summary"&&req.method==="GET"){
          const count=(status)=>db.prepare("SELECT COUNT(*) c FROM orders WHERE shop_id=? AND status=?").get(a.shopId,status).c;
          const low=db.prepare("SELECT COUNT(*) c FROM products WHERE shop_id=? AND active=1 AND on_hand-reserved_stock<=low_stock_threshold").get(a.shopId).c;
          return ok(res,{activeOrders:count("pending")+count("confirmed")+count("preparing")+count("ready"),
            awaitingConfirmation:count("pending"),preparing:count("preparing"),ready:count("ready"),
            completedToday:count("completed"),lowStock:low});
        }
        if(pathname==="/api/admin/products"&&req.method==="GET"){
          const rows=db.prepare("SELECT p.*,c.name category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.shop_id=?").all(a.shopId);
          return ok(res,rows.map(p=>({...p,available:p.on_hand-p.reserved_stock})));
        }
        if(pathname==="/api/admin/products"&&req.method==="POST"){
          const input=await body(req);
          if(!input.name||!Number.isInteger(input.pricePaise)||input.pricePaise<0||
             !Number.isInteger(input.openingStock)||input.openingStock<0) return fail(res,"Invalid product fields");
          const id=randomHex();
          db.prepare(`
            INSERT INTO products(id,shop_id,name,description,price_paise,unit,on_hand,reserved_stock,low_stock_threshold,active)
            VALUES(?,?,?,?,?,?,?,?,?,?)
          `).run(id,a.shopId,input.name.trim(),input.description||"",input.pricePaise,input.unit||"piece",
            input.openingStock,0,input.lowStockThreshold||0,input.active===false?0:1);
          return ok(res,{id},201);
        }
        const adjust=pathname.match(/^\/api\/admin\/products\/([^/]+)\/adjust-stock$/);
        if(adjust&&req.method==="POST"){
          const input=await body(req), productId=decodeURIComponent(adjust[1]), delta=Number(input.delta);
          const product=db.prepare("SELECT * FROM products WHERE id=? AND shop_id=?").get(productId,a.shopId);
          if(!product)return fail(res,"Product not found",404,"NOT_FOUND");
          if(!Number.isInteger(delta)||delta===0)return fail(res,"Stock delta must be a non-zero integer");
          if(product.on_hand+delta<product.reserved_stock)return fail(res,"Cannot set on-hand stock below reserved stock",409,"INVALID_STOCK");
          db.prepare("UPDATE products SET on_hand=on_hand+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND shop_id=?")
            .run(delta,productId,a.shopId);
          return ok(res,{id:productId});
        }
        if(pathname==="/api/admin/queue"&&req.method==="GET"){
          const rows=db.prepare("SELECT * FROM orders WHERE shop_id=? AND status IN ('pending','confirmed','preparing','ready') ORDER BY created_at").all(a.shopId);
          return ok(res,rows.map(order=>({...order,items:db.prepare("SELECT product_name,quantity,unit FROM order_items WHERE order_id=?").all(order.id)})));
        }
        const transition=pathname.match(/^\/api\/admin\/orders\/([^/]+)\/transition$/);
        if(transition&&req.method==="POST"){
          const input=await body(req), orderId=decodeURIComponent(transition[1]);
          const order=db.prepare("SELECT * FROM orders WHERE id=? AND shop_id=?").get(orderId,a.shopId);
          if(!order)return fail(res,"Order not found",404,"NOT_FOUND");
          const allowed={pending:["confirmed","cancelled"],confirmed:["preparing","cancelled"],preparing:["ready","cancelled"],ready:["completed","cancelled"]};
          if(!allowed[order.status]?.includes(input.status))return fail(res,"Invalid order status transition",409,"INVALID_TRANSITION");
          db.transaction(()=>{
            db.prepare("UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(input.status,orderId);
            if(input.status==="completed"){
              const reservation=db.prepare("SELECT * FROM reservations WHERE order_id=?").get(orderId);
              if(reservation?.status==="active"){
                db.prepare("UPDATE reservations SET status='consumed',released_at=CURRENT_TIMESTAMP WHERE id=?").run(reservation.id);
                for(const item of db.prepare("SELECT * FROM order_items WHERE order_id=?").all(orderId)){
                  db.prepare("UPDATE products SET on_hand=on_hand-?,reserved_stock=reserved_stock-?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
                    .run(item.quantity,item.quantity,item.product_id);
                }
              }
            }
          })();
          return ok(res,{status:input.status});
        }
        if(pathname==="/api/admin/walk-in-sales"&&req.method==="POST"){
          const input=await body(req);
          if(!Array.isArray(input.items)||input.items.length<1)return fail(res,"Sale must contain at least one item");
          let subtotal=0;
          const saleId=randomHex();
          db.transaction(()=>{
            db.prepare("INSERT INTO walk_in_sales(id,shop_id,subtotal_paise,customer_name) VALUES(?,?,?,?)").run(saleId,a.shopId,0,input.customerName||"");
            for(const item of input.items){
              if(!Number.isInteger(item.quantity)||item.quantity<=0)throw new Error("INVALID_QUANTITY");
              const product=db.prepare("SELECT * FROM products WHERE id=? AND shop_id=? AND active=1").get(item.productId,a.shopId);
              if(!product||product.on_hand-product.reserved_stock<item.quantity)throw new Error("OUT_OF_STOCK");
              subtotal+=item.quantity*product.price_paise;
              db.prepare("INSERT INTO walk_in_sale_items(id,sale_id,product_id,shop_id,product_name,quantity,unit_price_paise,line_total_paise) VALUES(?,?,?,?,?,?,?,?)")
                .run(randomHex(),saleId,product.id,a.shopId,product.name,item.quantity,product.price_paise,item.quantity*product.price_paise);
              db.prepare("UPDATE products SET on_hand=on_hand-?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(item.quantity,product.id);
            }
            db.prepare("UPDATE walk_in_sales SET subtotal_paise=? WHERE id=?").run(subtotal,saleId);
          })();
          return ok(res,{id:saleId,subtotalPaise:subtotal},201);
        }
        const qr=pathname.match(/^\/api\/admin\/shops\/([^/]+)\/qr$/);
        if(qr&&req.method==="GET"){
          if(decodeURIComponent(qr[1])!==a.shopId)return fail(res,"Forbidden",403,"FORBIDDEN");
          const qrCode=qrcode(0,"M");qrCode.addData(`http://localhost:8788/shop.html?shop=${a.shopId}`);qrCode.make();
          res.writeHead(200,{"Content-Type":"image/svg+xml","Cache-Control":"private,max-age=300"});
          return res.end(qrCode.createSvgTag({scalable:true,margin:4}));
        }
      }
      return fail(res,"Endpoint not found",404,"NOT_FOUND");
    }

    let relative=pathname==="/"?"index.html":decodeURIComponent(pathname).replace(/^\/+/,"");
    const file=path.normalize(path.join(publicDir,relative));
    if(!file.startsWith(publicDir)||!fs.existsSync(file)||fs.statSync(file).isDirectory()) {
      res.writeHead(404);return res.end("Not found");
    }
    const types={".html":"text/html",".css":"text/css",".js":"text/javascript",".svg":"image/svg+xml",".png":"image/png"};
    res.writeHead(200,{"Content-Type":types[path.extname(file)]||"application/octet-stream"});
    fs.createReadStream(file).pipe(res);
  } catch(error) {
    if(error instanceof SyntaxError)return fail(res,"Invalid JSON");
    console.error(error); return fail(res,"Unexpected server error",500,"INTERNAL_ERROR");
  }
});

server.listen(8788,"0.0.0.0",()=>{
  console.log("QueueLite local app: http://localhost:8788");
  console.log("SQLite database:",dbPath);
});
