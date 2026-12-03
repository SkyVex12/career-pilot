set local role app_owner;

create table app.overlay_notes (
  account_id uuid not null references app.accounts(id) on delete cascade,
  id uuid not null,
  content_enc bytea not null,
  key_version integer not null,
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (account_id, id)
);

alter table app.overlay_notes enable row level security;
alter table app.overlay_notes force row level security;
create policy account_scope on app.overlay_notes to app_api
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on app.overlay_notes to app_api;
