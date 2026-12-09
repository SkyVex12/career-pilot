set local role app_owner;

-- A head remains after a grant is cleared so stale host windows cannot win a CAS.
create table app.screen_returns (
  session_id uuid primary key,
  user_id uuid not null,
  host_account_id uuid not null,
  revision bigint not null check (revision > 0),
  seat_id uuid,
  grant_id uuid unique,
  desktop_hash text,
  quality text check (quality in ('720p','1080p','1440p','2160p')),
  expires_at timestamptz,
  check_after timestamptz not null default now(),
  foreign key (session_id,user_id) references app.sessions(id,user_id) on delete cascade,
  check ((seat_id is null and grant_id is null and desktop_hash is null and expires_at is null)
    or (seat_id is not null and grant_id is not null and desktop_hash is not null
        and length(desktop_hash)=64 and expires_at is not null))
);
create index screen_returns_due on app.screen_returns(check_after) where grant_id is not null;
alter table app.screen_returns enable row level security;
alter table app.screen_returns force row level security;
create policy tenant_isolation on app.screen_returns to app_api
  using (user_id=nullif(current_setting('app.user_id',true),'')::uuid
    and host_account_id=nullif(current_setting('app.account_id',true),'')::uuid and app.has_workspace_write(user_id))
  with check (user_id=nullif(current_setting('app.user_id',true),'')::uuid
    and host_account_id=nullif(current_setting('app.account_id',true),'')::uuid and app.has_workspace_write(user_id));
create policy screen_return_guest on app.screen_returns for select to app_api using (
  exists(select 1 from app.session_seats s where s.id=seat_id and s.session_id=screen_returns.session_id
    and s.guest_id=nullif(current_setting('app.account_id',true),'')::uuid
    and s.status='admitted' and s.expires_at>statement_timestamp()));
create policy screen_return_maintenance on app.screen_returns to app_owner using(true) with check(true);
grant select,insert,update on app.screen_returns to app_api;

-- Removal work survives deletion of its session, failed RPCs and process restarts.
create table app.screen_room_evictions (
  room text not null,
  identity text not null,
  ready_at timestamptz default now(),
  retry_after timestamptz not null default now(),
  next_expiry timestamptz,
  revoke_before bigint not null default 0,
  primary key(room,identity)
);
revoke all on app.screen_room_evictions from public;
create index screen_room_evictions_due on app.screen_room_evictions
  (greatest(ready_at,retry_after)) where ready_at is not null;

-- Forward identities stay stable for remote control. Preserve a completed revocation
-- cutoff and fence any later regrant until LiveKit has removed the old connection.
create function app.queue_forward_screen_change() returns trigger language plpgsql
security definer set search_path=pg_catalog,app as $$
declare had_view boolean := false; has_view boolean := false; sid uuid; seat uuid;
begin
  if tg_op<>'INSERT' then
    had_view := old.status='admitted' and 'device.view'=any(old.capabilities);
    sid:=old.session_id; seat:=old.id;
  end if;
  if tg_op<>'DELETE' then
    has_view := new.status='admitted' and 'device.view'=any(new.capabilities);
    sid:=new.session_id; seat:=new.id;
  end if;
  if not (had_view or has_view) then return null; end if;
  -- Session end takes this lock before queueing evictions for the forward room.
  -- A simultaneous seat removal may also retire the currently selected presenter.
  perform pg_advisory_xact_lock(hashtextextended('screen-return:' || sid,0));
  perform pg_advisory_xact_lock(hashtextextended('screen-forward:' || seat,0));
  if has_view then
    insert into app.screen_room_evictions as e(room,identity,ready_at,next_expiry)
      values('screen-' || sid,'seat:' || seat,new.expires_at,new.expires_at)
      on conflict(room,identity) do update set next_expiry=excluded.next_expiry,
      ready_at=case when e.ready_at<=clock_timestamp() then e.ready_at else excluded.ready_at end;
  else
    insert into app.screen_room_evictions(room,identity) values ('screen-' || sid,'seat:' || seat)
      on conflict(room,identity) do update set ready_at=now(),retry_after=now(),next_expiry=null;
  end if;
  return null;
