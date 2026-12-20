-- Classes and locations as real lists. `name` is the full path ("Sales" or "Sales:East"); a sub-item's parent must exist.
-- Transactions still carry the class/location as text, so these lists feed the pickers and the list screens.
create table tracking_lists (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  kind        text not null check (kind in ('class', 'location')),
  name        text not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (ledger_id, kind, name)
);

create index tracking_lists_ledger_id_idx on tracking_lists (ledger_id, kind);

alter table tracking_lists enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
