set local role app_owner;

-- A grant reference is public metadata returned alongside the sealed integration token.
-- Older links did not store this reference separately.
alter table app.integrations add column hub_link_id text
  check (hub_link_id is null or (provider = 'career_os' and hub_link_id ~ '^cpl_[0-9a-f]{16}$'));

-- Retain the revision after acknowledgement and payer deletion. Directory data and secrets
-- remain in their source tables. A pending row identifies only the payer that changed.
create table app.hubruby_account_delivery (
  account_id uuid primary key,
  revision bigint not null check (revision > 0),
  available_at timestamptz,
  lease_id uuid,
  attempts integer not null default 0 check (attempts >= 0),
  conflict boolean not null default false
);
create index hubruby_account_delivery_pending on app.hubruby_account_delivery(available_at, account_id)
  where available_at is not null;
alter table app.hubruby_account_delivery enable row level security;
alter table app.hubruby_account_delivery force row level security;
create policy migration_owner on app.hubruby_account_delivery to app_owner using(true) with check(true);
grant select,update on app.hubruby_account_delivery to app_system;

create function app.capture_hubruby_account_change() returns trigger language plpgsql
security definer set search_path = pg_catalog, pg_temp as $$
declare previous_id uuid; next_id uuid; payer uuid;
begin
  if tg_table_name = 'accounts' then
    if tg_op = 'UPDATE' and (old.id,old.email,old.display_name,old.status)
        is not distinct from (new.id,new.email,new.display_name,new.status) then return null; end if;
    if tg_op <> 'INSERT' then previous_id := old.id; end if;
    if tg_op <> 'DELETE' then next_id := new.id; end if;
  elsif tg_table_name = 'account_identities' then
    if tg_op = 'UPDATE' and (old.account_id,old.provider,old.realm,old.subject)
        is not distinct from (new.account_id,new.provider,new.realm,new.subject) then return null; end if;
    if tg_op <> 'INSERT' and old.provider = 'career_os' and old.realm = 'default'
        and (old.subject like 'user:_%' or old.subject like 'admin:_%') then previous_id := old.account_id; end if;
    if tg_op <> 'DELETE' and new.provider = 'career_os' and new.realm = 'default'
        and (new.subject like 'user:_%' or new.subject like 'admin:_%') then next_id := new.account_id; end if;
  else
    if tg_op = 'UPDATE' and (old.account_id,old.provider,old.status,old.external_id,old.external_kind,old.hub_link_id)
        is not distinct from (new.account_id,new.provider,new.status,new.external_id,new.external_kind,new.hub_link_id)
        then return null; end if;
    if tg_op <> 'INSERT' and old.provider = 'career_os' and old.status = 'active'
        and nullif(old.external_id,'') is not null then previous_id := old.account_id; end if;
    if tg_op <> 'DELETE' and new.provider = 'career_os' and new.status = 'active'
        and nullif(new.external_id,'') is not null then next_id := new.account_id; end if;
  end if;
  for payer in select distinct id from unnest(array[previous_id,next_id]) as changed(id)
      where id is not null order by id loop
    insert into app.hubruby_account_delivery as q(account_id,revision,available_at)
      values (payer,1,clock_timestamp())
      on conflict (account_id) do update set revision=q.revision+1, available_at=clock_timestamp(),
        attempts=0, lease_id=null, conflict=false;
    perform pg_notify('hubruby_account_changed','');
  end loop;
  return null;
end $$;
revoke all on function app.capture_hubruby_account_change() from public;
create trigger xruby_account_registry_change after insert or update or delete on app.accounts
  for each row execute function app.capture_hubruby_account_change();
create trigger xruby_account_registry_change after insert or update or delete on app.account_identities
  for each row execute function app.capture_hubruby_account_change();
create trigger xruby_account_registry_change after insert or update or delete on app.integrations
  for each row execute function app.capture_hubruby_account_change();
