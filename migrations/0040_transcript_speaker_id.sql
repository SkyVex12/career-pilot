set local role app_owner;

-- Speaker numbers are scoped to one call. Older and unattributed segments keep NULL.
alter table app.transcript_segments add column speaker_id integer
  check (speaker_id is null or (channel = 'them' and speaker_id > 0));
