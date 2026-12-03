"""Extract bounded, read-only text from one invitation attachment in a disposable process."""

import asyncio
import io
import json
import os
import re
import sys
import zipfile
from collections.abc import Iterable
from datetime import date, datetime, time
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

MAX_BYTES = 8 * 1024 * 1024
MAX_CHARS = 6000
MAX_SHEETS = 8
MAX_ROWS = 250
MAX_COLUMNS = 40
MAX_PAGES = 25
_MIB = 1024 * 1024
_PARSER_MEMORY = 128 * _MIB
# The API runs in a 384 MiB container. Reserve space for its live requests and pipe buffers.
_API_HEADROOM = 48 * _MIB
_SLOTS = asyncio.Semaphore(1)
_SUFFIX = {
    ".html": "html",
    ".htm": "html",
    ".pdf": "pdf",
    ".xlsx": "xlsx",
    ".xlsm": "xlsx",
    ".xls": "xls",
    ".txt": "text",
    ".text": "text",
    ".md": "text",
    ".markdown": "text",
    ".csv": "text",
    ".tsv": "text",
}
_MIME = {
    "text/html": "html",
    "application/xhtml+xml": "html",
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
    "application/vnd.ms-excel": "xls",
    "text/plain": "text",
    "text/markdown": "text",
    "text/csv": "text",
    "text/tab-separated-values": "text",
    "application/csv": "text",
}


def _kind(name: str, mime_type: str) -> str | None:
    # CSV files are also commonly served as application/vnd.ms-excel.
    suffix = os.path.splitext(name.lower())[1]
    return _SUFFIX.get(suffix) or _MIME.get(mime_type.partition(";")[0].strip().lower())


def supports_calendar_document(name: str, mime_type: str) -> bool:
    return _kind(name, mime_type) is not None


class _DocumentError(ValueError):
    """A bounded, user-readable failure which can cross the child process boundary."""


def _parser_memory(cgroup: Path = Path("/sys/fs/cgroup")) -> int:
    for maximum, current in (
        ("memory.max", "memory.current"),
        ("memory/memory.limit_in_bytes", "memory/memory.usage_in_bytes"),
    ):
        try:
            capacity = int((cgroup / maximum).read_text())
            used = int((cgroup / current).read_text())
        except (OSError, ValueError):
            continue  # No container limit, or this host uses the other cgroup layout.
        available = capacity - used - _API_HEADROOM
        if available < 64 * _MIB:
            raise _DocumentError(
                "There is too little memory to import this file. Try again shortly."
            )
        return min(_PARSER_MEMORY, available)
    return _PARSER_MEMORY


def _limited(parts: Iterable[str], limit: int = MAX_CHARS) -> str:
    result: list[str] = []
    remaining = limit
    for part in parts:
        part = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", part).strip()
        if part:
            result.append(part[:remaining])
            remaining -= len(result[-1]) + 1
        if remaining <= 0:
            break
    return "\n".join(result).strip()


