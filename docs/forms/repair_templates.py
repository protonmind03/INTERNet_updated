"""Repairs the fill-in templates of the PSU forms so a filled copy looks like the official file.

Reads backend/seed-templates/FM-AA-INT-XX.docx (version 1.0: the official files from
docs/drive-download-20261126T170424Z-1-001.zip with {{placeholders}} put in) and writes
docs/forms/v1.1/FM-AA-INT-XX.docx, to be uploaded as version 1.1 in the template library.

What it changes, and nothing else (checked by filling each form, converting it with Word and with
LibreOffice, and comparing both with Word's print of the official file):
1. Every filled-in value takes the type of the form's own words around it: Arial, the size
   of the form's text in the same paragraph (captions under 6 pt are not counted), or the
   form's main text size; never bold. Underline and italic stay as the form has them.
2. An empty value prints the blank line ("_____") it replaced in the official file, read from
   docs/ojt-processes: {{x}} becomes {{#x}}{{x}}{{/x}}{{^x}}_____{{/x}} (backend/src/templates/
   fields.ts reads that as the one field x).
3. Text boxes laid out "in a table cell" and positioned from the page or its margin are
   positioned from the cell instead (column / paragraph), with the same offsets. Word reads
   both the same way inside a cell; LibreOffice (Gotenberg, which makes the PDFs) needs the
   second, or it moves the box to the top of the page.
4. A text box holding filled-in values keeps its width and grows down to fit them.
5. Per form, where LibreOffice lays the official file out differently from Word (settings
   below the functions): boxes in cells made plain paragraphs (FLATTEN), boxes in the page's
   flow set to wrap: none plus the measured space Word leaves (UNWRAP, SPACE), rows kept
   whole (WHOLE), lines drawn as shapes shown only while empty (HIDE), names lifted off their
   signature line (RAISE).

Run: python docs/forms/repair_templates.py  (from the repository root; Python 3, no packages).
"""
import re
import sys
from glob import glob
import zipfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "backend" / "seed-templates"
OFFICIAL = ROOT / "docs" / "ojt-processes"
OUT = Path(__file__).resolve().parent / "v1.1"
FORMS = ["01", "02", "03", "13", "15", "17", "18", "19", "20"]

RUN = re.compile(r"<w:r(?:\s[^>]*)?>(?:(?!</w:r>).)*?</w:r>", re.S)
TEXT = re.compile(r"<w:t(?:\s[^>]*)?>([^<]*)</w:t>")
SIZE = re.compile(r'<w:sz w:val="(\d+)"/>')
LEAF_RUN = re.compile(r"<w:r(?:\s[^>]*)?>(?:(?!</w:r>|<w:r[ >]).)*</w:r>", re.S)
PARA = re.compile(r"<w:p(?:\s[^>]*)?>(?:(?!</w:p>).)*?</w:p>", re.S)


def run_text(run: str) -> str:
    return "".join(TEXT.findall(run))


def run_size(run: str):
    found = SIZE.search(run)
    return int(found.group(1)) if found else None


def main_size(xml: str) -> int:
    """The size most of the form's words are set in (half-points)."""
    sizes = Counter()
    for run in RUN.findall(xml):
        text = run_text(run)
        if "{{" in text or not re.search("[A-Za-z]", text):
            continue
        size = run_size(run)
        if size:
            sizes[size] += len(text)
    return sizes.most_common(1)[0][0] if sizes else 20


def value_props(old: str, size: int) -> str:
    """The run properties of a filled-in value: Arial at `size`, not bold, the form's underline/italic kept."""
    keep = []
    for tag in ("w:i", "w:iCs", "w:u", "w:caps", "w:vertAlign"):
        found = re.search(rf"<{tag}(?:\s[^>]*)?/>", old)
        if found:
            keep.append(found.group(0))
    return (
        '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>'
        + "".join(k for k in keep if not k.startswith("<w:i") and not k.startswith("<w:u"))
        + '<w:b w:val="0"/><w:bCs w:val="0"/>'
        + "".join(k for k in keep if k.startswith("<w:i"))
        + f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>'
        + "".join(k for k in keep if k.startswith("<w:u"))
        + "</w:rPr>"
    )


