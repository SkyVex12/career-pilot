-- Correct the default labels written by older HubRuby imports.
set local role app_owner;
alter table app.resume_versions no force row level security;

update app.resume_versions
set label = regexp_replace(label, '^Career-OS', 'HubRuby')
where source = 'career_os' and career_os_ref is not null
  and label ~ '^Career-OS (base )?resume( \([0-9]{4}-[0-9]{2}-[0-9]{2}\))?$';

alter table app.resume_versions force row level security;
