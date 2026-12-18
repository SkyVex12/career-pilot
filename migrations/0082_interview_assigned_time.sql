set local role app_owner;

-- Persist the personal allowance decision with the session. Already running
-- interviews keep the existing decision, including after a gateway restart.
alter table app.coruby_session_billing
    add column include_assigned boolean not null default false,
    add constraint coruby_personal_carry_only
        check (not include_assigned or (paid and workspace_id is null and actor_kind = 'user'));
grant select(include_assigned), insert(include_assigned)
    on app.coruby_session_billing to app_gateway;

-- Local windows and the settled-interview ledger measure the assigned portion
-- of a mixed session. Do not also debit its paid part or a Team's time via
-- the connected-time checkpoints. Older, unpinned usage still counts in full.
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
        where not exists (
            select 1 from app.coruby_session_billing b
            where b.session_id = s.session_id and b.payer = payer.id and b.paid
        )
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
