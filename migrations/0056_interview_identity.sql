-- Keep a session's interview identity after its application changes or is removed.
set local role app_owner;
alter table app.sessions add column interview_role text, add column interview_company text;

create function app.interview_identity_at_start(workspace uuid, scheduled uuid, job uuid, revision uuid)
returns table(role text, company text) language sql stable security invoker as $$
  select nullif(btrim(a.role), ''), nullif(btrim(a.company), '')
  from app.applications a
  where a.user_id=workspace and a.id=coalesce(
    (select i.job_id from app.interviews i where i.id=scheduled and i.user_id=workspace),
    job,
    -- Tailored resume versions have a single immutable owning application.
    -- A base resume has no such association.
    (select v.application_id from app.resume_revisions r
       join app.resume_versions v on v.id=r.resume_version_id and v.user_id=r.workspace_id
       where r.id=revision and r.workspace_id=workspace and v.kind='tailored')
  )
$$;

-- Cover every writer, including pre-admission workers and personal setup sessions.
-- This trigger runs after session_resume_revision, so a pinned source is available.
create function app.snapshot_interview_identity() returns trigger language plpgsql as $$
begin
  if new.job_id is null and new.interview_id is null then
    new.interview_role := nullif(btrim(new.interview_role),'');
    new.interview_company := nullif(btrim(new.interview_company),'');
    if new.interview_role is not null or new.interview_company is not null then return new; end if;
  end if;
  select i.role,i.company into new.interview_role,new.interview_company
    from app.interview_identity_at_start(new.user_id,new.interview_id,new.job_id,new.resume_revision_id) i;
  return new;
end $$;
create trigger session_snapshot_interview_identity before insert on app.sessions
  for each row when (new.mode='interview') execute function app.snapshot_interview_identity();
create trigger session_snapshot_interview_mode before update of mode on app.sessions
  for each row when (old.mode<>new.mode and new.mode='interview'
    and old.interview_role is null and old.interview_company is null)
  execute function app.snapshot_interview_identity();

-- Populate only provable historical identities. Lift FORCE for the atomic migration
-- just as the source-revision migration does. Runtime access remains under RLS.
alter table app.sessions no force row level security;
alter table app.interviews no force row level security;
alter table app.applications no force row level security;
alter table app.resume_revisions no force row level security;
alter table app.resume_versions no force row level security;
-- The history-change trigger advances the workspace cache revision for each backfill.
alter table app.workspaces no force row level security;
alter table app.data_changes no force row level security;
alter table app.data_revisions no force row level security;
update app.sessions s set interview_role=source.role, interview_company=source.company
from (
  select p.id,i.role,i.company from app.sessions p
    cross join lateral app.interview_identity_at_start(p.user_id,p.interview_id,p.job_id,p.resume_revision_id) i
  where p.mode='interview'
) source where s.id=source.id and (source.role is not null or source.company is not null);
alter table app.data_revisions force row level security;
alter table app.data_changes force row level security;
alter table app.workspaces force row level security;
alter table app.resume_versions force row level security;
alter table app.resume_revisions force row level security;
alter table app.applications force row level security;
alter table app.interviews force row level security;
alter table app.sessions force row level security;

-- Preserve the existing admission guards while recording explicit general-interview labels.
create or replace function app.session_admit(sid uuid, wid uuid, actor uuid, meta jsonb)
returns void language plpgsql security definer set search_path=pg_catalog,app as $$
declare selected uuid; revision uuid; sha text;
begin
  if actor is distinct from nullif(current_setting('app.account_id',true),'')::uuid
     or wid is distinct from nullif(current_setting('app.user_id',true),'')::uuid
     or not app.has_workspace_write(wid) then
    raise exception 'session admission denied' using errcode='42501';
  end if;
  if meta->>'mode'='interview' then
    if nullif(meta->>'job_id','') is not null then
      selected:=app.paired_resume((meta->>'job_id')::uuid);
    elsif nullif(meta->>'interview_id','') is not null then
      select app.paired_resume(job_id) into selected from app.interviews
        where id=(meta->>'interview_id')::uuid and user_id=wid;
    else
      select id into selected from app.resume_versions where user_id=wid and kind='base';
    end if;
    if selected is not null then
      select current_revision_id,content_sha256 into revision,sha
        from app.resume_versions where id=selected and user_id=wid for share;
      if revision is distinct from nullif(meta->>'resume_revision_id','')::uuid
        or sha is distinct from nullif(meta->>'resume_content_sha256','') then
        raise exception 'resume context is stale or unprepared' using errcode='55000';
      end if;
    end if;
  end if;
  insert into app.sessions(id,user_id,created_by_account_id,payer_account_id,mode,
    job_id,interview_id,platform,title,store_transcript,started_at,employer_id,
    spoken_language,metering_version,billing_price_version,billing_currency,
    billing_rate_minor_per_hour,admission_state,resume_revision_id,resume_content_sha256,
    interview_role,interview_company)
  values(sid,wid,actor,actor,meta->>'mode',
    (select id from app.jobs where id=nullif(meta->>'job_id','')::uuid and user_id=wid),
    coalesce(
      (select id from app.interviews where id=nullif(meta->>'interview_id','')::uuid and user_id=wid),
      -- A job-only start may load the prepared pack of its upcoming interview.
      -- Preserve that association when admitting the parent, before worker flush.
      (select id from app.interviews where pack_id=nullif(meta->>'pack_id','')::uuid
        and user_id=wid and job_id=nullif(meta->>'job_id','')::uuid order by id limit 1)),
    nullif(meta->>'platform',''),nullif(meta->>'title',''),
    coalesce(meta->>'store_transcript','0')='1',(meta->>'started_at')::timestamptz,
    (select id from app.employers where id=nullif(meta->>'employer_id','')::uuid and user_id=wid),
    nullif(meta->>'spoken_language',''),meta->>'metering_version',
    meta->>'billing_price_version',meta->>'billing_currency',
    (meta->>'billing_rate_minor_per_hour')::integer,'active',
    nullif(meta->>'resume_revision_id','')::uuid,nullif(meta->>'resume_content_sha256',''),
    case when meta->>'mode'='interview' and nullif(meta->>'job_id','') is null
      and nullif(meta->>'interview_id','') is null then nullif(btrim(meta->>'interview_role'),'') end,
    case when meta->>'mode'='interview' and nullif(meta->>'job_id','') is null
      and nullif(meta->>'interview_id','') is null then nullif(btrim(meta->>'interview_company'),'') end)
  on conflict(id) do nothing;
  if not exists(select 1 from app.sessions where id=sid and user_id=wid
    and created_by_account_id=actor and payer_account_id=actor) then
    raise exception 'session admission identity conflict' using errcode='42501';
  end if;
  -- Preserve authenticated attribution before account deletion or cache loss.
  -- These content-free rows are independent of the content parent by design.
  if meta->>'metering_version'='connected-v1' then
    insert into app.usage_prices(version,currency,rate_minor_per_hour)
      select billing_price_version,billing_currency,billing_rate_minor_per_hour
      from app.sessions where id=sid on conflict(version) do nothing;
    insert into app.live_usage_sessions(session_id,workspace_id,payer_account_id,
      currency,rate_minor_per_hour,price_version)
      select id,user_id,payer_account_id,billing_currency,billing_rate_minor_per_hour,
        billing_price_version from app.sessions where id=sid on conflict(session_id) do nothing;
  end if;
end $$;
