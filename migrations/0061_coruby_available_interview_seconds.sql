set local role app_owner;

-- UTC interval covered by a local reservation, on the connected usage meter's clock.
-- Older reservations have no known interval and retain their full hold until settlement.
alter table app.coruby_ruby_windows add column service_period tstzrange;
grant update(service_period) on app.coruby_ruby_windows to app_gateway;

create or replace function app.coruby_wallet_state()
returns table(paid_member text, available_seconds bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    with payer as (select nullif(current_setting('app.account_id', true), '')::uuid as id),
    holds as (
        select w.session_id, w.service_period,
               case when w.sealed then w.observed else w.seconds end as held_seconds
        from app.coruby_ruby_windows w join payer on w.payer = payer.id
        where w.member is null
    ), session_holds as (
        select session_id, sum(held_seconds) as held_seconds,
               range_agg(service_period * tstzrange(lower(service_period),
                   lower(service_period) + held_seconds * interval '1 second', '[)')) as periods
        from holds group by session_id
    ), other_usage as (
        -- Meter checkpoints can arrive after the reservation or from another session.
        -- Remove only confirmed overlap with a hold for this payer and session.
        select coalesce(ceil(sum(extract(epoch from upper(r) - lower(r)))), 0)::bigint as seconds
        from app.live_usage_sessions s join payer on s.payer_account_id = payer.id
        left join session_holds h using (session_id)
        cross join lateral unnest(s.covered - coalesce(h.periods, '{}'::tstzmultirange)) as r
    )
    select record.paid_member,
           greatest(0, coalesce(a.assigned_minutes::bigint * 60, 0)
               - greatest(other_usage.seconds, coalesce(record.opening_seconds + record.spent_legacy_seconds, 0))
               - coalesce((select sum(held_seconds)::bigint from session_holds), 0))
    from payer cross join other_usage
    left join app.account_minute_allocations a on a.account_id = payer.id
    left join app.coruby_ruby_payers record on record.payer = payer.id
    where payer.id is not null
$$;
grant execute on function app.coruby_wallet_state() to app_gateway;
