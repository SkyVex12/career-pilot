-- Existing connections keep their IDs, encrypted cache and linked meeting context.
set local role app_owner;

alter table app.calendar_connections
  add column account_number integer not null default 1 check (account_number > 0),
  drop constraint calendar_connections_user_id_profile_id_provider_key,
  add constraint calendar_connection_provider_account unique (user_id, profile_id, provider, account_number);
