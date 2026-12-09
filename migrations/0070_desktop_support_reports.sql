-- Device diagnostics are kept only after an authenticated account chooses to send a report.
set local role app_owner;

create table app.desktop_support_reports (
    report_id uuid primary key default gen_random_uuid(),
    account_id uuid not null references app.accounts(id) on delete cascade,
    submission_id uuid not null,
    schema_version smallint not null check (schema_version = 1),
    platform text not null check (platform in ('macos', 'windows', 'linux')),
    app_version text not null check (length(app_version) between 5 and 36),
    os_version text check (length(os_version) between 1 and 24),
    arch text check (arch in ('aarch64','x86_64','x86','arm','other')),
    signing text check (platform='macos' and signing in ('ad_hoc','signed','unknown') or signing is null),
    received_at timestamptz not null default clock_timestamp(),
    events jsonb not null check (
        jsonb_typeof(events) = 'array' and jsonb_array_length(events) between 0 and 32
    ),
    unique (account_id, submission_id)
);
create index support_reports_account_received on app.desktop_support_reports(account_id, received_at);
create index support_reports_received on app.desktop_support_reports(received_at);

alter table app.desktop_support_reports enable row level security;
alter table app.desktop_support_reports force row level security;
create policy account_scope on app.desktop_support_reports to app_api using (
    account_id = nullif(current_setting('app.account_id', true), '')::uuid
) with check (
    account_id = nullif(current_setting('app.account_id', true), '')::uuid
);
revoke all on app.desktop_support_reports from public, app_api, app_gateway, app_worker, app_system;
grant select, insert(account_id, submission_id, schema_version, platform, app_version,
                     os_version, arch, signing, events)
    on app.desktop_support_reports to app_api;
grant select(report_id, received_at), delete on app.desktop_support_reports to app_system;

-- The existing staff audit router opens a non-customer transaction and sets this flag.
-- The API gets only the ability to look up one report by its unguessable receipt.
create policy support_report_audit on app.desktop_support_reports for select to app_owner using (
    current_setting('app.staff_session_audit', true) = 'on'
    and current_setting('app.user_id', true) = '00000000-0000-0000-0000-000000000000'
    and current_setting('app.account_id', true) = '00000000-0000-0000-0000-000000000000'
);
create function app.staff_desktop_support_report(wanted uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, app as $$
    select jsonb_build_object('report_id', report_id, 'account_id', account_id,
        'received_at', received_at, 'schema_version', schema_version, 'platform', platform,
        'app_version', app_version, 'os_version', os_version, 'arch', arch, 'signing', signing,
        'events', events)
    from app.desktop_support_reports
    where report_id=wanted and received_at > now() - interval '30 days';
$$;
revoke all on function app.staff_desktop_support_report(uuid) from public;
grant execute on function app.staff_desktop_support_report(uuid) to app_api;