def fix_values(xml: str) -> str:
    base = main_size(xml)

    def paragraph(match: re.Match) -> str:
        para = match.group(0)
        if "{{" not in para:
            return para
        runs = RUN.findall(para)
        context = [run_size(r) for r in runs if "{{" not in run_text(r) and re.search("[A-Za-z]", run_text(r))]
        context = [s for s in context if s and s >= 12]
        size = Counter(context).most_common(1)[0][0] if context else base

        def run(rm: re.Match) -> str:
            r = rm.group(0)
            if not re.search(r"\{\{[^#/][^}]*\}\}", run_text(r)):
                return r
            props = re.search(r"<w:rPr>.*?</w:rPr>", r, re.S)
            new = value_props(props.group(0) if props else "", size)
            return r.replace(props.group(0), new, 1) if props else re.sub(r"(<w:r(?:\s[^>]*)?>)", r"\1" + new, r, count=1)

        return RUN.sub(run, para)

    # A text box's paragraphs sit inside the paragraph that anchors it: those first, inside each box.
    xml = re.sub(
        r"(<w:txbxContent>)(.*?)(</w:txbxContent>)",
        lambda m: m.group(1) + PARA.sub(paragraph, m.group(2)) + m.group(3),
        xml,
        flags=re.S,
    )

    # Then the body's paragraphs that anchor no box (a non-greedy match stops at a box's own
    # first paragraph, so paragraphs holding a box are skipped as a whole).
    def body(match: re.Match) -> str:
        para = match.group(0)
        if any(tag in para for tag in ("<w:txbxContent>", "<w:drawing>", "<w:pict>", "<mc:AlternateContent>")):
            return para
        return paragraph(match)

    out, last = [], 0
    for box in re.finditer(r"<mc:AlternateContent>.*?</mc:AlternateContent>|<w:drawing>.*?</w:drawing>|<w:pict>.*?</w:pict>", xml, re.S):
        out.append(PARA.sub(body, xml[last : box.start()]) if "<w:p" in xml[last : box.start()] else xml[last : box.start()])
        out.append(box.group(0))
        last = box.end()
    out.append(PARA.sub(body, xml[last:]))
    xml = "".join(out)

    # Last, values in a paragraph that also holds a drawing (skipped above): each such run on its own.
    def leaf(rm: re.Match) -> str:
        r = rm.group(0)
        if not re.search(r"\{\{[^#/^][^}]*\}\}", run_text(r)) or '<w:b w:val="0"/>' in r:
            return r
        own = run_size(r)
        props = re.search(r"<w:rPr>.*?</w:rPr>", r, re.S)
        new = value_props(props.group(0) if props else "", own if own and own >= 12 else base)
        return r.replace(props.group(0), new, 1) if props else re.sub(r"(<w:r(?:\s[^>]*)?>)", r"\1" + new, r, count=1)

    return LEAF_RUN.sub(leaf, xml)


# A paragraph that holds no other paragraph (a text box's paragraphs are their own).
LEAF = re.compile(r'<w:p\b[^>]*?w14:paraId="(\w+)"[^>]*>((?:(?!<w:p[ >]).)*?)</w:p>', re.S)
TAG = re.compile(r"\{\{[^}]*\}\}")


def official_blanks(code: str, xml: str) -> dict:
    """For each placeholder (by paragraph), the "_____" line it replaced in the official file, if any."""
    official = zipfile.ZipFile(glob(str(OFFICIAL / f"{code} *.docx"))[0]).read("word/document.xml").decode("utf-8")
    texts = {m.group(1): "".join(TEXT.findall(m.group(2))) for m in LEAF.finditer(official)}
    blanks = {}
    for m in LEAF.finditer(xml):
        text = "".join(TEXT.findall(m.group(2)))
        if "{{" not in text or m.group(1) not in texts:
            continue
        parts = TAG.split(text)
        pattern = "(.*?)".join(re.sub(r"\\ ", r"\\s*", re.escape(part.strip())) for part in parts)
        found = re.fullmatch(r"\s*" + pattern + r"\s*", texts[m.group(1)], re.S)
        if not found:
            continue
        for i, tag in enumerate(TAG.findall(text)):
            line = found.group(i + 1).strip()
            if re.fullmatch(r"_+(?:, *_+)?", line):
                blanks.setdefault(m.group(1), {})[tag] = line
    return blanks