def _pdf(data: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        raise _DocumentError("Password-protected PDFs cannot be imported.")

    def pages() -> Iterable[str]:
        for page in reader.pages[:MAX_PAGES]:
            contents = page.get_contents()
            if contents is not None and len(contents.get_data()) > 4 * 1024 * 1024:
                raise _DocumentError("This PDF page is too large to read.")
            yield page.extract_text() or ""

    text = _limited(pages())
    if not text:
        raise _DocumentError("No readable text was found in this PDF. Scanned pages need OCR.")
    return text


def _workbook_archive(data: bytes) -> None:
    if data.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        raise _DocumentError("This workbook is password-protected or has the wrong file extension.")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        files = archive.infolist()
        if len(files) > 2048 or sum(item.file_size for item in files) > 48 * 1024 * 1024:
            raise _DocumentError("This workbook exceeds the spreadsheet import limit.")
        if any(item.file_size > 24 * 1024 * 1024 for item in files):
            raise _DocumentError("This workbook contains a sheet or resource too large to import.")
        if any(item.flag_bits & 1 for item in files):
            raise _DocumentError("Password-protected workbooks cannot be imported.")


def _row(values: Iterable[object]) -> str:
    cells: list[str] = []
    for value in values:
        if isinstance(value, datetime):
            text = value.isoformat(sep=" ")
        elif isinstance(value, (date, time)):
            text = value.isoformat()
        elif value is None:
            text = ""
        else:
            text = str(value)
        cells.append(" ".join(text[:512].split()))
    return "\t".join(cells).rstrip()


def _sheet_text(title: str, rows: Iterable[Iterable[object]], limit: int) -> str:
    body = _limited((_row(row) for row in rows), max(0, limit - len(title) - 2))
    return f"{title}\n{body}" if body else ""


def _xlsx(data: bytes) -> str:
    _workbook_archive(data)
    # Use defusedxml's parser and never load workbook links or macros.
    os.environ["OPENPYXL_LXML"] = "False"
    os.environ["OPENPYXL_DEFUSEDXML"] = "True"
    # The child reads Excel scalar cells. openpyxl's optional NumPy/BLAS runtime is unnecessary.
    sys.modules["numpy"] = None  # type: ignore[assignment]
    from openpyxl import load_workbook

    book = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
    try:
        sheets = [sheet for sheet in book.worksheets if sheet.sheet_state == "visible"][:MAX_SHEETS]
        budget = MAX_CHARS // max(len(sheets), 1)
        return _limited(
            _sheet_text(
                sheet.title,
                sheet.iter_rows(max_row=MAX_ROWS, max_col=MAX_COLUMNS, values_only=True),
                budget,
            )
            for sheet in sheets
        )
    finally:
        book.close()


def _xls(data: bytes) -> str:
    import xlrd
    from xlrd.biffh import XLRDError

    try:
        book = xlrd.open_workbook(
            file_contents=data, on_demand=True, ragged_rows=True, logfile=io.StringIO()
        )
    except XLRDError as error:
        if "encrypt" in str(error).lower():
            raise _DocumentError("Password-protected workbooks cannot be imported.") from None
        raise

    def values(sheet: Any, index: int) -> Iterable[object]:
        for column in range(min(sheet.row_len(index), MAX_COLUMNS)):
            cell = sheet.cell(index, column)
            if cell.ctype == xlrd.XL_CELL_DATE:
                yield xlrd.xldate_as_datetime(cell.value, book.datemode)
            elif cell.ctype == xlrd.XL_CELL_BOOLEAN:
                yield bool(cell.value)
            elif cell.ctype == xlrd.XL_CELL_ERROR:
                yield ""
            else:
                yield cell.value

    try:
        count = min(book.nsheets, MAX_SHEETS)
        sheets: list[str] = []
        for index in range(count):
            sheet = book.sheet_by_index(index)
            if not sheet.visibility:
                rows = (values(sheet, row) for row in range(min(sheet.nrows, MAX_ROWS)))
                sheets.append(_sheet_text(sheet.name, rows, MAX_CHARS // max(count, 1)))
            book.unload_sheet(index)
        return _limited(sheets)
    finally:
        book.release_resources()


def _decode_text(data: bytes) -> str:
    charset = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    try:
        text = data.decode(charset)
    except UnicodeDecodeError:
        # Excel can export CSV files using the machine's legacy Western encoding.
        text = data.decode("cp1252", errors="replace")
    if any(ord(char) < 32 and char not in "\r\n\t" for char in text[:8192]):
        raise _DocumentError("This attachment does not contain readable plain text.")
    return text


def _text(data: bytes) -> str:
    return _limited([_decode_text(data)[:MAX_CHARS]])


class _HtmlDocument(HTMLParser):
    """Read document text without rendering markup or resolving embedded resources."""

    _skip = frozenset(
        {"head", "script", "style", "template", "noscript", "iframe", "svg", "object"}
    )
    _blocks = frozenset(
        [
            "article",
            "aside",
            "blockquote",
            "div",
            "dl",
            "dt",
            "dd",
            "footer",
            "header",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "li",
            "main",
            "p",
            "pre",
            "section",
            "tr",
        ]
    )
    _void = frozenset(
        [
            "area",
            "base",
            "br",
            "col",
            "embed",
            "hr",
            "img",
            "input",
            "link",
            "meta",
            "param",
            "source",
            "track",
            "wbr",
        ]
    )

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.output = io.StringIO()
        self.hidden: list[str] = []
        self.separator = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.append(tag)
            return
        attributes = dict(attrs)
        if tag in self._skip or "hidden" in attributes or attributes.get("aria-hidden") == "true":
            if tag not in self._void:
                self.hidden.append(tag)
        elif tag in self._blocks or tag in {"br", "hr"}:
            self.separator = "\n"
        elif tag in {"th", "td"} and self.separator != "\n":
            self.separator = "\t"

    def handle_endtag(self, tag: str) -> None:
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
        elif tag in self._blocks:
            self.separator = "\n"

    def handle_data(self, data: str) -> None:
        remaining = MAX_CHARS - self.output.tell()
        if self.hidden or remaining <= 0:
            return
        words = " ".join(data.split())
        if words:
            if self.output.tell():
                separator = self.separator or (" " if data[0].isspace() else "")
                self.output.write(separator)
                remaining -= len(separator)
            self.output.write(words[:remaining])
            self.separator = ""
        if data and data[-1].isspace() and not self.separator:
            self.separator = " "


def _html(data: bytes) -> str:
    parser = _HtmlDocument()
    parser.feed(_decode_text(data))
    parser.close()
    return parser.output.getvalue().strip()


async def extract_calendar_document(name: str, mime_type: str, data: bytes) -> str:
    kind = _kind(name, mime_type)
    if not kind:
        raise ValueError("This attachment format cannot be imported.")
    if len(data) > MAX_BYTES:
        raise ValueError("This attachment exceeds the 8 MiB import limit.")
    if not data:
        raise ValueError("This attachment is empty.")
    async with _SLOTS:
        memory = _parser_memory() if sys.platform == "linux" else _PARSER_MEMORY
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-m",
            "copilot_core.calendar_document_text",
            kind,
            str(memory),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(15):
                output, _ = await process.communicate(data)
            if process.returncode or len(output) > MAX_CHARS * 12 + 256:
                raise ValueError("This attachment could not be read within the import limits.")
            result = json.loads(output)
            if "error" in result:
                raise ValueError(result["error"])
            return str(result["text"])
        except TimeoutError:
            raise ValueError("This attachment took too long to read.") from None
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()


if __name__ == "__main__":
    try:
        if sys.platform == "linux":
            import resource

            memory = min(_PARSER_MEMORY, int(sys.argv[2]))
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
            resource.setrlimit(resource.RLIMIT_CPU, (8, 10))
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if not raw or len(raw) > MAX_BYTES:
            raise _DocumentError("This attachment is empty or exceeds the 8 MiB import limit.")
        readers = {"pdf": _pdf, "xlsx": _xlsx, "xls": _xls, "text": _text, "html": _html}
        result_text = readers[sys.argv[1]](raw)
        if not result_text:
            raise _DocumentError("No readable text was found in this attachment.")
        answer = {"text": result_text}
    except _DocumentError as failure:
        answer = {"error": str(failure)}
    except MemoryError:
        answer = {"error": "This attachment exceeded the import memory limit."}
    except Exception:
        answer = {"error": "This attachment could not be read. Check the file format."}
    sys.stdout.write(json.dumps(answer))
