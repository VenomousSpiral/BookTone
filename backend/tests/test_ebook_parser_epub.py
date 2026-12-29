"""Regression tests for EPUB parsing through ebooklib's NCX handling.

ebooklib 0.18 hard-codes one NCX namespace (z3986) in _parse_ncx, but
real NCX files may use the spec's z3998 namespace. A mismatch makes
navMap lookup return None and _parse_ncx crash with
AttributeError: 'NoneType' object has no attribute 'getchildren',
which broke pre-parsing of e.g. "Gosick - RED.epub". EbookParser._read_epub
must handle both namespaces (and skip NCX when an EPUB3 nav exists).
"""
import os
import sys
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.services.ebook_parser import EbookParser
from ebooklib import epub

from pathlib import Path


def _make_epub(path: Path, ncx_ns: str, with_nav: bool = False) -> None:
    ncx = f'''<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="{ncx_ns}" version="2005-1">
  <head><meta name="dtb:uid" content="test-1"/></head>
  <docTitle><text>Test Book</text></docTitle>
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Chapter 1</text></navLabel>
      <content src="chapter1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>'''
    nav = '''<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Test Book</title></head>
<body><nav epub:type="toc"><ol><li><a href="chapter1.xhtml">Chapter 1</a></li></ol></nav></body>
</html>'''
    manifest = '''<item id="ncx" href="nav.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>'''
    if with_nav:
        manifest += '\n    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
    opf = f'''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Test Book</dc:title><dc:creator>Author</dc:creator>
    <dc:identifier id="uid">test-1</dc:identifier><dc:language>en</dc:language>
  </metadata>
  <manifest>{manifest}</manifest>
  <spine toc="ncx"><itemref idref="ch1"/></spine>
</package>'''
    html = '''<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter 1</title></head>
<body><h1>Chapter 1</h1><p>Hello world. This is the chapter text.</p></body></html>'''
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("mimetype", "application/epub+zip", zipfile.ZIP_STORED)
        z.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0"?><container version="1.0" '
            'xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile media-type="application/oebps-package+xml" '
            'full-path="content.opf"/></rootfiles></container>',
        )
        z.writestr("content.opf", opf)
        z.writestr("nav.ncx", ncx)
        z.writestr("chapter1.xhtml", html)
        if with_nav:
            z.writestr("nav.xhtml", nav)


class TestEpubNcxNamespaces:
    def test_z3998_ncx_epub2_only(self, tmp_path):
        # No nav.xhtml: ignore_ncx cannot skip NCX, so the alternate
        # namespace retry is what makes this parse.
        path = tmp_path / "z3998.epub"
        _make_epub(path, "http://www.daisy.org/z3998/2005/ncx/")
        chunks = EbookParser().parse_ebook(path)
        assert len(chunks) == 1
        assert "Hello world" in chunks[0]["text"]

    def test_z3986_ncx_epub2_only(self, tmp_path):
        path = tmp_path / "z3986.epub"
        _make_epub(path, "http://www.daisy.org/z3986/2005/ncx/")
        chunks = EbookParser().parse_ebook(path)
        assert len(chunks) == 1
        assert "Hello world" in chunks[0]["text"]

    def test_z3998_ncx_with_epub3_nav(self, tmp_path):
        # nav.xhtml present: ignore_ncx path should skip the bad NCX.
        path = tmp_path / "nav.epub"
        _make_epub(path, "http://www.daisy.org/z3998/2005/ncx/", with_nav=True)
        chunks = EbookParser().parse_ebook(path)
        # nav.xhtml is itself an ITEM_DOCUMENT, so it yields an extra chunk
        assert any("Hello world" in c["text"] for c in chunks)

    def test_namespace_restored_after_fallback(self, tmp_path):
        before = epub.NAMESPACES["DAISY"]
        path = tmp_path / "z3998.epub"
        _make_epub(path, "http://www.daisy.org/z3998/2005/ncx/")
        EbookParser().parse_ebook(path)
        assert epub.NAMESPACES["DAISY"] == before
