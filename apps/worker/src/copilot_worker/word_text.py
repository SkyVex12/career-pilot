"""Text from the main body of a Word document, read inside the isolated parser."""

import io
import xml.etree.ElementTree as ET
from zipfile import ZipFile

from copilot_core.document_limits import DOC_TYPE

_WORD_NAMESPACES = (
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
)
_OFFICE_RELATIONSHIPS = {
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
}


class _WordXmlTreeBuilder(ET.TreeBuilder):
    def doctype(self, name: str, pubid: str | None, system: str | None) -> None:
        raise ValueError("Word document parts cannot contain a DTD")


def _xml_part(archive: ZipFile, name: str, limit: int) -> ET.Element:
    info = archive.getinfo(name)
    if info.file_size > limit:
        raise ValueError("Word document part exceeds the reading limit")
    # Only the package relationships and its main body are needed. Images, macros,
    # embedded documents and external references are never opened.
    with archive.open(info) as stream:
        return ET.parse(stream, parser=ET.XMLParser(target=_WordXmlTreeBuilder())).getroot()


def word_text(raw: bytes, content_type: str, max_chars: int) -> str:
    if content_type == DOC_TYPE:
        from legacy_doc import extract_text  # pyright: ignore[reportMissingTypeStubs]

        return extract_text(raw).text[:max_chars].strip()

    with ZipFile(io.BytesIO(raw)) as archive:
        relationships = _xml_part(archive, "_rels/.rels", 128 * 1024)
        targets = [
            rel.attrib["Target"]
            for rel in relationships
            if rel.get("Type") in _OFFICE_RELATIONSHIPS
            and rel.get("TargetMode", "Internal") == "Internal"
        ]
        if len(targets) != 1:
            return ""
        document = _xml_part(archive, targets[0].lstrip("/"), 12 * 1024 * 1024)
    for namespace in _WORD_NAMESPACES:
        word = f"{{{namespace}}}"
        if document.tag == word + "document":
            break
    else:
        return ""
    body = document.find(word + "body")
    if body is None:
        return ""
    separators = {word + "p": "\n", word + "tab": "\t", word + "br": "\n", word + "cr": "\n"}
    output = io.StringIO()
    for element in body.iter():
        part = (element.text or "") if element.tag == word + "t" else separators.get(element.tag)
        if part:
            output.write(part[: max_chars - output.tell()])
            if output.tell() >= max_chars:
                break
    return output.getvalue().strip()