end $$;
create trigger seat_access_fences_forward_screen after insert or update of status,capabilities,expires_at
  or delete on app.session_seats for each row execute function app.queue_forward_screen_change();
-- Install expiry deadlines for admitted viewers at upgrade, including tokens minted before it.
alter table app.session_seats no force row level security;
insert into app.screen_room_evictions(room,identity,ready_at,next_expiry)
  select 'screen-' || session_id,'seat:' || id,expires_at,expires_at from app.session_seats
  where status='admitted' and 'device.view'=any(capabilities);
alter table app.session_seats force row level security;
create function app.queue_screen_return_eviction() returns trigger language plpgsql
security definer set search_path=pg_catalog,app as $$
declare room_name text;
begin
  if old.grant_id is not null and (tg_op='DELETE' or new.grant_id is distinct from old.grant_id) then
    room_name := 'screen-return-' || old.session_id || '-' || old.seat_id || '-' || old.grant_id;
    insert into app.screen_room_evictions(room,identity) values
      (room_name,'host'),(room_name,'seat:' || old.seat_id) on conflict do nothing;
  end if;
  return null;
end $$;
create trigger screen_return_eviction after update of grant_id or delete on app.screen_returns
for each row execute function app.queue_screen_return_eviction();

create function app.retire_changed_screen_return() returns trigger language plpgsql
security definer set search_path=pg_catalog,app as $$
declare prior_scope text := current_setting('app.user_id',true);
begin
  if tg_table_name='session_seats' then
    perform pg_advisory_xact_lock(hashtextextended('screen-return:' || old.session_id,0));
    update app.screen_returns set seat_id=null,grant_id=null,desktop_hash=null,expires_at=null,revision=revision+1
      where session_id=old.session_id and seat_id=old.id;
  else
    perform pg_advisory_xact_lock(hashtextextended('screen-return:' || new.id,0));
    update app.screen_returns set seat_id=null,grant_id=null,desktop_hash=null,expires_at=null,revision=revision+1
      where session_id=new.id and grant_id is not null;
    -- Include joined and offline viewers whose original room token may still be valid.
    -- System finalizers have no user GUC. Give this function the parent tenant's
    -- normal seat read policy while enumerating the identities in the retiring room.
    perform set_config('app.user_id',new.user_id::text,true);
    insert into app.screen_room_evictions(room,identity)
      select 'screen-' || new.id,'host' where exists(select 1 from app.session_seats s where s.session_id=new.id)
      union all select 'screen-' || new.id,'seat:' || s.id from app.session_seats s where s.session_id=new.id
      on conflict(room,identity) do update set ready_at=now(),retry_after=now(),next_expiry=null;
    perform set_config('app.user_id',coalesce(prior_scope,''),true);
  end if;
  return null;
end $$;
create trigger seat_removal_retires_return after update of status on app.session_seats
for each row when (old.status='admitted' and new.status<>'admitted') execute function app.retire_changed_screen_return();
create trigger seat_deletion_retires_return after delete on app.session_seats
for each row execute function app.retire_changed_screen_return();
create trigger seat_expiry_change_retires_return after update of expires_at on app.session_seats
for each row when(old.expires_at<>new.expires_at) execute function app.retire_changed_screen_return();
create trigger call_end_retires_screens after update of admission_state,ended_at,private_context_account_id on app.sessions
for each row when ((new.admission_state in ('closing','ended','failed') and old.admission_state is distinct from new.admission_state)
  or (old.ended_at is null and new.ended_at is not null)
  or (old.private_context_account_id is null and new.private_context_account_id is not null))
execute function app.retire_changed_screen_return();

