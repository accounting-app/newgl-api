-- Invoices and estimates with several lines and sales tax. `lines` is null on documents entered with one amount.
-- `amount` stays the document total (lines plus tax), so balances and payments work unchanged.
alter table invoices add column lines jsonb;
alter table invoices add column tax_rate numeric(6, 3);
alter table invoices add column tax_amount numeric(12, 2) not null default 0;
alter table estimates add column lines jsonb;
alter table estimates add column tax_rate numeric(6, 3);
alter table estimates add column tax_amount numeric(12, 2) not null default 0;
