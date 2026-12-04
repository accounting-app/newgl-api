-- Every field of QuickBooks' customer panel (Name and contact, Communication permissions,
-- Addresses, Notes and attachments, Payments, Additional info). Until now a customer had only
-- name, company, email, phone and one address line. All new columns are optional; `name` stays
-- the only required field, as in QuickBooks.
--
-- The billing and shipping addresses each stay in one line (`address`, `shipping_address`) that
-- the app already reads; the API builds those lines from the street/city/state/zip/country parts.
--
-- Attachments reuse `receipts` (zone 'forms'), as the vendor panel does, with a customer_id.
alter table customers
  add column title                   text,
  add column first_name              text,
  add column middle_name             text,
  add column last_name               text,
  add column suffix                  text,
  add column cc                      text,
  add column bcc                     text,
  add column mobile                  text,
  add column fax                     text,
  add column other                   text,
  add column website                 text,
  add column print_name              text,
  add column is_sub_customer         boolean not null default false,
  add column parent_customer_id      uuid references customers(id) on delete set null,
  add column bill_with_parent        boolean not null default false,
  add column email_marketing_consent boolean not null default false,
  add column street1                 text,
  add column street2                 text,
  add column city                    text,
  add column state                   text,
  add column zip                     text,
  add column country                 text,
  add column shipping_same_as_billing boolean not null default true,
  add column shipping_street1        text,
  add column shipping_street2        text,
  add column shipping_city           text,
  add column shipping_state          text,
  add column shipping_zip            text,
  add column shipping_country        text,
  add column shipping_address        text,
  add column notes                   text,
  add column payment_method          text,
  add column terms                   text check (terms in ('RECEIPT', 'NET_15', 'NET_30', 'NET_60')),
  add column delivery_option         text check (delivery_option in ('PRINT_LATER', 'SEND_LATER', 'NONE')),
  add column language                text,
  add column tax_exemption_details   text;

create index customers_parent_customer_id_idx on customers (parent_customer_id);

alter table receipts add column customer_id uuid references customers(id) on delete cascade;
create index receipts_customer_id_idx on receipts (customer_id);
