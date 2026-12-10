-- Online card payments through Stripe Connect: each company connects its own Stripe account,
-- invoices get a Checkout payment link, and Stripe tells us when a link was paid.
create table payment_accounts (
  ledger_id         uuid primary key references ledgers(id) on delete cascade,
  stripe_account_id text not null unique,
  charges_enabled   boolean not null default false,
  payouts_enabled   boolean not null default false,
  details_submitted boolean not null default false,
  updated_at        timestamptz not null default now()
);

create table payment_links (
  id                uuid primary key default gen_random_uuid(),
  ledger_id         uuid not null references ledgers(id) on delete cascade,
  invoice_id        uuid not null references invoices(id) on delete cascade,
  stripe_session_id text not null unique,
  url               text not null,
  amount            numeric(14, 2) not null check (amount > 0),
  status            text not null default 'OPEN' check (status in ('OPEN', 'PAID', 'EXPIRED')),
  created_at        timestamptz not null default now(),
  paid_at           timestamptz
);
create index payment_links_invoice_idx on payment_links (invoice_id);

-- Stripe retries webhooks; an event id is handled once.
create table stripe_events (
  id           text primary key,
  type         text not null,
  processed_at timestamptz not null default now()
);

alter table payment_accounts enable row level security;
alter table payment_links enable row level security;
alter table stripe_events enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
