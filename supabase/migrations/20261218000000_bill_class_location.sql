-- The class and location a bill is tagged with; they are also written on its ledger entry.
alter table bills add column class_name text;
alter table bills add column location text;
