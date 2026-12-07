set local role app_owner;

-- Callback and ledger intervals share the connected meter's UTC timeline.
-- Existing journal rows have no known overlap until they settle.
alter table app.coruby_ruby_windows add column service_period tstzrange;
grant select(service_period), update(service_period) on app.coruby_ruby_windows to app_gateway;

-- Keep one compact record per session. Its checkpoints may arrive after settlement
-- or interleaved with another session using the same payer's minutes.
create table app.coruby_settled_interviews (
    payer uuid not null references app.coruby_ruby_payers(payer) on delete cascade,
    session_id uuid not null,
    periods tstzmultirange not null,
    charged_seconds bigint not null check (charged_seconds >= 0),
    primary key (payer, session_id)
);
alter table app.coruby_settled_interviews enable row level security;
alter table app.coruby_settled_interviews force row level security;
create policy migration_owner on app.coruby_settled_interviews to app_owner using(true) with check(true);

create function app.coruby_remember_settled_interview() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
    insert into app.coruby_settled_interviews as settled(payer, session_id, periods, charged_seconds)
    select p.payer, old.session_id, tstzmultirange(old.service_period *
        tstzrange(lower(old.service_period), lower(old.service_period) + old.observed * interval '1 second', '[)')),
        old.observed
    from app.coruby_ruby_payers p where p.payer = old.payer
    on conflict (payer, session_id) do update set
        periods = settled.periods + excluded.periods,
        charged_seconds = settled.charged_seconds + excluded.charged_seconds;
    return old;
end $$;
revoke all on function app.coruby_remember_settled_interview() from public;
create trigger coruby_remember_settled after delete on app.coruby_ruby_windows
    for each row when (old.member is null and old.observed > 0 and old.service_period is not null)
    execute function app.coruby_remember_settled_interview();

create or replace function app.coruby_wallet_state()
returns table(paid_member text, available_seconds bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    with payer as (select nullif(current_setting('app.account_id', true), '')::uuid as id),
    holds as (
        select w.session_id, w.service_period,
               case when w.sealed then w.observed else w.seconds end as held_seconds
        from app.coruby_ruby_windows w join payer on w.payer = payer.id
        where w.member is null
    ), accounted as (
        select session_id, held_seconds, 0::bigint as charged_seconds,
               case when service_period is not null then tstzmultirange(service_period *
                   tstzrange(lower(service_period), lower(service_period) + held_seconds * interval '1 second', '[)'))
               end as periods
        from holds
        union all
        select s.session_id, 0, s.charged_seconds, s.periods
        from app.coruby_settled_interviews s join payer on s.payer = payer.id
    ), per_session as (
        select session_id, sum(held_seconds) as held, sum(charged_seconds) as charged,
               range_agg(periods) as periods
        from accounted group by session_id
    ), totals as (
        select coalesce(sum(held)::bigint, 0) as held, coalesce(sum(charged)::bigint, 0) as charged
        from per_session
    ), other_usage as (
        -- Subtract only measured time that overlaps a known hold or settlement in
        -- this session. A checkpoint for a different session still counts in full.
        select coalesce(ceil(sum(extract(epoch from upper(r) - lower(r)))), 0)::bigint as seconds
        from app.live_usage_sessions s join payer on s.payer_account_id = payer.id
        left join per_session p using (session_id)
        cross join lateral unnest(s.covered - coalesce(p.periods, '{}'::tstzmultirange)) as r
    )
    select record.paid_member,
           greatest(0, coalesce(a.assigned_minutes::bigint * 60, 0) - totals.held - totals.charged
               - greatest(other_usage.seconds,
                   coalesce(record.opening_seconds + record.spent_legacy_seconds, 0) - totals.charged))
    from payer cross join totals cross join other_usage
    left join app.account_minute_allocations a on a.account_id = payer.id
    left join app.coruby_ruby_payers record on record.payer = payer.id
    where payer.id is not null
$$;
grant execute on function app.coruby_wallet_state() to app_gateway;
