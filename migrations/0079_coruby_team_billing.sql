set local role app_owner;

-- A saved preference belongs to the signed-in account and its typed HubRuby binding.
-- Only an explicit return to personal billing removes a preference.
create table app.coruby_billing_preferences (
    payer uuid primary key references app.accounts(id) on delete cascade,
    member text not null check (length(member) between 1 and 128),
    actor_kind text not null check (actor_kind in ('user','admin')),
    workspace_id text not null check (workspace_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'),
    workspace_name text not null check (length(workspace_name) between 1 and 255),
    sponsorship_id uuid,
    check (sponsorship_id is null or actor_kind = 'user')
);
alter table app.coruby_billing_preferences enable row level security;
alter table app.coruby_billing_preferences force row level security;
create policy own_preference on app.coruby_billing_preferences to app_api, app_gateway
    using (payer = nullif(current_setting('app.account_id',true),'')::uuid)
    with check (payer = nullif(current_setting('app.account_id',true),'')::uuid);
create policy migration_owner on app.coruby_billing_preferences to app_owner using(true) with check(true);
grant select, insert, delete on app.coruby_billing_preferences to app_api;
grant select(payer,member,actor_kind,workspace_id,sponsorship_id,workspace_name)
    on app.coruby_billing_preferences to app_gateway;

-- The session pin outlives individual 60-second windows and gateway reconnects.
create table app.coruby_session_billing (
    session_id uuid primary key,
    payer uuid not null references app.accounts(id) on delete cascade,
    member text,
    actor_kind text not null check (actor_kind in ('user','admin')),
    workspace_id text,
    sponsorship_id uuid,
    paid boolean not null,
    check (not paid or member is not null),
    check (workspace_id is null or paid),
    check (sponsorship_id is null or (workspace_id is not null and actor_kind = 'user'))
);
create index coruby_session_billing_payer on app.coruby_session_billing(payer);
alter table app.coruby_session_billing enable row level security;
alter table app.coruby_session_billing force row level security;
create policy own_session_source on app.coruby_session_billing to app_gateway
    using (payer = nullif(current_setting('app.account_id',true),'')::uuid)
    with check (payer = nullif(current_setting('app.account_id',true),'')::uuid);
create policy migration_owner on app.coruby_session_billing to app_owner using(true) with check(true);
grant select(session_id,payer,member,actor_kind,workspace_id,sponsorship_id,paid),
      insert(session_id,payer,member,actor_kind,workspace_id,sponsorship_id,paid)
    on app.coruby_session_billing to app_gateway;

-- Store the exact funding reference in the outbox, even after account removal.
alter table app.coruby_ruby_windows
    add column hub_workspace_id text,
    add column actor_kind text not null default 'user' check (actor_kind in ('user','admin')),
    add constraint coruby_team_window check (hub_workspace_id is null or member is not null);
grant insert(hub_workspace_id,actor_kind) on app.coruby_ruby_windows to app_gateway;

create function app.coruby_claim_billing_window(id uuid)
returns table(operation uuid, payer uuid, member text, observed integer, hub_workspace_id text, actor_kind text)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
    select claim.operation,claim.payer,claim.member,claim.observed,w.hub_workspace_id,w.actor_kind
    from app.coruby_claim_window(id) claim join app.coruby_ruby_windows w on w.operation=claim.operation
$$;
revoke all on function app.coruby_claim_billing_window(uuid) from public;
grant execute on function app.coruby_claim_billing_window(uuid) to app_gateway;
