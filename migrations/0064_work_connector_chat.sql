set local role app_owner;

alter table app.work_connectors
    add column model text,
    add column effort text,
    add column supports_model_settings boolean not null default false,
    add column supports_streaming boolean not null default false;

alter table app.work_connector_questions
    add column model text,
    add column effort text,
    add column parent_id uuid,
    add column partial_enc bytea,
    add column partial_key_version integer,
    add constraint work_connector_partial_key check
        ((partial_enc is null) = (partial_key_version is null)),
    add constraint work_connector_chat_parent foreign key (connector_id, parent_id)
        references app.work_connector_questions(connector_id, id) on delete set null (parent_id);
