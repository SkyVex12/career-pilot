-- The existing audit-only policy on desktop_support_reports applies to this owner.
-- Return a bounded summary. Full event details stay behind the receipt lookup.
set local role app_owner;

create function app.staff_desktop_support_reports(
    wanted_account uuid, wanted_platform text, wanted_component text, search_term text,
    before_time timestamptz, before_id uuid, page_size integer
) returns table (
    report_id uuid, account_id uuid, received_at timestamptz, platform text, app_version text,
    event_count integer, component text, code text
)
language sql stable security definer set search_path = pg_catalog, app as $$
    select r.report_id, r.account_id, r.received_at, r.platform, r.app_version,
           jsonb_array_length(r.events), hit.component, hit.code
    from app.desktop_support_reports r
    left join lateral (
        -- Prefer a matching error over an unrelated event or a state snapshot.
        select entry->>'component' as component, entry->>'code' as code,
               strpos(replace(concat_ws(' ', entry->>'component', entry->>'code'), '_', ' '),
                      search_term) > 0 as matches
        from jsonb_array_elements(r.events) with ordinality as e(entry, position)
        where wanted_component is null or entry->>'component' = wanted_component
        order by matches desc, (entry->>'code' = 'state_snapshot'), e.position desc
        limit 1
    ) hit on true
    where r.received_at > now() - interval '30 days'
        and (wanted_account is null or r.account_id = wanted_account)
        and (wanted_platform is null or r.platform = wanted_platform)
        and (before_time is null or (r.received_at, r.report_id) < (before_time, before_id))
        and (wanted_component is null or hit.component is not null)
        and (search_term = '' or hit.matches or
             strpos(concat_ws(' ', r.report_id, r.account_id, r.platform, r.app_version), search_term) > 0)
    order by r.received_at desc, r.report_id desc
    limit greatest(0, least(page_size, 41));
$$;
revoke all on function app.staff_desktop_support_reports(uuid,text,text,text,timestamptz,uuid,integer) from public;
grant execute on function app.staff_desktop_support_reports(uuid,text,text,text,timestamptz,uuid,integer) to app_api;
