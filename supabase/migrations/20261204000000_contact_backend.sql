-- Contacts (customers and vendors) -- the pieces that lived only in the browser or were disabled:
--   * opening balance: the amount, its "as of" date and the ledger entry that posts it
--   * custom fields: company-wide definitions per contact kind, values stored on the contact
--   * notes and tasks per contact
-- All new columns are optional; nothing existing changes.

alter table customers
  add column opening_balance                numeric(14,2),
  add column opening_balance_date           date,
  add column opening_balance_transaction_id text,
  add column custom_values                  jsonb not null default '{}'::jsonb;

alter table vendors
  add column opening_balance                numeric(14,2),
  add column opening_balance_date           date,
  add column opening_balance_transaction_id text,
  add column custom_values                  jsonb not null default '{}'::jsonb;

-- QuickBooks allows a few custom fields per contact kind; the definitions are shared by every contact of that kind.
create table custom_fields (
  id         uuid primary key default gen_random_uuid(),
  ledger_id  uuid not null references ledgers(id) on delete cascade,
  kind       text not null check (kind in ('CUSTOMER', 'VENDOR')),
  name       text not null,
  created_at timestamptz not null default now()
);
create unique index custom_fields_unique_name_idx on custom_fields (ledger_id, kind, lower(name));
alter table custom_fields enable row level security;

create table contact_notes (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  customer_id uuid references customers(id) on delete cascade,
  vendor_id   uuid references vendors(id) on delete cascade,
  title       text,
  body        text not null default '',
  author      text,
  starred     boolean not null default false,
  comments    jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check ((customer_id is not null) <> (vendor_id is not null))
);
create index contact_notes_customer_id_idx on contact_notes (customer_id);
create index contact_notes_vendor_id_idx on contact_notes (vendor_id);
alter table contact_notes enable row level security;

create table contact_tasks (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  customer_id uuid references customers(id) on delete cascade,
  vendor_id   uuid references vendors(id) on delete cascade,
  title       text not null,
  priority    text not null default 'Medium' check (priority in ('Low', 'Medium', 'High')),
  assigned_to text not null default '',
  due_date    date,
  created_at  timestamptz not null default now(),
  check ((customer_id is not null) <> (vendor_id is not null))
);
create index contact_tasks_customer_id_idx on contact_tasks (customer_id);
create index contact_tasks_vendor_id_idx on contact_tasks (vendor_id);
alter table contact_tasks enable row level security;
