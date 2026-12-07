# QueueLite

QueueLite is a mobile-first QR storefront and shopkeeper queue/inventory system for grocery shops. It uses vanilla HTML/CSS/JavaScript, Cloudflare Workers, and Cloudflare D1.

## Architecture

```mermaid
flowchart LR
  Customer[Customer phone] -->|Cloudflare Pages| Storefront[Vanilla frontend]
  Storefront -->|Fetch JSON| Worker[Workers API]
  Shopkeeper[Shopkeeper] -->|Session cookie| Worker
  Worker -->|Prepared SQL| D1[(Cloudflare D1 SQLite)]
  Cron[Cron trigger] -->|Every 5 minutes| Worker
```

Inventory stores physical on-hand stock and active reserved stock separately:

- `available = on_hand - reserved_stock`
- Online checkout increases `reserved_stock`.
- Fulfilment decreases both `on_hand` and `reserved_stock`.
- Cancellation and expiry decrease `reserved_stock` only.
- Walk-in sales decrease `on_hand` only, and cannot consume stock below active reservations.

An order is active while its status is `pending`, `confirmed`, `preparing`, or `ready`. Queue position is calculated dynamically from creation time, not stored as a fixed number. Completing, cancelling, or expiring an order removes it from the active queue.

Reservation expiry is stored on both `orders` and `reservations`. A five-minute Worker cron calls the idempotent expiry process. `POST /api/internal/expire` is available for manual/monitoring use and requires `EXPIRE_SECRET`.

## Project structure

```text
public/             Vanilla frontend
worker/src/         Worker API and business rules
worker/src/index.js Cloudflare entry point
migrations/         D1 migrations and local demo seed
scripts/            Initial shopkeeper provisioning
tests/              Automated Node tests
```

## Prerequisites

- Node.js 20 or 22 LTS
- npm
- A Cloudflare account
- Wrangler installed through this project

## Local setup

```powershell
npm install
npx wrangler login
npx wrangler d1 create queuelite-db
npm run db:migrate
npm run dev
```

The migration includes demo products but no shopkeeper account or password.

Serve the Pages frontend separately or combine local processes:

```powershell
npx wrangler pages dev public --compatibility-date=2026-01-01 --port 8788
npm run dev
```

Set `PAGES_ORIGIN=http://localhost:8788` in `.dev.vars` and set the `<meta name="api-base">` value in the frontend HTML files to `http://localhost:8787` for local cross-origin development. On same-origin deployments, keep it empty.

## D1 setup

Create the database:

```powershell
npx wrangler d1 create queuelite-db
```

Copy the returned database ID into `wrangler.toml`, replacing `replace-with-d1-database-id`.

Local migration:

```powershell
npm run db:migrate
```

Remote migration:

```powershell
npm run db:migrate:remote
```

Rollback: D1 migrations are not automatically reversible. Back up before applying production migrations and use a new corrective migration if a rollback is needed. D1 Time Travel can restore the database to a point within the retention window.

## Provision the initial shopkeeper

No default password is shipped. Provision locally:

```powershell
npm run provision -- --shop local-shop --name "Demo Grocery" --username owner --password "<strong-unique-password>"
```

Provision a remote database:

```powershell
npm run provision -- --shop local-shop --name "My Grocery" --username owner --password "<strong-unique-password>" --remote
```

The script generates PBKDF2-SHA-256 password material and invokes Wrangler. Do not commit real passwords or hashes.

## Environment and secrets

Set these on the Worker:

- `PAGES_ORIGIN`: exact Pages origin, for example `https://queuelite.pages.dev`
- `SESSION_TTL_SECONDS`: optional, defaults to `28800`
- `EXPIRE_SECRET`: a strong random secret for manual expiry processing

```powershell
npx wrangler secret put EXPIRE_SECRET
npx wrangler secret put PAGES_ORIGIN
```

Update `PAGES_ORIGIN` also in `[vars]` or remove it only for same-origin development.

## QR code

The dashboard receives an SVG QR from `GET /api/admin/shops/:shopId/qr`. The QR encodes the Cloudflare Pages storefront URL. The SVG is generated locally with `qrcode-generator`; license and source are recorded through the npm package.

## API

All success responses use `{ "ok": true, "data": ... }`. Errors use `{ "ok": false, "error": { "code": "...", "message": "..." } }`.

