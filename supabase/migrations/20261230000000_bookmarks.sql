-- Bookmarks and left-navigation preferences, per user per company. `path` is an address inside the app
-- (path plus query string, so a report or a filtered screen can be saved), never an outside URL.
create table bookmarks (
  id          uuid primary key default gen_random_uuid(),
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  user_id     uuid not null,
  label       text not null check (char_length(label) between 1 and 80),
  path        text not null check (path like '/%' and path not like '//%' and char_length(path) <= 2000),
  position    integer not null default 0,
  created_at  timestamptz not null default now(),
  unique (ledger_id, user_id, path)
);

create index bookmarks_owner_idx on bookmarks (ledger_id, user_id, position);

create table nav_preferences (
  ledger_id   uuid not null references ledgers(id) on delete cascade,
  user_id     uuid not null,
  show_labels boolean not null default true,
  apps        jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now(),
  primary key (ledger_id, user_id)
);

alter table bookmarks enable row level security;
alter table nav_preferences enable row level security;
-- No policies: deny-by-default backstop, same as every other ledger-scoped table.
