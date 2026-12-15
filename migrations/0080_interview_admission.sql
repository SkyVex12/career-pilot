-- Operational pauses affect new interviews. Existing session pins keep their funding.
set local role app_owner;

create table app.interview_admission_changes (
    request_id uuid primary key,
    account_id uuid references app.accounts(id) on delete cascade,
    revision integer not null check (revision > 0),
    paused boolean not null,
    actor text not null check (length(btrim(actor)) between 1 and 255),
    reason text not null check (length(btrim(reason)) between 3 and 500),
    changed_at timestamptz not null default clock_timestamp(),
    unique nulls not distinct (account_id, revision)
);
alter table app.interview_admission_changes enable row level security;
alter table app.interview_admission_changes force row level security;
create policy admission_owner on app.interview_admission_changes to app_owner
    using (true) with check (true);
revoke all on app.interview_admission_changes from public, app_api, app_gateway, app_worker, app_system;

create function app.interviews_paused_for(payer uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    select coalesce((select paused from app.interview_admission_changes
                     where account_id is null order by revision desc limit 1),false)
        or coalesce((select paused from app.interview_admission_changes
                     where account_id=payer order by revision desc limit 1),false);
$$;
revoke all on function app.interviews_paused_for(uuid) from public;

-- The gateway only sees the decision for the current payer, never reasons or other identities.
create function app.new_interview_paused() returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    select nullif(current_setting('app.account_id',true),'') is null or
        app.interviews_paused_for(nullif(current_setting('app.account_id',true),'')::uuid);
$$;
revoke all on function app.new_interview_paused() from public;
grant execute on function app.new_interview_paused() to app_gateway;

create function app.read_interview_admission(payer uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    select jsonb_build_object('accountId',payer,'version',coalesce(r.revision,0),
        'paused',coalesce(r.paused,false),'globalPaused',app.interviews_paused_for(null),
        'reason',r.reason,'changedAt',r.changed_at)
    from (select 1) s left join lateral (
        select revision, paused, reason, changed_at from app.interview_admission_changes
        where account_id is not distinct from payer order by revision desc limit 1
    ) r on true;
$$;
revoke all on function app.read_interview_admission(uuid) from public;
grant execute on function app.read_interview_admission(uuid) to app_api;

create function app.set_interview_admission(payer uuid, expected integer, stop_new boolean,
    operator_id text, why text, operation uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
    current_state jsonb;
    saved app.interview_admission_changes%rowtype;
begin
    select app.read_interview_admission(payer) into current_state;
    if (current_state->>'version')::integer=expected
        and (current_state->>'paused')::boolean<>stop_new then
        insert into app.interview_admission_changes(request_id,account_id,revision,paused,actor,reason)
            values(operation,payer,expected+1,stop_new,operator_id,why)
            on conflict do nothing;
    end if;
    select * into saved from app.interview_admission_changes where request_id=operation;
    if not found or saved.account_id is distinct from payer or
        saved.revision is distinct from expected+1 or saved.paused is distinct from stop_new or
        saved.actor is distinct from operator_id or saved.reason is distinct from why then
        return null;
    end if;
    return jsonb_build_object('accountId',payer,'version',saved.revision,'paused',saved.paused,
        'globalPaused',app.interviews_paused_for(null),'reason',saved.reason,'changedAt',saved.changed_at);
end;
$$;
revoke all on function app.set_interview_admission(uuid,integer,boolean,text,text,uuid) from public;
grant execute on function app.set_interview_admission(uuid,integer,boolean,text,text,uuid) to app_api;
