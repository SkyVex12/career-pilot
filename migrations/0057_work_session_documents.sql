-- Session retrieval may inspect source provenance, never the file name, body or store key.
set local role app_owner;

create index work_session_document_facts on app.memory_nodes(user_id,employer_id,(source->>'ref'))
  where domain = 'workplace' and status = 'active' and source->>'type' = 'company_document';

grant select(id,user_id,employer_id,work_log_id,status,created_at,current_revision_id)
  on app.company_documents to app_gateway;
grant select(id,document_id,workspace_id,employer_id,revision_number,created_at)
  on app.company_document_revisions to app_gateway;

-- Facts and passages use the same source status and revision date. A caller already
-- joining an active fact can use this metadata without searching memory_nodes twice.
create function app.work_session_document_sources(workspace uuid, employer uuid)
returns table(document_id uuid, source_updated_at timestamptz)
language sql stable security invoker as $$
  select d.id, case when r.revision_number = 1 then d.created_at else r.created_at end
  from app.company_documents d
  join app.company_document_revisions r on r.id = d.current_revision_id
    and r.document_id = d.id and r.workspace_id = d.user_id and r.employer_id = d.employer_id
  where d.user_id = workspace and d.employer_id = employer
    and d.work_log_id is null and d.status = 'ingested'
$$;
revoke all on function app.work_session_document_sources(uuid,uuid) from public;
grant execute on function app.work_session_document_sources(uuid,uuid)
  to app_api, app_gateway, app_worker, app_system;

create function app.work_session_documents(workspace uuid, employer uuid)
returns table(document_id uuid, source_updated_at timestamptz)
language sql stable security invoker as $$
  select d.* from app.work_session_document_sources(workspace, employer) d
  where exists (
    select 1 from app.memory_nodes n where n.user_id = workspace
      and n.employer_id = employer and n.domain = 'workplace' and n.status = 'active'
      and n.source->>'type' = 'company_document' and n.source->>'ref' = d.document_id::text
  )
$$;
revoke all on function app.work_session_documents(uuid,uuid) from public;
grant execute on function app.work_session_documents(uuid,uuid)
  to app_api, app_gateway, app_worker, app_system;
