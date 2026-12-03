-- One answer-helpfulness response per session. Only the fixed staff report reads responses.
set local role app_owner;

create table app.session_answer_feedback (
  session_id uuid primary key,
  user_id uuid not null,
  mode text not null check (mode in ('interview','meeting')),
  rating text not null check (rating in ('yes','partially','no')),
  submitted_at timestamptz not null default now(),
  foreign key (session_id,user_id) references app.sessions(id,user_id) on delete cascade
);
create index session_answer_feedback_submitted
  on app.session_answer_feedback(submitted_at desc, session_id);
alter table app.session_answer_feedback enable row level security;
alter table app.session_answer_feedback force row level security;
create policy feedback_operations on app.session_answer_feedback to app_owner
  using (true) with check (true);
revoke all on app.session_answer_feedback from public,app_api,app_worker,app_gateway,app_system;

create function app.record_session_answer_feedback(sid uuid, choice text)
returns text language plpgsql security definer set search_path=pg_catalog,app as $$
declare
  wid uuid := nullif(current_setting('app.user_id', true),'')::uuid;
  actor uuid := nullif(current_setting('app.account_id', true),'')::uuid;
  session_mode text;
  finished timestamptz;
begin
  if actor is null or wid is null or not app.has_workspace_access(wid) then
    return 'unknown';
  end if;
  select s.mode,s.ended_at into session_mode,finished from app.sessions s
   where s.id=sid and s.user_id=wid
     and (s.created_by_account_id=actor or (s.created_by_account_id is null
          and s.admission_state='legacy' and s.user_id=actor))
     and (s.private_context_account_id is null or s.private_context_account_id=actor)
   for share;
  if not found then return 'unknown'; end if;
  if finished is null then return 'pending'; end if;
  if session_mode not in ('interview','meeting','standup') or not exists (
    select 1 from app.questions q join app.answers a on a.question_id=q.id and a.user_id=q.user_id
     where q.session_id=sid and q.user_id=wid and q.speculative_kept
  ) then return 'ineligible'; end if;
  insert into app.session_answer_feedback(session_id,user_id,mode,rating)
    values(sid,wid,case when session_mode='interview' then 'interview' else 'meeting' end,choice)
    on conflict(session_id) do update set rating=excluded.rating,submitted_at=now()
      where app.session_answer_feedback.rating is distinct from excluded.rating;
  return 'recorded';
end $$;

create function app.staff_session_answer_feedback()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,app as $$
begin
  if nullif(current_setting('app.user_id',true),'') is not null
    or nullif(current_setting('app.account_id',true),'') is not null then
    raise exception 'staff reporting requires a non-customer connection' using errcode='42501';
  end if;
  return (with responses as (
    select session_id,rating,mode,submitted_at from app.session_answer_feedback
     where submitted_at >= now() - interval '30 days'
  ) select jsonb_build_object('days',30,'counts',jsonb_build_object(
     'yes',count(*) filter(where rating='yes'),
     'partially',count(*) filter(where rating='partially'),
     'no',count(*) filter(where rating='no')),
     'recent',(select coalesce(jsonb_agg(jsonb_build_object(
       'submitted_at',r.submitted_at,'rating',r.rating,'mode',r.mode)
       order by r.submitted_at desc,r.session_id),'[]'::jsonb) from (
       select * from responses order by submitted_at desc,session_id limit 50
     ) r)) from responses);
end $$;

revoke all on function app.record_session_answer_feedback(uuid,text),
  app.staff_session_answer_feedback() from public;
grant execute on function app.record_session_answer_feedback(uuid,text),
  app.staff_session_answer_feedback() to app_api;
