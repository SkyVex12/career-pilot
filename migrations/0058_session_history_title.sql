-- Optional display title for session history. The recorded topic and role remain independent.
set local role app_owner;

alter table app.sessions add column history_title text;
