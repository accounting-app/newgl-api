-- Sending documents by email: per-company sender settings and a log of every send attempt.
create table email_settings (
  ledger_id  uuid primary key references ledgers(id) on delete cascade,
  from_name  text not null default '',
  reply_to   text not null default '',
  signature  text not null default '',
  updated_at timestamptz not null default now()
);

create table email_log (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  kind        text not null,
  related_id  text,
  recipients  text[] not null,
  subject     text not null,
  status      text not null check (status in ('SENT', 'FAILED', 'NOT_CONFIGURED')),
  provider_id text,
  error       text,
  sent_by     text,
  created_at  timestamptz not null default now()
);
create index email_log_ledger_idx on email_log (ledger_id, created_at desc);

alter table email_settings enable row level security;
alter table email_log enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
