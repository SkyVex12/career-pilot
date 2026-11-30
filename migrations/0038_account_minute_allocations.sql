set local role app_owner;

-- The absence of an assignment means zero, including for pre-existing accounts.
create table app.account_minute_allocations (
  account_id uuid primary key references app.accounts(id) on delete cascade,
  assigned_minutes integer not null check (assigned_minutes >= 0)
);
alter table app.account_minute_allocations enable row level security;
alter table app.account_minute_allocations force row level security;
create policy payer_reads on app.account_minute_allocations for select to app_api
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
-- The external admin handler sets this flag locally after verifying its service credential.
create policy admin_writes on app.account_minute_allocations to app_api
  using (current_setting('app.manage_minutes', true) = '1'
         and account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (current_setting('app.manage_minutes', true) = '1'
              and account_id = nullif(current_setting('app.account_id', true), '')::uuid);
create policy migration_owner on app.account_minute_allocations to app_owner
  using (true) with check (true);
grant select, insert, update (assigned_minutes) on app.account_minute_allocations to app_api;