### Public

- `GET /api/health`
- `GET /api/shops/:shopId`
- `GET /api/shops/:shopId/products`
- `GET /api/shops/:shopId/categories`
- `POST /api/shops/:shopId/orders`
- `GET /api/orders/:trackingToken/status`
- `POST /api/orders/:trackingToken/cancel`

Create order body:

```json
{
  "customerName": "Sam",
  "contact": "",
  "idempotencyKey": "client-generated-uuid",
  "items": [
    { "productId": "prod-apples", "quantity": 2 }
  ]
}
```

### Authentication

- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`

Login body: `{ "username": "owner", "password": "..." }`.

The session cookie is `HttpOnly` and `Secure` on HTTPS. A separate JavaScript-readable CSRF cookie and `X-CSRF-Token` header protect mutating cross-origin requests. Session TTL defaults to eight hours.

### Shopkeeper

- `GET /api/admin/summary`
- `GET /api/admin/products`
- `POST /api/admin/products`
- `PATCH /api/admin/products/:productId`
- `POST /api/admin/products/:productId/adjust-stock`
- `GET /api/admin/orders`
- `GET /api/admin/queue`
- `POST /api/admin/orders/:orderId/transition`
- `POST /api/admin/walk-in-sales`
- `GET /api/admin/shops/:shopId/qr`

Product body fields: `name`, `description`, `unit`, `pricePaise`, `openingStock`, `lowStockThreshold`, `active`.

Stock adjustment body: `{ "delta": 5, "note": "Reason" }`.

Transition body: `{ "status": "confirmed" }`.

Walk-in sale body:

```json
{ "customerName": "", "items": [{ "productId": "prod-apples", "quantity": 1 }] }
```

## Testing

```powershell
npm test
```

The included Node tests cover available stock, cart validation, integer paise totals, and lifecycle transitions. D1 migration and live API validation should also be run with the local Worker. At present, this environment did not complete Wrangler local runtime startup because `workerd` returned `spawn UNKNOWN`; do not report live D1 tests as passed until rerun successfully.

Start the API and frontend in two terminals:

```powershell
npm run dev
npx wrangler pages dev public --port 8788
```

Critical manual checks: create an order, submit its idempotency key twice, cancel it, fulfil it, create two competing orders for the last stock unit, record a walk-in sale, and wait for expiry or call the protected expiry endpoint.

## Deployment

1. Create and migrate the D1 database.
2. Replace the placeholder D1 database ID in `wrangler.toml`.
3. Add the custom Worker variables and secrets.
4. Deploy: `npm run deploy`.
5. Create a Cloudflare Pages project and deploy `public/`:
   - Git integration build command: none
   - build output directory: `public`
6. Set each frontend `<meta name="api-base" content="">` to the Worker URL.
7. Set the Worker `PAGES_ORIGIN` variable to the exact Pages URL.
8. Provision the shopkeeper against the remote D1 database.
9. Verify `/api/health`, login, a storefront, QR output, and order tracking.
10. Redeploy by pushing to GitHub or rerunning Wrangler.

## Free-tier notes

Cloudflare Workers, Pages, and D1 expose free allocations, but limits and billing terms can change. Verify the current D1 and Workers pricing pages before production use. The Worker cron, Pages traffic, D1 row/storage usage, D1 databases, and image/static asset requests count toward plan limits. QR generation has no mandatory third-party API cost. Custom domains and paid services for SMS, email, payments, or backups are not required by this MVP and may cost extra.

## Security considerations

- Passwords use PBKDF2-SHA-256 with a unique random salt.
- Use strong unique passwords and rotate the initial owner password.
- Sessions are database-backed and expire.
- Protected routes verify session and shop ownership.
- Mutating same-origin requests and cross-origin admin requests use CSRF protection.
- D1 access uses prepared statements.
- Prices and stock are server-authoritative.
- `PAGES_ORIGIN` restricts credentialed CORS responses.
- Do not expose `EXPIRE_SECRET` to frontend code.
- Login rate limiting is not global in this MVP; Cloudflare rules/WAF or Durable Objects/KV can be added before high-risk internet exposure.
- The customer tracking credential is an unguessable 192-bit token, not an enumerated order ID.
- Customer contact details are optional and should not be used for payment or marketing.