-- The API owns LiveKit credentials. Maintenance calls run outside any user transaction.
create function app.screen_returns_due() returns table(session_id uuid,grant_id uuid,user_id uuid,
  host_account_id uuid,desktop_hash text,expired boolean) language sql security definer set search_path=pg_catalog,app as $$
  update app.screen_returns r set check_after=clock_timestamp()+interval '2 seconds'
    where nullif(current_setting('app.user_id',true),'') is null and r.session_id in (
      select x.session_id from app.screen_returns x where x.grant_id is not null and x.check_after<=clock_timestamp()
      order by x.check_after limit 100 for update skip locked)
    returning r.session_id,r.grant_id,r.user_id,r.host_account_id,r.desktop_hash,r.expires_at<=clock_timestamp()
$$;
create function app.retire_screen_return(sid uuid, gid uuid) returns void language plpgsql
security definer set search_path=pg_catalog,app as $$
begin
  if nullif(current_setting('app.user_id',true),'') is not null then raise insufficient_privilege; end if;
  perform pg_advisory_xact_lock(hashtextextended('screen-return:' || sid,0));
  update app.screen_returns set seat_id=null,grant_id=null,desktop_hash=null,expires_at=null,revision=revision+1
    where session_id=sid and grant_id=gid;
end $$;
create function app.screen_evictions_due() returns table(room text,identity text) language sql
security definer set search_path=pg_catalog,app as $$
  delete from app.screen_room_evictions e where nullif(current_setting('app.user_id',true),'') is null
    and e.ready_at is null and e.revoke_before<extract(epoch from clock_timestamp())-600;
  update app.screen_room_evictions e set retry_after=clock_timestamp()+interval '5 seconds'
    where nullif(current_setting('app.user_id',true),'') is null and (e.room,e.identity) in (
      select x.room,x.identity from app.screen_room_evictions x where x.ready_at is not null
      and greatest(x.ready_at,x.retry_after)<=clock_timestamp()
      order by greatest(x.ready_at,x.retry_after) limit 16 for update skip locked)
    returning e.room,e.identity
$$;
create function app.lock_screen_eviction(r text,i text) returns boolean language sql
security definer set search_path=pg_catalog,app as $$
  select true from app.screen_room_evictions where room=r and identity=i and ready_at<=clock_timestamp()
    and nullif(current_setting('app.user_id',true),'') is null for update
$$;
create function app.finish_screen_eviction(r text,i text,cutoff bigint) returns void language plpgsql
security definer set search_path=pg_catalog,app as $$
begin
  if nullif(current_setting('app.user_id',true),'') is not null then raise insufficient_privilege; end if;
  if r like 'screen-return-%' then
    delete from app.screen_room_evictions where room=r and identity=i;
  else
    update app.screen_room_evictions set revoke_before=greatest(cutoff,revoke_before),
      ready_at=case when next_expiry>clock_timestamp() then next_expiry end
      where room=r and identity=i;
  end if;
end
$$;
create function app.forward_screen_barrier(sid uuid,seat uuid) returns table(pending boolean,cutoff bigint)
language sql security definer set search_path=pg_catalog,app as $$
  select coalesce(e.ready_at<=clock_timestamp(),false),e.revoke_before from app.screen_room_evictions e
   where e.room='screen-' || sid and e.identity='seat:' || seat and exists(
    select 1 from app.session_seats s where s.session_id=sid and s.id=seat and s.guest_id=
    nullif(current_setting('app.account_id',true),'')::uuid and s.status='admitted' and s.expires_at>clock_timestamp())
$$;
revoke all on function app.queue_screen_return_eviction(),app.retire_changed_screen_return(),
  app.screen_returns_due(),app.retire_screen_return(uuid,uuid),app.screen_evictions_due(),
  app.lock_screen_eviction(text,text),app.finish_screen_eviction(text,text,bigint),
  app.queue_forward_screen_change(),app.forward_screen_barrier(uuid,uuid) from public;
grant execute on function app.screen_returns_due(),app.retire_screen_return(uuid,uuid),app.screen_evictions_due(),
  app.lock_screen_eviction(text,text),app.finish_screen_eviction(text,text,bigint),
  app.forward_screen_barrier(uuid,uuid) to app_api;
