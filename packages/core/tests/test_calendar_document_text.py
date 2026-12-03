import io
import struct
import zipfile
from pathlib import Path

import pytest
from openpyxl import Workbook
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from copilot_core.calendar_document_text import (
    _parser_memory,
    extract_calendar_document,
    supports_calendar_document,
)


@pytest.mark.parametrize("version", [1, 2])
def test_parser_leaves_memory_for_the_api_and_skips_under_pressure(tmp_path: Path, version: int):
    mib = 1024 * 1024
    if version == 2:
        limit, usage = tmp_path / "memory.max", tmp_path / "memory.current"
    else:
        (tmp_path / "memory").mkdir()
        limit = tmp_path / "memory/memory.limit_in_bytes"
        usage = tmp_path / "memory/memory.usage_in_bytes"
    limit.write_text(str(384 * mib))
    usage.write_text(str(150 * mib))
    assert _parser_memory(tmp_path) == 128 * mib
    usage.write_text(str(240 * mib))
    assert _parser_memory(tmp_path) == 96 * mib
    usage.write_text(str(288 * mib))
    with pytest.raises(ValueError, match="too little memory"):
        _parser_memory(tmp_path)


def pdf(*, text=True, encrypted=False) -> bytes:
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=300)
    if text:
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
        )
        content = DecodedStreamObject()
        content.set_data(b"BT /F1 11 Tf 20 200 Td (Launch rehearsal Friday) Tj ET")
        page[NameObject("/Contents")] = content
    if encrypted:
        writer.encrypt("test-password")
    target = io.BytesIO()
    writer.write(target)
    return target.getvalue()


def workbook() -> bytes:
    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = "Forecast"
    sheet.append(["Region", "Sales"])
    sheet.append(["East", 125])
    sheet.append(["=SOME_FORMULA()"])
    hidden = book.create_sheet("Hidden")
    hidden.append(["Hidden note"])
    hidden.sheet_state = "hidden"
    dates = book.create_sheet("Milestones")
    dates.append(["Acceptance", "Friday"])
    target = io.BytesIO()
    book.save(target)
    return target.getvalue()


def legacy_workbook() -> bytes:
    # Small BIFF2 worksheet, with its BOF, LABEL and EOF records.
    def record(opcode, data):
        return struct.pack("<HH", opcode, len(data)) + data

    label = b"Legacy forecast"
    return (
        record(9, struct.pack("<HH", 2, 0x10))
        + record(4, struct.pack("<HH3sB", 0, 0, b"\x00\x00\x00", len(label)) + label)
        + record(0x0A, b"")
    )


async def test_original_pdf_text_survives_the_disposable_parser():
    assert (
        await extract_calendar_document("Agenda.pdf", "application/pdf", pdf())
        == "Launch rehearsal Friday"
    )


@pytest.mark.parametrize("extension", ["xlsx", "xlsm"])
async def test_visible_excel_cells_are_read_without_running_formulas_or_macros(extension):
    result = await extract_calendar_document("Quarterly." + extension, "", workbook())
    assert "Forecast\nRegion\tSales\nEast\t125" in result
    assert "Milestones\nAcceptance\tFriday" in result
    assert "SOME_FORMULA" not in result
    assert "Hidden note" not in result


async def test_legacy_excel_workbook_uses_its_biff_reader():
    assert "Legacy forecast" in await extract_calendar_document(
        "Forecast.xls", "", legacy_workbook()
    )


@pytest.mark.parametrize(
    ("data", "reason"),
    [(pdf(text=False), "Scanned pages"), (pdf(encrypted=True), "Password-protected")],
)
async def test_reports_why_a_pdf_has_no_importable_text(data, reason):
    with pytest.raises(ValueError, match=reason):
        await extract_calendar_document("Slides.pdf", "", data)


async def test_archive_and_input_limits():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        for i in range(2049):
            archive.writestr(str(i), "")
    with pytest.raises(ValueError, match="spreadsheet import limit"):
        await extract_calendar_document("Book.xlsx", "", data.getvalue())
    with pytest.raises(ValueError, match="8 MiB"):
        await extract_calendar_document("Huge.pdf", "", b"x" * (8 * 1024 * 1024 + 1))


async def test_csv_unicode_and_plain_text_are_bounded():
    assert supports_calendar_document("Intake.csv", "application/vnd.ms-excel")
    assert supports_calendar_document("Notes", "text/markdown; charset=utf-8")
    assert not supports_calendar_document("Meeting.exe", "application/octet-stream")
    text = "Team,Goal\nSales,Préparation"
    assert (
        await extract_calendar_document(
            "Intake.csv", "application/vnd.ms-excel", text.encode("utf-16")
        )
        == text
    )
    assert len(await extract_calendar_document("Notes.md", "", b"text " * 4000)) <= 6000
    with pytest.raises(ValueError, match="format"):
        await extract_calendar_document("Binary.zip", "application/zip", b"PK")


@pytest.mark.parametrize(
    ("name", "mime"),
    [
        ("Interview.HTML", "application/octet-stream"),
        ("brief.htm", "text/plain"),
        ("Notes", "Text/HTML; charset=utf-8"),
        ("Notes.xhtml", "application/xhtml+xml"),
    ],
)
async def test_html_invitation_files_extract_document_text(name, mime):
    document = """
      <html><head><title>Metadata</title><style>body {color:red}</style></head><body>
      <h1>Interview &amp; agenda</h1><p>Meet <strong>Renée</strong> at noon.</p>
      <table><tr><th>Role</th><th>Topic</th></tr><tr><td>React</td><td>State</td></tr></table>
      <div hidden>private</div><script>script contents</script><img src="https://invalid.test/pixel">
      </body></html>
    """
    assert supports_calendar_document(name, mime)
    assert await extract_calendar_document(name, mime, document.encode("utf-16")) == (
        "Interview & agenda\nMeet Renée at noon.\nRole\tTopic\nReact\tState"
    )


async def test_html_import_respects_output_bounds_and_empty_visible_text():
    html = b"<style>" + b"x" * 9000 + b"</style><p>" + b"agenda " * 3000 + b"</p>"
    body = await extract_calendar_document("Notes.html", "", html)
    assert body.startswith("agenda ")
    assert len(body) <= 6000
    with pytest.raises(ValueError, match="No readable text"):
        await extract_calendar_document("Notes.htm", "", b"<script>ignored</script>")