def keep_blanks(code: str, xml: str) -> str:
    """An empty value prints the form's own blank line: {{x}} -> {{#x}}{{x}}{{/x}}{{^x}}_____{{/x}}."""
    blanks = official_blanks(code, xml)

    def paragraph(m: re.Match) -> str:
        lines = blanks.get(m.group(1))
        if not lines:
            return m.group(0)
        body = m.group(0)
        for tag, line in lines.items():
            name = tag[2:-2].strip()
            body = body.replace(tag, "{{#%s}}%s{{/%s}}{{^%s}}%s{{/%s}}" % (name, tag, name, name, line, name), 1)
        return body

    return LEAF.sub(paragraph, xml)


def fix_anchors(xml: str) -> str:
    """Text boxes in a cell, positioned from the page or margin: positioned from the cell (same offsets)."""

    def in_cell(at: int) -> bool:
        before = xml[:at]
        return len(re.findall(r"<w:tc[ >]", before)) > before.count("</w:tc>")

    def box(match: re.Match) -> str:
        b = match.group(0)
        # Only a box that really sits in a cell: one in the page's flow keeps its page position.
        if 'layoutInCell="1"' not in b or not in_cell(match.start()):
            return b
        b = re.sub(r'<wp:positionH relativeFrom="(?:page|margin|leftMargin|rightMargin|insideMargin|outsideMargin)">', '<wp:positionH relativeFrom="column">', b)
        b = re.sub(r'<wp:positionV relativeFrom="(?:page|margin|topMargin|bottomMargin|insideMargin|outsideMargin)">', '<wp:positionV relativeFrom="paragraph">', b)
        # The VML copy Word keeps for old readers: the same change in its style attribute.
        for axis in ("horizontal", "vertical"):
            for frm in ("page", "margin"):
                b = b.replace(f"mso-position-{axis}-relative:{frm}", f"mso-position-{axis}-relative:text")
        return b

    return re.sub(r"<mc:AlternateContent>.*?</mc:AlternateContent>|<wp:anchor\b.*?</wp:anchor>", box, xml, flags=re.S)


def run_start(xml: str, at: int) -> int:
    """Where the run that holds position `at` starts (<w:r> or <w:r ...>, not <w:rPr>)."""
    return max(xml.rfind("<w:r>", 0, at), xml.rfind("<w:r ", 0, at))


def para_start(xml: str, at: int) -> int:
    return max(xml.rfind("<w:p>", 0, at), xml.rfind("<w:p ", 0, at))


