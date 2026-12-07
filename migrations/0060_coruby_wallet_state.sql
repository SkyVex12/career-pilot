set local role app_owner;

-- Expose the signed-in payer's binding and unreserved complimentary seconds.
-- Settlement windows and other payers' rows remain private to the gateway.
create function app.coruby_wallet_state() returns table(paid_member text, available_seconds bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
    with payer as (select nullif(current_setting('app.account_id', true), '')::uuid as id)
    select record.paid_member,
           greatest(0, allowance.assigned - greatest(allowance.used,
               coalesce(record.opening_seconds + record.spent_legacy_seconds, 0))
               - (select coalesce(sum(case when w.sealed then w.observed else w.seconds end), 0)
                  from app.coruby_ruby_windows w where w.payer = payer.id and w.member is null))
    from payer cross join app.coruby_legacy_allowance() allowance
    left join app.coruby_ruby_payers record on record.payer = payer.id
    where payer.id is not null
$$;
revoke all on function app.coruby_wallet_state() from public;
grant execute on function app.coruby_wallet_state() to app_api;
