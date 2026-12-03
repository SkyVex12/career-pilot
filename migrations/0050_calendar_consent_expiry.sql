set local role app_owner;

-- Syncs and calendar selection updates must not extend an unfinished sign-in.
alter table app.calendar_connections add column oauth_expires_at timestamptz;
