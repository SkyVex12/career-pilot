set local role app_owner;

-- A connected viewer needs a fresh forward token when the host changes the
-- invitation's mouse/keyboard grant. Keep the ordinary seat-expiry deadline.
create function app.queue_forward_control_change() returns trigger language plpgsql
security definer set search_path=pg_catalog,app as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('screen-return:' || new.session_id,0));
  perform pg_advisory_xact_lock(hashtextextended('screen-forward:' || new.id,0));
  insert into app.screen_room_evictions(room,identity,ready_at,retry_after,next_expiry)
    values('screen-' || new.session_id,'seat:' || new.id,now(),now(),new.expires_at)
    on conflict(room,identity) do update
    set ready_at=excluded.ready_at,retry_after=excluded.retry_after,next_expiry=excluded.next_expiry;
  return null;
end $$;
revoke all on function app.queue_forward_control_change() from public;
create trigger seat_control_change_refreshes_forward after update of control_on_share
  on app.session_seats for each row
  when (old.control_on_share is distinct from new.control_on_share
    and old.status='admitted' and new.status='admitted'
    and 'device.view'=any(old.capabilities) and 'device.view'=any(new.capabilities))
  execute function app.queue_forward_control_change();
