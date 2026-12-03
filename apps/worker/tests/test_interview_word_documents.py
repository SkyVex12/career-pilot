"""Word files saved by Microsoft Word in the two formats offered in interview setup."""

import pytest

from copilot_core import interview_documents, jobs
from copilot_core.document_limits import DOC_TYPE, DOCX_TYPE
from copilot_worker.documents import document_block
from copilot_worker.resume_text import original_text
from copilot_worker.testing import FIXTURES, Stack

WORD_FILES = [("interview-word97.doc", DOC_TYPE), ("interview-word.docx", DOCX_TYPE)]
PANEL_NOTES = "Interview panel notes.\nThe team ships a café kiosk."


@pytest.mark.parametrize(("filename", "content_type"), WORD_FILES)
async def test_isolated_reader_extracts_the_text_of_a_word_file(filename: str, content_type: str):
    body = (FIXTURES / "inputs" / filename).read_bytes()
    assert await original_text(document_block(body, content_type, "Interview")) == PANEL_NOTES


@pytest.mark.parametrize("content_type", [DOC_TYPE, DOCX_TYPE])
async def test_unreadable_word_file_has_no_extracted_text(content_type: str):
    assert await original_text(document_block(b"damaged file", content_type, "Interview")) == ""


@pytest.mark.stack
async def test_word_uploads_supply_live_reference_text(stack: Stack):
    uid = await stack.new_user()
    selected = []
    for filename, content_type in WORD_FILES:
        doc = await stack.upload(
            uid, "interview_document", FIXTURES / "inputs" / filename, content_type
        )
        await stack.run(jobs.envelope("memory.extract", str(doc), uid, {"document_id": str(doc)}))
        selected.append(doc)
    async with stack.ctx.user(uid) as conn:
        reference = await interview_documents.load_selected(
            conn, uid, None, selected, stack.ctx.valkey, stack.jobs
        )
        assert reference.count(PANEL_NOTES) == len(selected)