def flatten_cell_boxes(xml: str, which: dict) -> str:
    """A text box in a table cell becomes plain paragraphs in that cell (LibreOffice cannot place
    a box that hangs above or below its own paragraph in a cell; it moves it or grows the row).
    `which` maps words in the box ("" for any) to where its lines go: "before" the paragraph
    that held it (a box drawn above its paragraph) or "after" it (a box hanging below). The lines
    keep the box's left edge, and centred lines its middle."""
    boxes = [m for m in re.finditer(r"<mc:AlternateContent>.*?</mc:AlternateContent>", xml, re.S) if "<w:txbxContent>" in m.group(0)]
    for m in reversed(boxes):
        box = m.group(0)
        before = xml[: m.start()]
        if len(re.findall(r"<w:tc[ >]", before)) <= before.count("</w:tc>"):
            continue
        content = re.search(r"<w:txbxContent>(.*?)</w:txbxContent>", box, re.S).group(1)
        words = "".join(TEXT.findall(content))
        place = next((where for key, where in which.items() if key in words), None)
        if place is None:
            continue
        offset = re.search(r'<wp:positionH relativeFrom="column"><wp:posOffset>(-?\d+)<', box)
        if offset:
            width = int(re.search(r'<wp:extent cx="(\d+)"', box).group(1))
            cell = int(re.findall(r'<w:tcW w:w="(\d+)"', before)[-1])
            inset = lambda name: int((re.search(name + r'="(\d+)"', box) or re.search(r"()", "")).group(1) or 91440)
            left = round((int(offset.group(1)) + inset("lIns")) / 635)
            middle = round((int(offset.group(1)) + width / 2) / 635)
            # Centred lines: centred on the box's middle, as wide as the cell allows (a long line of
            # underscores must not wrap).
            content = indent_flat(content, left, max(0, 2 * middle - cell), max(0, cell - 2 * middle))
        r0 = run_start(xml, m.start())
        r1 = xml.index("</w:r>", m.end()) + len("</w:r>")
        p0 = para_start(xml, r0)
        if place == "before":
            xml = xml[:p0] + content + xml[p0:r0] + xml[r1:]
        else:
            down = re.search(r'<wp:positionV relativeFrom="paragraph"><wp:posOffset>(-?\d+)<', box)
            gap = max(0, round((int(down.group(1)) + inset("tIns")) / 635) - 240) if down else 0
            if gap:
                content = space_before(content, re.search(r'w14:paraId="(\w+)"', content).group(1), gap)
            p1 = xml.index("</w:p>", r1) + len("</w:p>")
            xml = xml[:r0] + xml[r1:p1] + content + xml[p1:]
    return xml


def autofit_boxes(xml: str) -> str:
    """A text box that holds filled-in values keeps its width and grows down to fit them, instead of cutting them off."""

    def box(m: re.Match) -> str:
        b = m.group(0)
        if "{{" not in b:
            return b
        # Fixed width (LibreOffice widens an unwrapped box from its middle), height grows to fit.
        b = re.sub(r'(<wps:bodyPr\b[^>]*?)wrap="none"', r'\1wrap="square"', b)
        return b.replace("<a:noAutofit/>", "<a:spAutoFit/>")

    return re.sub(r"<wps:wsp>.*?</wps:wsp>", box, xml, flags=re.S)


def unwrap_boxes(xml: str, every: bool) -> str:
    """Boxes in the page's flow stand apart from the text (wrap: none): Word and LibreOffice flow
    text around a box differently, so the form's text would start at different heights. Only the
    title box (PANGASINAN STATE UNIVERSITY), or every box with `every`. Cell boxes are left alone."""

    def box(m: re.Match) -> str:
        b = m.group(0)
        before = xml[: m.start()]
        if len(re.findall(r"<w:tc[ >]", before)) > before.count("</w:tc>"):
            return b
        if not every and "PANGASINAN STATE UNIVERSITY" not in b:
            return b
        b = re.sub(r"<wp:wrapTight\b.*?</wp:wrapTight>|<wp:wrapThrough\b.*?</wp:wrapThrough>", "<wp:wrapNone/>", b, flags=re.S)
        return re.sub(r"<wp:wrap(?:Square|TopAndBottom|Tight|Through)\b[^>]*/>", "<wp:wrapNone/>", b)

    return re.sub(r"<wp:anchor\b.*?</wp:anchor>", box, xml, flags=re.S)


