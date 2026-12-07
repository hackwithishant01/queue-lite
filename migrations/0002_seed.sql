INSERT INTO shops (id, name, address, logo_initials, is_open)
VALUES ('local-shop', 'Local Grocery', 'Demo address - update in dashboard', 'LG', 1);

INSERT INTO categories (id, shop_id, name) VALUES
  ('cat-fruits', 'local-shop', 'Fruits'),
  ('cat-grocery', 'local-shop', 'Grocery');

INSERT INTO products (
  id, shop_id, category_id, name, description, price_paise, unit,
  on_hand, reserved_stock, low_stock_threshold, active
) VALUES
  ('prod-apples', 'local-shop', 'cat-fruits', 'Fresh Apples', 'Local seasonal apples', 18000, 'kg', 20, 0, 5, 1),
  ('prod-rice', 'local-shop', 'cat-grocery', 'Basmati Rice', 'Premium long grain rice', 12000, 'kg', 25, 0, 5, 1),
  ('prod-milk', 'local-shop', 'cat-grocery', 'Fresh Milk', 'Pasteurized toned milk', 6500, 'litre', 12, 0, 3, 1);
