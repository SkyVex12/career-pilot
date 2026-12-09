set local role app_owner;

-- The original row is both the selection ID and the first immutable upload.
-- Replacements get their own object, extraction status and cache key. The previous
-- successful revisions remain available to calls that recorded their IDs.
alter table app.documents no force row level security;
alter table app.documents
  add column interview_parent_id uuid,
  add column interview_revision_state text,
  add constraint documents_interview_parent_fk foreign key (interview_parent_id, user_id)
    references app.documents(id, user_id) on delete cascade,
  add constraint documents_interview_revision_check check (
    (interview_parent_id is null and interview_revision_state is null)
    or (interview_parent_id is not null and interview_parent_id <> id
        and kind = 'interview_document' and interview_revision_state is not null
        and interview_revision_state in ('pending', 'current', 'archived'))
  );
alter table app.documents force row level security;
create index documents_interview_revisions on app.documents(interview_parent_id)
  where interview_parent_id is not null;
create unique index documents_interview_revision_slot
  on app.documents(interview_parent_id, interview_revision_state)
  where interview_revision_state in ('pending', 'current');

grant select(interview_parent_id, interview_revision_state) on app.documents to app_gateway;