def space_before(xml: str, para_id: str, twips: int) -> str:
    """Adds space above one paragraph (by its paraId), to put the text back where Word has it."""
    m = re.search(r'<w:p\b[^>]*w14:paraId="%s"[^>]*>(<w:pPr>.*?</w:pPr>)?' % para_id, xml, re.S)
    if not m:
        sys.exit(f"paragraph {para_id} not found")
    head = m.group(0)
    if m.group(1) is None:
        new = head + f'<w:pPr><w:spacing w:before="{twips}"/></w:pPr>'
    elif "<w:spacing " in m.group(1):
        had = re.search(r'\sw:before="(\d+)"', m.group(1))
        twips += int(had.group(1)) if had else 0
        ppr = re.sub(r'\sw:before="\d+"', "", m.group(1))
        ppr = ppr.replace("<w:spacing ", f'<w:spacing w:before="{twips}" ', 1)
        new = head.replace(m.group(1), ppr)
    else:
        spot = re.search(r"<w:(?:ind|contextualSpacing|mirrorIndents|suppressOverlap|jc|textDirection|textAlignment|textboxTightWrap|outlineLvl|divId|cnfStyle|rPr|sectPr|pPrChange)\b|</w:pPr>", m.group(1))
        ppr = m.group(1)[: spot.start()] + f'<w:spacing w:before="{twips}"/>' + m.group(1)[spot.start():]
        new = head.replace(m.group(1), ppr)
    return xml[: m.start()] + new + xml[m.end():]


def indent_flat(paras: str, left: int, centre_left: int, centre_right: int) -> str:
    """Lines from a box keep its place: left-aligned ones its left edge, centred ones its middle."""

    def para(m: re.Match) -> str:
        p = m.group(0)
        if re.search(r'<w:jc w:val="(?:right|end)"/>', p):
            return p
        centred = re.search(r'<w:jc w:val="center"/>', p)
        ind = f'<w:ind w:left="{centre_left}" w:right="{centre_right}"/>' if centred else f'<w:ind w:left="{left}"/>'
        if "<w:pPr>" not in p:
            return re.sub(r"(<w:p\b[^>]*>)", r"\1<w:pPr>" + ind + "</w:pPr>", p, count=1)
        ppr = re.search(r"<w:pPr>.*?</w:pPr>", p, re.S).group(0)
        cleaned = re.sub(r"<w:ind\b[^>]*/>", "", ppr)
        spot = re.search(r"<w:(?:contextualSpacing|mirrorIndents|suppressOverlap|jc|textDirection|textAlignment|textboxTightWrap|outlineLvl|divId|cnfStyle|rPr|sectPr|pPrChange)\b|</w:pPr>", cleaned)
        return p.replace(ppr, cleaned[: spot.start()] + ind + cleaned[spot.start():], 1)

    return re.sub(r"<w:p\b[^>]*>.*?</w:p>", para, paras, flags=re.S)


def raise_name(xml: str, para_id: str, twips: int = 80) -> str:
    """A name printed in a signature box sits on the box's line: the name goes up by `twips`,
    its caption stays (space after the name, box moved up as much)."""
    at = xml.find(f'w14:paraId="{para_id}"')
    a = xml.rfind("<wp:anchor ", 0, at)
    off = re.compile(r'(<wp:positionV relativeFrom="\w+"><wp:posOffset>)(-?\d+)(</wp:posOffset>)')
    m = off.search(xml, a)
    xml = xml[: m.start()] + m.group(1) + str(int(m.group(2)) - twips * 635) + m.group(3) + xml[m.end():]
    at = xml.find(f'w14:paraId="{para_id}"')
    end = xml.find("</w:pPr>", at)
    ppr = xml[at:end]
    ppr = re.sub(r'(<w:spacing\b[^>]*?)w:after="\d+"', r'\1w:after="%d"' % twips, ppr) if "w:after=" in ppr else ppr.replace("<w:spacing ", f'<w:spacing w:after="{twips}" ', 1)
    return xml[:at] + ppr + xml[end:]


def hide_line(xml: str, para_id: str, tag: str) -> str:
    """A blank drawn as a line (a shape in the paragraph) shows only while the value is empty;
    a filled value is underlined instead, so the line never runs through it."""
    at = xml.find(f'w14:paraId="{para_id}"')
    end = xml.find("</w:p>", xml.find("</mc:AlternateContent>", at))
    para = xml[at:end]
    box = re.search(r"<mc:AlternateContent>.*?</mc:AlternateContent>", para, re.S)
    r0 = run_start(para, box.start())
    r1 = para.index("</w:r>", box.end()) + len("</w:r>")
    para = para[:r0] + "<w:r><w:t>{{^%s}}</w:t></w:r>" % tag + para[r0:r1] + "<w:r><w:t>{{/%s}}</w:t></w:r>" % tag + para[r1:]
    value = re.search(r"<w:r(?:\s[^>]*)?><w:rPr>((?:(?!</w:rPr>).)*)</w:rPr><w:t[^>]*>\{\{%s\}\}" % re.escape(tag), para, re.S)
    if "<w:u " not in value.group(1):
        para = para[: value.end(1)] + '<w:u w:val="single"/>' + para[value.end(1):]
    return xml[:at] + para + xml[end:]


