CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'sales',
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT,
  company TEXT,
  country TEXT,
  default_currency TEXT NOT NULL DEFAULT 'USD',
  default_incoterm TEXT,
  payment_terms TEXT,
  default_port TEXT,
  shipping_address TEXT,
  billing_address TEXT,
  importer_name TEXT,
  importer_id TEXT,
  consignee_name TEXT,
  consignee_address TEXT,
  notify_party_name TEXT,
  notify_party_address TEXT,
  contact_role TEXT,
  internal_notes TEXT,
  source TEXT,
  inquiry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_inquiry_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_customers_created_at ON customers(created_at);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  role TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_contacts_customer_id ON contacts(customer_id);

CREATE TABLE IF NOT EXISTS inquiries (
  id TEXT PRIMARY KEY,
  customer_id TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  assignee_id TEXT,
  lang TEXT,
  source TEXT,
  page_url TEXT,
  product TEXT,
  quantity TEXT,
  oem TEXT,
  port TEXT,
  deadline TEXT,
  message TEXT NOT NULL,
  contact_json TEXT NOT NULL,
  timeline_json TEXT NOT NULL DEFAULT '[]',
  quotes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (assignee_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_inquiries_created_at ON inquiries(created_at);
CREATE INDEX IF NOT EXISTS idx_inquiries_status ON inquiries(status);
CREATE INDEX IF NOT EXISTS idx_inquiries_product ON inquiries(product);
CREATE INDEX IF NOT EXISTS idx_inquiries_assignee_id ON inquiries(assignee_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  actor_id TEXT,
  target_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at ON activity_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_activity_logs_target_id ON activity_logs(target_id);

-- ============================================================
-- ERP Phase 1: Master data (Product / Supplier / ExchangeRate / FreightRate)
-- ============================================================

CREATE TABLE IF NOT EXISTS suppliers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  contact_name TEXT,
  contact_phone TEXT,
  contact_email TEXT,
  location TEXT,
  payment_terms TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_suppliers_status ON suppliers(status);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT,
  spec_json TEXT NOT NULL DEFAULT '{}',
  packaging_json TEXT NOT NULL DEFAULT '{}',
  default_supplier_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (default_supplier_id) REFERENCES suppliers(id)
);

CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);
CREATE INDEX IF NOT EXISTS idx_products_default_supplier_id ON products(default_supplier_id);

-- Cost for a product is NOT a self-maintained BOM calc — it is read from the
-- supplier's own quoted price tiers (SOHO model: production owned upstream).
CREATE TABLE IF NOT EXISTS supplier_price_tiers (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  min_qty INTEGER NOT NULL,
  unit_cost REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  valid_from TEXT,
  valid_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
  FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE INDEX IF NOT EXISTS idx_supplier_price_tiers_product_id ON supplier_price_tiers(product_id);
CREATE INDEX IF NOT EXISTS idx_supplier_price_tiers_supplier_id ON supplier_price_tiers(supplier_id);

CREATE TABLE IF NOT EXISTS exchange_rates (
  id TEXT PRIMARY KEY,
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate REAL NOT NULL,
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exchange_rates_pair_date ON exchange_rates(base_currency, quote_currency, effective_date);

-- Rate cards for quoting/CBM planning purposes, not live shipment tracking.
CREATE TABLE IF NOT EXISTS freight_rates (
  id TEXT PRIMARY KEY,
  origin_port TEXT NOT NULL,
  destination_port TEXT NOT NULL,
  container_type TEXT NOT NULL,
  rate REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  forwarder TEXT,
  valid_from TEXT,
  valid_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_freight_rates_route ON freight_rates(origin_port, destination_port, container_type);

-- ============================================================
-- ERP Phase 2: SalesOrder aggregate + Document snapshot
-- ============================================================

-- SalesOrder is the sole business-core aggregate: created as early as the
-- first quote (status starts at 'quoted'), carried through to 'paid'/'closed'.
-- current_lines_json holds the *mutable* current line items; each Document
-- below freezes a copy of whatever the lines were at the moment it was issued.
CREATE TABLE IF NOT EXISTS sales_orders (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  customer_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'quoted',
  currency TEXT NOT NULL DEFAULT 'USD',
  current_lines_json TEXT NOT NULL DEFAULT '[]',
  shipping_json TEXT NOT NULL DEFAULT '{}',
  expected_delivery_date TEXT,
  estimated_shipment_date TEXT,
  actual_shipment_date TEXT,
  production_status TEXT NOT NULL DEFAULT 'not_started',
  fulfillment_timeline_json TEXT NOT NULL DEFAULT '{}',
  incoterm TEXT,
  deposit_status TEXT NOT NULL DEFAULT 'unpaid',
  total_amount REAL NOT NULL DEFAULT 0,
  quote_freight_amount REAL,
  quote_insurance_amount REAL,
  quote_freight_items TEXT,
  actual_product_cost REAL,
  actual_freight REAL,
  bank_fee REAL,
  other_fee REAL,
  financial_currency TEXT,
  financial_note TEXT,
  financial_locked_at TEXT,
  financial_locked_by TEXT,
  notes TEXT,
  quote_valid_days INTEGER NOT NULL DEFAULT 30,
  quote_valid_until TEXT,
  quote_exchange_rate REAL,
  quote_exchange_rate_date TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (created_by) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_sales_orders_customer_id ON sales_orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_orders_status ON sales_orders(status);
CREATE INDEX IF NOT EXISTS idx_sales_orders_created_at ON sales_orders(created_at);
CREATE INDEX IF NOT EXISTS idx_sales_orders_status_created_at ON sales_orders(status, created_at);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  payment_type TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  received_at TEXT NOT NULL,
  reference_no TEXT,
  note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES sales_orders(id),
  FOREIGN KEY (created_by) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id);

-- 报关材料清单：订单出运阶段的逐项材料核对表（pending -> ready -> submitted）。
CREATE TABLE IF NOT EXISTS order_customs_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  checked_by TEXT,
  checked_at TEXT,
  note TEXT,
  doc_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES sales_orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_customs_items_order_id ON order_customs_items(order_id);

-- A quotation can consolidate several products requested by the same buyer,
-- while one inquiry may also be re-quoted multiple times (each quote becomes an
-- independent order). The composite primary key keeps a single (order, inquiry)
-- link unique without forcing a one-quote-per-inquiry limit.
CREATE TABLE IF NOT EXISTS sales_order_inquiries (
  order_id TEXT NOT NULL,
  inquiry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (order_id, inquiry_id),
  FOREIGN KEY (order_id) REFERENCES sales_orders(id),
  FOREIGN KEY (inquiry_id) REFERENCES inquiries(id)
);

CREATE INDEX IF NOT EXISTS idx_sales_order_inquiries_order_id ON sales_order_inquiries(order_id);
CREATE INDEX IF NOT EXISTS idx_sales_order_inquiries_inquiry_id ON sales_order_inquiries(inquiry_id);

-- One shared table for all 4 document types (quote / pi / packing_list /
-- invoice). Each row is an immutable snapshot — later changes to the order,
-- product cost, or exchange rate must never alter an already-issued document.
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  type TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  doc_no TEXT,
  snapshot_json TEXT NOT NULL,
  issued_by TEXT,
  issued_at TEXT NOT NULL,
  mail_to TEXT,
  mail_status TEXT,
  mail_sent_at TEXT,
  mail_message_id TEXT,
  mail_attempted_at TEXT,
  mail_error TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  voided_at TEXT,
  voided_by TEXT,
  void_reason TEXT,
  FOREIGN KEY (order_id) REFERENCES sales_orders(id),
  FOREIGN KEY (issued_by) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_documents_order_id ON documents(order_id);
CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(type);
