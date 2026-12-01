set local role app_owner;

create table app.model_route_policy (
  singleton boolean primary key check (singleton),
  revision bigint not null check (revision >= 0),
  overrides jsonb not null check (jsonb_typeof(overrides) = 'object')
);
insert into app.model_route_policy values (true, 0, '{}');

create table app.model_route_changes (
  request_id uuid primary key,
  actor text not null,
  reason text not null,
  expected_revision bigint not null,
  applied_revision bigint not null,
  previous_overrides jsonb not null,
  overrides jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

alter table app.model_route_policy enable row level security;
alter table app.model_route_policy force row level security;
create policy model_policy_owner on app.model_route_policy to app_owner using (true);
create policy model_policy_read on app.model_route_policy for select
  to app_api, app_worker, app_gateway using (true);
create policy model_policy_write on app.model_route_policy for update to app_api
  using (current_setting('app.manage_model_routes', true) = '1')
  with check (current_setting('app.manage_model_routes', true) = '1');
grant select on app.model_route_policy to app_api, app_worker, app_gateway;
grant update (revision, overrides) on app.model_route_policy to app_api;

alter table app.model_route_changes enable row level security;
alter table app.model_route_changes force row level security;
create policy model_changes_owner on app.model_route_changes to app_owner using (true);
create policy model_changes_admin on app.model_route_changes to app_api
  using (current_setting('app.manage_model_routes', true) = '1')
  with check (current_setting('app.manage_model_routes', true) = '1');
grant select, insert on app.model_route_changes to app_api;
