-- Email-in receipts: each company gets a private address (receipts+<token>@<inbox domain>). Mail sent to it
-- is turned into Receipts, so the token is the only thing that decides which company a message belongs to.
create table receipt_inboxes (
  ledger_id  uuid primary key references ledgers(id) on delete cascade,
  token      text not null unique,
  enabled    boolean not null default true,
  created_at timestamptz not null default now()
);
alter table receipt_inboxes enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
