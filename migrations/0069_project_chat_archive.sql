-- Only explicit cloud saves reach these account-private, profile-bound records.
set local role app_owner;

-- NULL denotes a meeting whose account has not yet made a post-call retention decision.
alter table app.sessions
    add column project_evidence_allowed boolean,
    add column project_evidence_processed bigint not null default -1;

alter table app.questions add column user_typed boolean not null default false;

create table app.project_chat_groups (
    workspace_id uuid not null references app.workspaces(id) on delete cascade,
    account_id uuid not null references app.accounts(id) on delete cascade,
    session_id uuid not null,
    standalone boolean,
    meeting_id uuid,
    check ((standalone is false and meeting_id is not null and session_id=meeting_id)
        or (standalone is not false and meeting_id is null)),
    foreign key (meeting_id, workspace_id) references app.sessions(id,user_id) on delete cascade,
    deleted_through_ms bigint not null default 0,
    evidence_revision bigint not null default 0,
    primary key (workspace_id, account_id, session_id)
);
create table app.project_chat_turns (
    workspace_id uuid not null,
    account_id uuid not null,
    session_id uuid not null,
    connector_id uuid not null,
    turn_id uuid not null,
    started_at_ms bigint not null,
    status text not null check (status in ('queued','running','completed','failed','expired')),
    snapshot_enc bytea not null,
    key_version integer not null,
    updated_at timestamptz not null default clock_timestamp(),
    primary key (workspace_id, account_id, session_id, connector_id, turn_id),
    foreign key (workspace_id, account_id, session_id)
        references app.project_chat_groups(workspace_id, account_id, session_id) on delete cascade
);
create index project_chat_order on app.project_chat_turns
    (workspace_id, account_id, session_id, started_at_ms, connector_id, turn_id);

do $$ declare t text; begin
    foreach t in array array['project_chat_groups','project_chat_turns'] loop
        execute format('alter table app.%I enable row level security',t);
        execute format('alter table app.%I force row level security',t);
        execute format('create policy private_account on app.%I to app_api,app_worker '
            || 'using (account_id = nullif(current_setting(''app.account_id'',true),'''')::uuid '
            || 'and workspace_id = nullif(current_setting(''app.user_id'',true),'''')::uuid '
            || 'and app.has_workspace_access(workspace_id)) '
            || 'with check (account_id = nullif(current_setting(''app.account_id'',true),'''')::uuid '
            || 'and workspace_id = nullif(current_setting(''app.user_id'',true),'''')::uuid '
            || 'and app.has_workspace_access(workspace_id))',t);
    end loop;
end $$;
grant select,insert,update,delete on app.project_chat_groups,app.project_chat_turns to app_api;
grant select on app.project_chat_groups,app.project_chat_turns to app_worker;

-- Other workspace members cannot open the originating account's pending evidence.
create policy private_project_review on app.memory_proposals as restrictive to app_api,app_worker
    using (source->>'type' is distinct from 'project_chat'
           or source->>'account' = current_setting('app.account_id',true))
    with check (source->>'type' is distinct from 'project_chat'
           or source->>'account' = current_setting('app.account_id',true));
