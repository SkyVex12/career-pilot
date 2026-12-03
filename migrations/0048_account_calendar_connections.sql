-- A calendar connection belongs to its login. Call preparation still belongs to
-- that login in one workspace. Preserve connection IDs and encrypted row IDs.
set local role app_owner;

-- The owner backfills every account inside this transaction, then restores FORCE.
alter table app.calendar_connections no force row level security;
alter table app.calendar_meeting_context no force row level security;
alter table app.calendar_series_setup no force row level security;

alter table app.calendar_meeting_context add column profile_id uuid;
alter table app.calendar_series_setup add column profile_id uuid;
update app.calendar_meeting_context m set profile_id=c.profile_id
  from app.calendar_connections c where c.id=m.connection_id;
update app.calendar_series_setup s set profile_id=c.profile_id
  from app.calendar_connections c where c.id=s.connection_id;

alter table app.calendar_meeting_context
  alter column profile_id set not null,
  add foreign key (profile_id) references app.workspaces(id) on delete cascade,
  drop constraint calendar_meeting_context_connection_id_calendar_id_instance_key,
  add constraint calendar_instance_by_profile unique (connection_id,profile_id,calendar_id,instance_id);
alter table app.calendar_series_setup
  alter column profile_id set not null,
  add foreign key (profile_id) references app.workspaces(id) on delete cascade,
  drop constraint calendar_series_setup_connection_id_calendar_id_series_id_e_key,
  add constraint calendar_series_by_profile unique nulls not distinct
    (connection_id,profile_id,calendar_id,series_id,effective_from);

-- Keep each existing number where possible. A duplicate from another workspace
-- receives a new number after the highest existing number for this login/provider.
with ranked as (
  select id,user_id,provider,account_number,created_at,
    row_number() over (
      partition by user_id,provider,account_number order by created_at,id
    ) as position,
    max(account_number) over (partition by user_id,provider) as highest
  from app.calendar_connections
), duplicates as (
  select id,highest + row_number() over (
    partition by user_id,provider order by account_number,created_at,id
  ) as new_number
  from ranked where position > 1
)
update app.calendar_connections c set account_number=d.new_number
  from duplicates d where c.id=d.id;

alter table app.calendar_connections
  drop constraint calendar_connection_provider_account,
  add constraint calendar_connection_provider_account unique (user_id,provider,account_number),
  -- Legacy provenance only. Removing the original workspace must keep the grant.
  alter column profile_id drop not null,
  drop constraint calendar_connections_profile_id_fkey,
  add foreign key (profile_id) references app.workspaces(id) on delete set null;
drop index app.calendar_connections_profile;

-- Account-wide reconnect cleanup may remove private setups in any workspace.
-- Creating or editing a setup requires a workspace this login can currently select.
alter policy tenant_isolation on app.calendar_meeting_context
  with check (account_id=nullif(current_setting('app.account_id',true),'')::uuid
              and app.has_workspace_access(profile_id));
alter policy private_account on app.calendar_series_setup
  with check (account_id=nullif(current_setting('app.account_id',true),'')::uuid
              and app.has_workspace_access(profile_id));

alter table app.calendar_connections force row level security;
alter table app.calendar_meeting_context force row level security;
alter table app.calendar_series_setup force row level security;
