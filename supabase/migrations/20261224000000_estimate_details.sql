-- The estimate form's extras (accepted by/date, deposit request, payment instructions, discount, shipping ...)
-- and QuickBooks' fourth status, Closed.
alter table estimates add column details jsonb;
alter table estimates drop constraint if exists estimates_status_check;
alter table estimates add constraint estimates_status_check check (status in ('OPEN', 'ACCEPTED', 'DECLINED', 'CLOSED'));
