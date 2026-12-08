set local role app_owner;

alter table app.work_connectors
    drop constraint work_connectors_agent_check,
    add constraint work_connectors_agent_check check (agent in ('codex', 'claude', 'acp')),
    add constraint work_connectors_acp_defaults check
        (agent <> 'acp' or (model is null and effort is null and not supports_model_settings));
