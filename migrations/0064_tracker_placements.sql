set local role app_owner;

-- A linked member and an admin can share a workspace but use different HubRuby boards.
create table app.tracker_placements (
    application_id uuid not null,
    workspace_id uuid not null,
    account_id uuid not null references app.accounts(id) on delete cascade,
    board_id text not null check (board_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
    list_id text not null check (list_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
    primary key (application_id, account_id),
    foreign key (application_id, workspace_id) references app.applications(id, user_id)
        on delete cascade
);
create index tracker_placements_account on app.tracker_placements(account_id);
alter table app.tracker_placements enable row level security;
alter table app.tracker_placements force row level security;
create policy own_placement on app.tracker_placements to app_api
    using (workspace_id = nullif(current_setting('app.user_id',true),'')::uuid
        and account_id = nullif(current_setting('app.account_id',true),'')::uuid
        and app.has_workspace_access(workspace_id))
    with check (workspace_id = nullif(current_setting('app.user_id',true),'')::uuid
        and account_id = nullif(current_setting('app.account_id',true),'')::uuid
        and app.has_workspace_write(workspace_id));
create policy writable_placement on app.tracker_placements as restrictive for delete to app_api
    using (app.has_workspace_write(workspace_id));
grant select, insert, update, delete on app.tracker_placements to app_api;

-- A user may explicitly choose a mapped stage that currently equals its source value.
alter table app.applications add column career_os_stage_override boolean not null default false;
