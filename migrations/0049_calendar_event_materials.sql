-- Imported meeting context belongs to one sign-in, workspace and calendar occurrence.
set local role app_owner;

create table app.calendar_event_materials (
  id uuid primary key,
  account_id uuid not null references app.accounts(id) on delete cascade,
  profile_id uuid not null references app.workspaces(id) on delete cascade,
  connection_id uuid not null,
  calendar_id text not null,
  instance_id text not null,
  -- Clearing an import leaves only the preference to skip automatic import.
  content_enc bytea,
  key_version int,
  revision bigint not null default 1,
  check ((content_enc is null) = (key_version is null)),
  unique (connection_id, profile_id, calendar_id, instance_id),
  foreign key (connection_id, account_id)
    references app.calendar_connections(id, user_id) on delete cascade
);

alter table app.calendar_event_materials enable row level security;
alter table app.calendar_event_materials force row level security;
create policy private_account on app.calendar_event_materials
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid
              and app.has_workspace_access(profile_id));
grant select, insert, update, delete on app.calendar_event_materials to app_api, app_system;
