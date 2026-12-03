-- Replay a completed MCP write without creating a second fact, document or indexing job.
set local role app_owner;

create table app.work_context_sync_receipts (
  account_id uuid not null references app.accounts(id) on delete cascade,
  user_id uuid not null,
  employer_id uuid not null,
  operation text not null,
  idempotency_key text not null check (length(idempotency_key) between 1 and 128),
  input_hash text not null,
  result jsonb not null,
  primary key (account_id, user_id, employer_id, operation, idempotency_key),
  foreign key (employer_id, user_id) references app.employers(id, user_id) on delete cascade
);

alter table app.work_context_sync_receipts enable row level security;
alter table app.work_context_sync_receipts force row level security;
create policy account_scope on app.work_context_sync_receipts to app_api
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid
     and user_id = nullif(current_setting('app.user_id', true), '')::uuid
     and app.has_workspace_access(user_id))
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid
     and user_id = nullif(current_setting('app.user_id', true), '')::uuid
     and app.has_workspace_write(user_id));
grant select, insert on app.work_context_sync_receipts to app_api;
