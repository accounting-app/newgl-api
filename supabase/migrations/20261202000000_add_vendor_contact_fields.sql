-- Every field of QuickBooks' vendor panel (Name and contact, Address, Notes, Bill Pay
-- ACH info, Additional info). Until now the vendor had only name, company, email, phone,
-- one address line, tax id, default category and the 1099 flags, so the rest of the panel
-- was kept in the browser. All the new columns are optional; `name` stays the only
-- required field, as in QuickBooks.
--
-- The address stays in `address` as the one-line text the app already reads; the server
-- now builds it from the street/city/state/zip/country parts when those are set.
--
-- Bill Pay bank account: only the LAST FOUR digits are stored (ach_account_last4), never the
-- whole number -- the API takes the full number on write, keeps the last four and drops the
-- rest. The routing number is public bank data and is stored in full.
alter table vendors
  add column title             text,
  add column first_name        text,
  add column middle_name       text,
  add column last_name         text,
  add column suffix            text,
  add column cc                text,
  add column bcc               text,
  add column mobile            text,
  add column fax               text,
  add column other             text,
  add column website           text,
  add column print_name        text,
  add column street1           text,
  add column street2           text,
  add column city              text,
  add column state             text,
  add column zip               text,
  add column country           text,
  add column notes             text,
  add column terms             text check (terms in ('RECEIPT', 'NET_15', 'NET_30', 'NET_60')),
  add column account_no        text,
  add column ach_account_last4 text check (ach_account_last4 ~ '^[0-9]{4}$'),
  add column ach_routing       text check (ach_routing ~ '^[0-9]{9}$');
