-- Bill and payment approval, per company, enforced by the API.
create table bill_approval_settings (
  ledger_id        uuid primary key references ledgers(id) on delete cascade,
  bill_approval    boolean not null default false,
  payment_approval boolean not null default false
);
alter table bill_approval_settings enable row level security;

alter table bills add column bill_approved_by uuid;
alter table bills add column bill_approved_at timestamptz;
alter table bills add column payment_approved_by uuid;
alter table bills add column payment_approved_at timestamptz;
