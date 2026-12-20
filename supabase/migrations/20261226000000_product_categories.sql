-- Product and service categories. `name` is the full path ("Food" or "Food:Snacks"); a sub-category's parent must exist.
create table product_categories (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  name        text not null,
  created_at  timestamptz not null default now(),
  unique (ledger_id, name)
);

create index product_categories_ledger_id_idx on product_categories (ledger_id);

alter table product_categories enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
