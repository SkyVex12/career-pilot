set local role app_owner;

-- Only independently verifiable history qualifies an older role for real setup.
-- A NULL baseline on an old HubRuby row predates Tracker's automatic materialization.
-- PostgreSQL retains the old default on existing tuples; new rows require explicit selection.
alter table app.applications add column requires_setup_selection boolean not null default false;
alter table app.applications alter column requires_setup_selection set default true;
alter table app.applications add column tracker_edited_at timestamptz;
alter table app.applications add column source_clock_verified boolean not null default false;
alter table app.applications add column source_creation_known boolean not null default false;

create table app.application_setup_selections (
    application_id uuid not null,
    workspace_id uuid not null,
    account_id uuid not null references app.accounts(id) on delete cascade,
    primary key (application_id, account_id),
    foreign key (application_id, workspace_id) references app.applications(id, user_id) on delete cascade
);
create index application_setup_selections_owner on app.application_setup_selections(account_id, workspace_id);
alter table app.application_setup_selections enable row level security;
alter table app.application_setup_selections force row level security;
create policy own_setup_selection on app.application_setup_selections to app_api
    using (workspace_id = nullif(current_setting('app.user_id',true),'')::uuid
        and account_id = nullif(current_setting('app.account_id',true),'')::uuid
        and app.has_workspace_access(workspace_id))
    with check (account_id = nullif(current_setting('app.account_id',true),'')::uuid
        and app.has_workspace_access(workspace_id));
grant select,insert on app.application_setup_selections to app_api;
create index sessions_application_setup on app.sessions(user_id, job_id, created_by_account_id)
    where mode='interview' and job_id is not null;
create index sessions_interview_setup on app.sessions(interview_id, created_by_account_id)
    where mode='interview' and interview_id is not null;

-- Only pre-upgrade encrypted calendar receipts need lazy recovery. A known receipt
-- is touched once; new explicit calendar saves record the selection atomically.
do $$
declare rel text;
begin
    foreach rel in array array['calendar_meeting_context','calendar_series_setup','calendar_appointment_setups'] loop
        execute format('alter table app.%I add column setup_recovery_after timestamptz not null default %L', rel, '-infinity');
        execute format('alter table app.%I alter column setup_recovery_after set default %L', rel, 'infinity');
        execute format('create index %I on app.%I (account_id,profile_id,setup_recovery_after) where setup_recovery_after < %L',rel || '_setup_recovery',rel,'infinity');
    end loop;
end $$;
