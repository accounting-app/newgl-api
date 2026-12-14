-- QuickBooks documents that record an intention and never touch the books: purchase orders, sales orders,
-- delayed charges and delayed credits. Each is closed once it has been turned into a bill, invoice or credit memo.
create table documents (
  id             uuid primary key default gen_random_uuid(),
  ledger_id      uuid not null references ledgers(id) on delete cascade,
  kind           text not null check (kind in ('PURCHASE_ORDER', 'SALES_ORDER', 'DELAYED_CHARGE', 'DELAYED_CREDIT')),
  -- A vendor for purchase orders, a customer for the rest.
  contact_id     uuid not null,
  doc_number     text,
  doc_date       date not null,
  due_date       date,
  lines          jsonb not null,
  tax_rate       numeric,
  tax_amount     numeric(14, 2) not null default 0,
  amount         numeric(14, 2) not null,
  memo           text,
  status         text not null default 'OPEN' check (status in ('OPEN', 'CLOSED')),
  -- The bill, invoice or transaction it became.
  converted_id   uuid,
  created_at     timestamptz not null default now()
);
create index documents_ledger_kind_idx on documents (ledger_id, kind, doc_date desc);
alter table documents enable row level security;
