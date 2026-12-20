-- Products & services: inventory items (stock tracked from an opening quantity, reduced by invoice lines),
-- sub-items (parent_id), class and location, and an audit log of every change.
alter table products_services drop constraint if exists products_services_type_check;
alter table products_services add constraint products_services_type_check check (type in ('SERVICE', 'PRODUCT', 'INVENTORY'));

alter table products_services
  add column opening_quantity          numeric(14, 4),
  add column reorder_point             numeric(14, 4),
  add column inventory_asset_account_id text,
  add column stock_as_of               date,
  add column parent_id                 uuid references products_services(id) on delete set null,
  add column class_name                text,
  add column location_name             text;

create index products_services_parent_id_idx on products_services (parent_id);

-- Kept after an item is deleted (no foreign key), so "View audit log" can still show what happened.
create table product_audit_log (
  id            uuid primary key default gen_random_uuid(),
  ledger_id     uuid not null references ledgers(id) on delete cascade,
  product_id    uuid not null,
  product_name  text not null,
  action        text not null check (action in ('CREATED', 'UPDATED', 'DELETED', 'STOCK_ADJUSTED')),
  changes       jsonb not null default '[]'::jsonb,
  user_email    text,
  created_at    timestamptz not null default now()
);
create index product_audit_log_product_idx on product_audit_log (ledger_id, product_id, created_at desc);
alter table product_audit_log enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
