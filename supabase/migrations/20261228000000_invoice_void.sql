-- Voiding keeps the invoice on file (QuickBooks shows it as "Voided"); its ledger entry is voided.
alter table invoices drop constraint if exists invoices_status_check;
alter table invoices add constraint invoices_status_check check (status in ('DRAFT', 'OPEN', 'PAID', 'VOID'));
