set local role app_owner;

-- Earlier balances have no timestamped history. Begin recording actual assignment
-- changes at this migration, including signup grants and server-to-server admin edits.
create table app.minute_allocation_changes (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references app.accounts(id) on delete cascade,
  occurred_at timestamptz not null default clock_timestamp(),
  delta_minutes integer not null check (delta_minutes <> 0)
);
create index minute_changes_account_time
  on app.minute_allocation_changes(account_id, occurred_at desc, id desc);
alter table app.minute_allocation_changes enable row level security;
alter table app.minute_allocation_changes force row level security;
create policy payer_reads on app.minute_allocation_changes for select to app_api
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
create policy migration_owner on app.minute_allocation_changes to app_owner
  using (true) with check (true);
grant select on app.minute_allocation_changes to app_api;

create function app.record_minute_assignment() returns trigger language plpgsql
security definer set search_path = pg_catalog, pg_temp as $$
declare delta integer;
begin
  delta := new.assigned_minutes - case when tg_op='INSERT' then 0 else old.assigned_minutes end;
  if delta <> 0 then
    insert into app.minute_allocation_changes(account_id, delta_minutes) values (new.account_id, delta);
  end if;
  return null;
end $$;
revoke all on function app.record_minute_assignment() from public;
create trigger record_minute_assignment after insert or update of assigned_minutes
  on app.account_minute_allocations for each row execute function app.record_minute_assignment();

-- The earliest accepted checkpoint anchors each usage row even when a later
-- worker retry supplies an older interval or the user deletes the call content.
create index live_usage_first_checkpoint on app.live_usage_events(session_id, recorded_at, event_id)
  include (started_at) where recorded_microseconds > 0;
