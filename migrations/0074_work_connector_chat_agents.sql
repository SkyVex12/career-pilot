set local role app_owner;

-- The host's advertised agents live in the existing encrypted connector description.
-- Its device-keyed digest avoids re-encrypting the same inventory on every poll.
alter table app.work_connectors add column host_agents_digest bytea;
alter table app.work_connector_questions add column agent_id text;
