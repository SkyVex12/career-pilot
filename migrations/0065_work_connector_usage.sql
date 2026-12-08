set local role app_owner;

alter table app.work_connector_questions
    add column usage jsonb check (jsonb_typeof(usage) = 'object');

alter table app.work_connectors
    add column rate_limits jsonb check (jsonb_typeof(rate_limits) = 'array'),
    add column rate_limits_observed_at timestamptz,
    add constraint work_connector_quota_observation check
        ((rate_limits is null) = (rate_limits_observed_at is null));
