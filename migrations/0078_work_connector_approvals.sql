set local role app_owner;

-- Only the current challenge can be decided. Retain its predecessors' IDs on the
-- question so a retried publish cannot recreate a superseded challenge.
alter table app.work_connector_questions
    -- Persistent legacy questions are literal text, including anything that looks like JSON.
    add column question_envelope boolean not null default false,
    add column approval_ids uuid[] not null default '{}' check (cardinality(approval_ids) <= 64),
    add column approval_lease uuid,
    add column approval_enc bytea,
    add column approval_key_version integer,
    add column approval_decision text check (approval_decision in ('allow', 'deny')),
    add constraint work_connector_approval_state check (
        (approval_lease is null and approval_enc is null and approval_key_version is null
                                and approval_decision is null)
        or (approval_lease is not null and approval_enc is not null and approval_key_version is not null
                                       and cardinality(approval_ids) > 0)
    );
