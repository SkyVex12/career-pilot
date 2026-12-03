"""File types and size limits shared by upload and text extraction."""

MAX_PDF_BYTES = 8 * 1024 * 1024
MAX_OFFICE_BYTES = 8 * 1024 * 1024
DOC_TYPE = "application/msword"
DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
WORD_CONTENT_TYPES = (DOC_TYPE, DOCX_TYPE)
