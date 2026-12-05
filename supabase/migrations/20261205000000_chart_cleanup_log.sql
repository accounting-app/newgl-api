-- Chart of accounts "Cleanup history": one row for each change made in edit mode or a cleanup session
-- (rename, detail type, add, delete, move). Scoped to a company (ledger) like every other ledger table.
create table chart_cleanup_log (
  id           uuid primary key default gen_random_uuid(),
  ledger_id    uuid not null references ledgers(id) on delete cascade,
  job          text not null check (job in ('Edit mode', 'Cleanup session')),
  approved_by  text not null,
  description  text not null,
  created_at   timestamptz not null default now()
);

create index chart_cleanup_log_ledger_idx on chart_cleanup_log (ledger_id, created_at desc);

alter table chart_cleanup_log enable row level security;
-- No policies: deny-by-default backstop, same rationale as every other ledger-scoped table.
