set local role app_owner;

alter table app.documents no force row level security;
alter table app.documents drop constraint documents_kind_check;
alter table app.documents add constraint documents_kind_check
  check (kind in ('resume','job_description','linkedin_export','other','interview_document'));
alter table app.documents force row level security;

-- The gateway checks the scope of selected documents before reading their live text.
-- Combine the kind restriction with the existing tenant and workspace membership policies.
create policy gateway_interview_documents on app.documents as restrictive for select to app_gateway
  using (kind = 'interview_document');
grant select(id, user_id, application_id, label, kind, status) on app.documents to app_gateway;

-- Other upload kinds retain their established ON DELETE SET NULL behavior. A role's
-- supporting documents must never become general interview documents on role deletion.
create function app.delete_application_interview_documents() returns trigger
language plpgsql security invoker set search_path=pg_catalog,app as $$
begin
  delete from app.documents where user_id=old.user_id and application_id=old.id
    and kind='interview_document';
  return old;
end $$;
create trigger delete_interview_documents before delete on app.applications
  for each row execute function app.delete_application_interview_documents();
