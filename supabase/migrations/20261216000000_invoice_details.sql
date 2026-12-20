-- The extra fields QuickBooks' invoice form keeps: terms, payment instructions, the memo that only shows on the statement, ship-to, delivery and template.
alter table invoices add column details jsonb;
