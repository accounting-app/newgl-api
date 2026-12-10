-- Bank feeds through Plaid: a link is one connected bank login (a Plaid "item"); its accounts can be
-- mapped to a bank or card account in the books; new bank lines wait here until the app has taken them.
create table bank_links (
  id                  uuid primary key default gen_random_uuid(),
  ledger_id           uuid not null references ledgers(id) on delete cascade,
  plaid_item_id       text not null unique,
  access_token_cipher text not null,
  institution_name    text not null default '',
  sync_cursor         text,
  needs_attention     boolean not null default false,
  created_at          timestamptz not null default now()
);
create index bank_links_ledger_idx on bank_links (ledger_id);

create table bank_link_accounts (
  id                uuid primary key default gen_random_uuid(),
  link_id           uuid not null references bank_links(id) on delete cascade,
  plaid_account_id  text not null unique,
  name              text not null,
  mask              text,
  account_type      text not null default '',
  account_subtype   text not null default '',
  ledger_account_id text,
  current_balance   numeric(14, 2),
  available_balance numeric(14, 2),
  balance_at        timestamptz
);

create table bank_feed_lines (
  id                   uuid primary key default gen_random_uuid(),
  ledger_id            uuid not null references ledgers(id) on delete cascade,
  link_account_id      uuid not null references bank_link_accounts(id) on delete cascade,
  plaid_transaction_id text not null unique,
  line_date            date not null,
  name                 text not null,
  merchant             text,
  amount               numeric(14, 2) not null,
  delivered            boolean not null default false,
  removed              boolean not null default false,
  created_at           timestamptz not null default now()
);
create index bank_feed_lines_pending_idx on bank_feed_lines (ledger_id) where not delivered and not removed;

alter table bank_links enable row level security;
alter table bank_link_accounts enable row level security;
alter table bank_feed_lines enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
