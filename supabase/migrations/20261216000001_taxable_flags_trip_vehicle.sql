-- Which products are taxed, which customers are exempt, and which vehicle a mileage trip was driven in.
alter table products_services add column taxable boolean not null default false;
alter table customers add column tax_exempt boolean not null default false;
alter table mileage_entries add column vehicle text;
