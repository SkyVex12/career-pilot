-- A desktop enrollment belongs to the signing account, even when it shares a profile.
set local role app_owner;

create table app.work_connectors (
    id uuid primary key,
    account_id uuid not null references app.accounts(id) on delete cascade,
    description_enc bytea not null,
    key_version integer not null,
    agent text not null check (agent in ('codex', 'claude')),
    device_token_hash bytea not null,
    last_seen_at timestamptz,
    created_at timestamptz not null default now(),
    unique (id, account_id)
);
create index work_connectors_account on app.work_connectors(account_id, created_at);

create table app.work_connector_questions (
    connector_id uuid not null,
    account_id uuid not null,
    id uuid not null,
    question_enc bytea not null,
    question_key_version integer not null,
    status text not null default 'queued'
        check (status in ('queued', 'running', 'completed', 'failed')),
    result_enc bytea,
    result_key_version integer,
    lease_token uuid,
    lease_until timestamptz,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default (now() + interval '5 minutes'),
    primary key (connector_id, id),
    foreign key (connector_id, account_id) references app.work_connectors(id, account_id)
        on delete cascade
);
create index work_connector_queue on app.work_connector_questions(connector_id, created_at)
    where status in ('queued', 'running');

do $$ declare t text; begin
    foreach t in array array['work_connectors', 'work_connector_questions'] loop
        execute format('alter table app.%I enable row level security', t);
        execute format('alter table app.%I force row level security', t);
        execute format('create policy private_account on app.%I to app_api using '
            || '(account_id = nullif(current_setting(''app.account_id'', true), '''')::uuid) '
            || 'with check (account_id = nullif(current_setting(''app.account_id'', true), '''')::uuid)', t);
    end loop;
end $$;
grant select, insert, update, delete on app.work_connectors, app.work_connector_questions to app_api;
