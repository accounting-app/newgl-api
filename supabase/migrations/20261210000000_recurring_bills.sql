-- Bills can repeat: an occurrence posts the bill's payable entry and adds the bill itself.
alter table recurring_templates drop constraint if exists recurring_templates_kind_check;
alter table recurring_templates add constraint recurring_templates_kind_check
  check (kind in ('EXPENSE', 'CHECK', 'DEPOSIT', 'SALES_RECEIPT', 'JOURNAL_ENTRY', 'BILL'));
