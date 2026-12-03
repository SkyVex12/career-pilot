-- Call setup revisions are independent of the time a note or linked call was edited.
set local role app_owner;

create sequence app.calendar_setup_revision_seq as bigint;
grant usage on sequence app.calendar_setup_revision_seq to app_api, app_system;

alter table app.calendar_meeting_context
  add column setup_revision bigint not null default 0 check (setup_revision >= 0);

create table app.calendar_series_setup (
  id uuid primary key,
  account_id uuid not null references app.accounts(id) on delete cascade,
  connection_id uuid not null,
  calendar_id text not null,
  series_id text not null,
  -- NULL covers the whole series. Later boundaries use the original scheduled slot.
  effective_from timestamptz,
  setup_revision bigint not null default nextval('app.calendar_setup_revision_seq'),
  context_enc bytea not null,
  key_version int not null,
  unique nulls not distinct (connection_id, calendar_id, series_id, effective_from),
  foreign key (connection_id, account_id)
    references app.calendar_connections(id, user_id) on delete cascade
);

alter table app.calendar_series_setup enable row level security;
alter table app.calendar_series_setup force row level security;
create policy private_account on app.calendar_series_setup
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
grant select, insert, update, delete on app.calendar_series_setup to app_api, app_system;
