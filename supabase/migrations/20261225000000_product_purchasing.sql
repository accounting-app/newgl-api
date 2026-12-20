-- The Add product or service form's category and purchasing section.
alter table products_services
  add column category text,
  add column purchase_description text,
  add column purchase_cost numeric(12, 2),
  add column expense_account_id text,
  add column preferred_vendor_id text;