def whole_rows(xml: str, words: str) -> str:
    """Table rows holding `words` are never split across two pages (LibreOffice would start one
    at the foot of a page where Word moves it whole to the next)."""

    def row(m: re.Match) -> str:
        r = m.group(0)
        if words not in "".join(TEXT.findall(r)) or "<w:cantSplit/>" in r:
            return r
        if "<w:trPr>" in r:
            return r.replace("<w:trPr>", "<w:trPr><w:cantSplit/>", 1)
        return re.sub(r"(<w:tr\b[^>]*>(?:<w:tblPrEx>.*?</w:tblPrEx>)?)", r"\1<w:trPr><w:cantSplit/></w:trPr>", r, count=1, flags=re.S)

    return re.sub(r"<w:tr\b[^>]*>(?:(?!<w:tr[ >]).)*?</w:tr>", row, xml, flags=re.S)


# Per form: (old, new) replacements on document.xml, after the general fixes. Each must match once.
FIXES: dict = {}
# In-cell text boxes made plain paragraphs (words in the box, "" for any: lines "before"/"after" its paragraph).
FLATTEN = {"13": {"": "before"}, "01": {"Campus Executive Director": "after"}}
# Forms whose title box (or, "all", every box) in the page's flow gets wrap: none.
UNWRAP = {"03": "title", "15": "all", "18": "all"}
# Rows kept whole on one page (words in the row).
WHOLE = {"19": "Dates of Coverage"}
# Blanks drawn as a line: shown only while the value is empty (paraId: tag).
HIDE = {"15": {"0A3BBA13": "student.course", "305E24C0": "student.major"}}
# Names that sit on their signature line in a box (paraId of the name's paragraph).
RAISE = {"15": ["6820FC2F", "2568CF5C"]}
# Space above a paragraph (paraId: twips), measured against Word's layout of the official file.
SPACE = {"03": {"01EE5CD3": 1200}, "15": {"3A131C91": 980}, "18": {"7450704D": 2440}}


def repair(code: str) -> None:
    source = SOURCE / f"FM-AA-INT-{code}.docx"
    target = OUT / f"FM-AA-INT-{code}.docx"
    with zipfile.ZipFile(source) as zin:
        xml = zin.read("word/document.xml").decode("utf-8")
        xml = keep_blanks(code, autofit_boxes(fix_anchors(fix_values(xml))))
        if code in FLATTEN:
            xml = flatten_cell_boxes(xml, FLATTEN[code])
        if code in WHOLE:
            xml = whole_rows(xml, WHOLE[code])
        if code in UNWRAP:
            xml = unwrap_boxes(xml, UNWRAP[code] == "all")
        for para_id, tag in HIDE.get(code, {}).items():
            xml = hide_line(xml, para_id, tag)
        for para_id in RAISE.get(code, []):
            xml = raise_name(xml, para_id, 200)
        for para_id, twips in SPACE.get(code, {}).items():
            xml = space_before(xml, para_id, twips)
        for old, new in FIXES.get(code, []):
            if xml.count(old) != 1:
                sys.exit(f"FM-AA-INT-{code}: fix not found once: {old[:80]}")
            xml = xml.replace(old, new)
        target.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                data = xml.encode("utf-8") if item.filename == "word/document.xml" else zin.read(item.filename)
                zout.writestr(item, data)
    print(f"FM-AA-INT-{code}: written")


if __name__ == "__main__":
    for form in sys.argv[1:] or FORMS:
        repair(form)
