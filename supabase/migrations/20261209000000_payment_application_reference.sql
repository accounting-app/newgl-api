-- "Copy Payment Ref# to Invoices / Bills": the payment's reference number kept on the application, so the
-- invoice or bill can show which payment reference settled it.
alter table payment_applications add column payment_reference text;
