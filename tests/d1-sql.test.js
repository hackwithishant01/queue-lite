import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Database from "better-sqlite3";

function createDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  db.exec(fs.readFileSync(new URL("../migrations/0002_seed.sql", import.meta.url), "utf8"));
  return db;
}

test("migrations create schema and seed only demo data", () => {
  const db = createDb();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM shops").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM products").get().count, 3);
  db.close();
});

test("online reservation trigger prevents overselling", () => {
  const db = createDb();
  const insert = db.prepare(`
    INSERT INTO order_items (
      id,order_id,product_id,shop_id,product_name,unit,
      quantity,unit_price_paise,line_total_paise
    ) VALUES (?,?,?,?,?,?,?,?,?)
  `);
  db.prepare(`
    INSERT INTO orders (
      id,shop_id,customer_name,status,subtotal_paise,tracking_token,queue_token,
      reservation_expires_at
    ) VALUES ('o1','local-shop','Sam','pending',18000,'track1','000001',
      '2099-01-01T00:00:00Z')
  `).run();
  assert.doesNotThrow(() => insert.run(
    "i1","o1","prod-apples","local-shop","Fresh Apples","kg",20,18000,360000
  ));
  db.prepare("UPDATE products SET reserved_stock=20 WHERE id='prod-apples'").run();
  assert.throws(() => insert.run(
    "i2","o1","prod-apples","local-shop","Fresh Apples","kg",1,18000,18000
  ), /insufficient_stock/);
  db.close();
});

test("walk-in trigger cannot consume reserved stock", () => {
  const db = createDb();
  db.prepare("UPDATE products SET reserved_stock=5 WHERE id='prod-apples'").run();
  db.prepare(`
    INSERT INTO walk_in_sales (id,shop_id,subtotal_paise,customer_name)
    VALUES ('s1','local-shop',36000,'')
  `).run();
  const insert = db.prepare(`
    INSERT INTO walk_in_sale_items (
      id,sale_id,product_id,shop_id,product_name,quantity,unit_price_paise,line_total_paise
    ) VALUES (?,?,?,?,?,?,?,?)
  `);
  assert.doesNotThrow(() => insert.run(
    "si1","s1","prod-apples","local-shop","Fresh Apples",15,18000,270000
  ));
  db.prepare("UPDATE products SET on_hand=on_hand-15 WHERE id='prod-apples'").run();
  assert.throws(() => insert.run(
    "si2","s1","prod-apples","local-shop","Fresh Apples",1,18000,18000
  ), /insufficient_stock/);
  db.close();
});
