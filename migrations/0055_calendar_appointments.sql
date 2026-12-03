-- A CoRuby appointment follows its login across workspaces. Its call setup is
-- private to the login in the workspace where it was configured.
set local role app_owner;

create table app.calendar_appointments (
  account_id uuid not null references app.accounts(id) on delete cascade,
  id uuid not null,
  title_enc bytea not null,
  key_version int not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  all_day boolean not null default false,
  revision bigint not null default nextval('app.calendar_setup_revision_seq'),
  primary key (account_id, id)
);
create index calendar_appointments_start on app.calendar_appointments(account_id, starts_at);

create table app.calendar_appointment_setups (
  account_id uuid not null,
  appointment_id uuid not null,
  profile_id uuid not null references app.workspaces(id) on delete cascade,
  context_enc bytea not null,
  key_version int not null,
  revision bigint not null default nextval('app.calendar_setup_revision_seq'),
  primary key (account_id, appointment_id, profile_id),
  foreign key (account_id, appointment_id) references app.calendar_appointments(account_id, id)
    on delete cascade
);

alter table app.calendar_appointments enable row level security;
alter table app.calendar_appointments force row level security;
create policy private_account on app.calendar_appointments
  using (account_id=nullif(current_setting('app.account_id',true),'')::uuid);
alter table app.calendar_appointment_setups enable row level security;
alter table app.calendar_appointment_setups force row level security;
create policy private_account on app.calendar_appointment_setups
  using (account_id=nullif(current_setting('app.account_id',true),'')::uuid
         and app.has_workspace_access(profile_id));
grant select, insert, update, delete on app.calendar_appointments, app.calendar_appointment_setups to app_api, app_system;
