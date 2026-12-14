-- The sales tax included in a bill's amount.
alter table bills add column tax_amount numeric(14,2) not null default 0;
