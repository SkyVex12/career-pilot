set local role app_owner;

-- Fingerprints record the last HubRuby values. A changed local field remains an override.
alter table app.applications add column career_os_baseline jsonb;
-- The gateway invokes paired_resume with metadata-only access to resume_versions.
grant select(source) on app.resume_versions to app_gateway;

-- Prepared HubRuby records remember which imported resume their source currently offers.
-- Keep withdrawn copies available in the library and in historical or manual pairings.
-- An application created locally or imported by an older client keeps the original fallback.
create or replace function app.paired_resume(application uuid) returns uuid
language sql stable security invoker as $$
  select coalesce(a.resume_version_id, (
    select v.id from app.resume_versions v
    where v.user_id=a.user_id and (v.application_id=a.id or v.kind='base')
      and (v.source<>'career_os' or not coalesce(a.career_os_baseline ? 'resume_id', false)
           or v.id::text=a.career_os_baseline->>'resume_id')
    order by (v.kind='tailored') desc, v.created_at desc, v.id desc limit 1
  )) from app.applications a where a.id=application
$$;
