set local role app_owner;

-- One service-wide setting. Account allocations and usage continue to belong to each payer.
create table app.account_minute_defaults (
  singleton boolean primary key check (singleton),
  assigned_minutes integer not null check (assigned_minutes >= 0)
);
insert into app.account_minute_defaults(singleton, assigned_minutes) values (true, 0);

alter table app.account_minute_defaults enable row level security;
alter table app.account_minute_defaults force row level security;
create policy migration_owner on app.account_minute_defaults to app_owner
  using (true) with check (true);
create policy minute_admin on app.account_minute_defaults to app_api
  using (current_setting('app.manage_minutes', true) = '1')
  with check (current_setting('app.manage_minutes', true) = '1');
grant select, update (assigned_minutes) on app.account_minute_defaults to app_api;

-- Every sign-in provider, including legacy personal-workspace imports, creates an account here.
-- Running only on INSERT preserves the snapshot through later sign-ins and admin edits.
create function app.assign_new_account_minutes() returns trigger language plpgsql
security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into app.account_minute_allocations(account_id, assigned_minutes)
    values (new.id, (select assigned_minutes from app.account_minute_defaults where singleton));
  return null;
end $$;
revoke all on function app.assign_new_account_minutes() from public;
create trigger assign_new_account_minutes after insert on app.accounts
  for each row execute function app.assign_new_account_minutes();
