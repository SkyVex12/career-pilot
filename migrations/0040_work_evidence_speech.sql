-- Prove microphone ownership without exposing writer identities or claim rows to the API role.
set local role app_owner;
create function app.owns_meeting_speech(sid uuid) returns boolean language sql stable
security definer set search_path=pg_catalog,app as $$
  select exists(
    select 1 from app.sessions s
    where s.id=sid and s.user_id=nullif(current_setting('app.user_id',true),'')::uuid
      and s.user_id=nullif(current_setting('app.account_id',true),'')::uuid
      and app.has_workspace_access(s.user_id)
      and s.created_by_account_id=s.user_id and s.payer_account_id=s.user_id
      and s.mode in ('meeting','standup') and s.ended_at is not null and s.store_transcript
      and (s.private_context_account_id is null or s.private_context_account_id=s.user_id)
      and (s.expires_at is null or s.expires_at>statement_timestamp())
      and exists(select 1 from app.session_writer_claims c
                 where c.session_id=s.id and c.actor_account_id=s.user_id)
      and not exists(select 1 from app.session_writer_claims c
                     where c.session_id=s.id and c.actor_account_id is distinct from s.user_id)
  )
$$;
revoke all on function app.owns_meeting_speech(uuid) from public;
grant execute on function app.owns_meeting_speech(uuid) to app_api;

-- Historic logs carry no authenticated author. Leave them unattributed. New text revisions
-- identify their API actor; changing only attachments preserves the text's original author.
alter table app.work_log_revisions add column text_authored_by_profile_owner boolean;
create function app.attribute_work_log_text() returns trigger language plpgsql
security definer set search_path=pg_catalog,app as $$
declare prior app.work_log_revisions;
begin
  new.text_authored_by_profile_owner:=null;
  select * into prior from app.work_log_revisions
    where work_log_id=new.work_log_id and workspace_id=new.workspace_id
    order by revision_number desc limit 1;
  if found and prior.text_enc=new.text_enc and prior.key_version=new.key_version then
    new.text_authored_by_profile_owner:=prior.text_authored_by_profile_owner;
  elsif session_user='app_api' or current_setting('role',true)='app_api' then
    new.text_authored_by_profile_owner:=
      nullif(current_setting('app.account_id',true),'')::uuid=new.workspace_id;
  end if;
  return new;
end $$;
revoke all on function app.attribute_work_log_text() from public;
create trigger work_log_text_author before insert on app.work_log_revisions
  for each row execute function app.attribute_work_log_text();
