set local role app_owner;

-- Only the interview gateway runs this outbox. Payer IDs come from its verified host session.
create table app.coruby_ruby_payers (
    payer uuid primary key references app.accounts(id) on delete cascade,
    paid_member text,
    opening_seconds bigint not null,
    spent_legacy_seconds bigint not null default 0
);
create table app.coruby_ruby_windows (
    operation uuid primary key,
    payer uuid not null,
    session_id uuid not null,
    generation bigint,
    sealed boolean not null default false,
    member text,
    seconds integer not null check(seconds between 1 and 60),
    observed integer not null default 0 check(observed between 0 and seconds),
    retry_at timestamptz not null default now() + interval '2 minutes'
);
create index coruby_ruby_windows_session on app.coruby_ruby_windows(session_id);
create index coruby_ruby_windows_due on app.coruby_ruby_windows(retry_at);
create index coruby_ruby_windows_payer on app.coruby_ruby_windows(payer);
alter table app.coruby_ruby_payers enable row level security;
alter table app.coruby_ruby_windows enable row level security;
alter table app.coruby_ruby_payers force row level security;
alter table app.coruby_ruby_windows force row level security;
create policy payer_account on app.coruby_ruby_payers to app_gateway
    using(payer = nullif(current_setting('app.account_id',true),'')::uuid)
    with check(payer = nullif(current_setting('app.account_id',true),'')::uuid);
create policy payer_account on app.coruby_ruby_windows to app_gateway
    using(payer = nullif(current_setting('app.account_id',true),'')::uuid)
    with check(payer = nullif(current_setting('app.account_id',true),'')::uuid);
create policy migration_owner on app.coruby_ruby_payers to app_owner using(true) with check(true);
create policy migration_owner on app.coruby_ruby_windows to app_owner using(true) with check(true);
grant select(payer,paid_member,opening_seconds,spent_legacy_seconds), insert(payer,opening_seconds),
    update(paid_member,spent_legacy_seconds) on app.coruby_ruby_payers to app_gateway;
grant select(operation,payer,member,seconds,observed,sealed,retry_at),
    insert(operation,payer,session_id,generation,member,seconds), update(observed,retry_at)
    on app.coruby_ruby_windows to app_gateway;

-- Claim one due receipt, returning only what settlement needs. A particular requested
-- operation also requires that payer's authenticated context.
create function app.coruby_claim_window(id uuid)
returns table(operation uuid, payer uuid, member text, observed integer)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
    update app.coruby_ruby_windows as w set retry_at=now()+interval '10 seconds'
    where w.operation=(
        select q.operation from app.coruby_ruby_windows q
        where q.retry_at<=now() and (
            (id is null and nullif(current_setting('app.account_id',true),'') is null)
            or (q.operation=id and q.payer=nullif(current_setting('app.account_id',true),'')::uuid)
        )
        order by q.retry_at,q.operation for update skip locked limit 1
    ) returning w.operation,w.payer,w.member,w.observed
$$;
revoke all on function app.coruby_claim_window(uuid) from public;
grant execute on function app.coruby_claim_window(uuid) to app_gateway;

-- Delete only the identified observation under its own payer. Retain terminal audit receipts.
create function app.coruby_remove_window(id uuid, expected_seconds integer) returns integer
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
    delete from app.coruby_ruby_windows
    where operation=id and observed=expected_seconds and retry_at<'infinity'::timestamptz
      and payer=nullif(current_setting('app.account_id',true),'')::uuid
    returning observed
$$;
revoke all on function app.coruby_remove_window(uuid,integer) from public;
grant execute on function app.coruby_remove_window(uuid,integer) to app_gateway;

-- The same durable writer claim used for transcript checkpoints fences financial checkpoints.
-- A replacement takes over at the old writer's last confirmed sample.
create function app.coruby_check_writer() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
    if new.generation is not null then
        perform 1 from app.sessions where id=new.session_id and payer_account_id=new.payer
            and writer_generation=new.generation and admission_state='active' for share;
        if not found then
            raise exception 'stale interview writer' using errcode='40001';
        end if;
    end if;
    return new;
end $$;
revoke all on function app.coruby_check_writer() from public;
create trigger coruby_check_writer before insert on app.coruby_ruby_windows
    for each row execute function app.coruby_check_writer();
create function app.coruby_seal_writer() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
    update app.coruby_ruby_windows set sealed=true,retry_at=now()
        where session_id=new.id and generation<new.writer_generation and not sealed;
    return new;
end $$;
revoke all on function app.coruby_seal_writer() from public;
create trigger coruby_seal_writer after update of writer_generation on app.sessions
    for each row when(old.writer_generation>0 and old.writer_generation<>new.writer_generation)
    execute function app.coruby_seal_writer();

-- Aggregate already metered time and return the assigned minutes only for the current payer.
create function app.coruby_legacy_allowance() returns table(assigned bigint, used bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    with payer as (select nullif(current_setting('app.account_id',true),'')::uuid as id)
    select coalesce((select assigned_minutes::bigint*60 from app.account_minute_allocations,payer
                     where account_id=payer.id),0),
           coalesce((select ceil(sum(extract(epoch from upper(r)-lower(r))))::bigint
                     from app.live_usage_sessions s, unnest(s.covered) as r,payer
                     where s.payer_account_id=payer.id),0)
$$;
revoke all on function app.coruby_legacy_allowance() from public;
grant execute on function app.coruby_legacy_allowance() to app_gateway;
