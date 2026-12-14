-- Small per-company documents the web app used to keep only in one browser: sales tax rates, saved reports,
-- notes, bank line comments and staged lines, opportunities and mileage settings.
create table company_data (
  ledger_id  uuid not null references ledgers(id) on delete cascade,
  key        text not null,
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (ledger_id, key)
);
alter table company_data enable row level security;
