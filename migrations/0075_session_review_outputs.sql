-- Only active post-call outputs are eligible for the staff timeline and its pagination.
set local role app_owner;

create or replace function app.staff_audit_events(sid uuid, creator uuid, after_time timestamptz, after_id text)
returns table (
  event_id text,event_time timestamptz,kind text,label text,metadata text,source_table text,
  row_id text,ciphertext bytea,key_version integer,wrapped_key bytea
) language sql stable security definer set search_path = pg_catalog, app as $$
  with parent as (
    select * from app.staff_audit_session_rows where session_id=sid and account_id is not distinct from creator
  ), history as (
    select 'speech:'||t.channel||':'||t.seg_id as id,p.started_at+t.start_ms*interval '1 millisecond' as at,
      case when t.channel='me' then 'user' else 'other' end as kind,
      case when t.channel='me' then 'User' when t.speaker_id is not null then 'Speaker '||t.speaker_id
           else 'Other participant' end as label,''::text as metadata,'transcript_segments'::text as source,
      p.session_id||':'||t.channel||':'||t.seg_id as row_id,t.text_enc as ciphertext,t.key_version
    from parent p join app.transcript_segments t on t.session_id=p.session_id and t.user_id=p.workspace_id
    where p.store_transcript
    union all
    select 'question:'||q.id,q.detected_at,'system','Detected question',q.type,'questions',
      q.id::text,case when p.store_transcript then q.text_enc end,q.key_version
    from parent p join app.questions q on q.session_id=p.session_id and q.user_id=p.workspace_id where q.speculative_kept
    union all
    select 'suggestion:'||a.id,a.created_at,'assistant',
      (case when a.pass='fast' then 'Quick suggestion' else 'Detailed suggestion' end)
        ||' · '||a.model||case when a.feedback='up' then ' · Rated helpful'
                               when a.feedback='down' then ' · Rated unhelpful' else '' end,
      '', 'answers',a.id::text,case when p.store_transcript then a.text_enc end,a.key_version
    from parent p join app.questions q on q.session_id=p.session_id and q.user_id=p.workspace_id
    join app.answers a on a.question_id=q.id and a.session_id=p.session_id and a.user_id=p.workspace_id
    where q.speculative_kept
    union all
    select 'output:'||o.id,o.created_at,'assistant',
      case o.kind when 'summary' then 'Post-call summary' when 'feedback' then 'Coaching feedback'
        else 'Standup report' end,
      '','session_outputs',o.id::text,o.content_enc,o.key_version
    from parent p join app.session_outputs o on o.session_id=p.session_id and o.user_id=p.workspace_id
    where p.store_transcript and o.kind in ('summary','feedback','standup_report')
    union all
    select 'state:failed',coalesce(p.ended_at,p.started_at),'error','Session failure',
      'CoRuby recorded a failed session admission.','',null,null,null from parent p where p.status='failed'
    union all
    select 'operation:'||f.id,f.occurred_at,'error',case f.job_type when 'session.flush' then 'Session log save'
      when 'session.ended' then 'Session finalization' else 'Post-call processing' end,
      'CoRuby recorded '||f.status||' after '||f.attempts||' attempt(s).','',null,null,null
    from parent p join app.staff_audit_session_failures f on f.user_id=p.workspace_id and f.session_ref=p.session_id::text
  ), page as (
    select * from history h where after_time is null or (h.at,h.id)>(after_time,after_id)
    order by h.at,h.id limit 33
  )
  select h.id,h.at,h.kind,h.label,h.metadata,h.source,h.row_id,h.ciphertext,h.key_version,k.encrypted_dek
  from page h cross join parent p left join app.user_keys k on h.ciphertext is not null
    and k.user_id=p.workspace_id and k.version=h.key_version and k.destroyed_at is null
  order by h.at,h.id
$$;
