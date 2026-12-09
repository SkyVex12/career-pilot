-- Earlier invitations offered control by request. Only a new explicit grant changes that.
alter table app.session_seats add column control_on_share boolean not null default false;
alter table app.session_seats add constraint session_seats_invited_control_capabilities
    check (not control_on_share or capabilities @> array['device.view', 'device.control']::text[]);
