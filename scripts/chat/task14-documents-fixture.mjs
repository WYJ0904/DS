import { crc32, deflateRawSync } from "node:zlib";

export function fixtureOfficeZip(parts, mismatchedLength = false) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries({ "[Content_Types].xml": "<Types/>", ...parts })) {
    const path = Buffer.from(name);
    const payload = Buffer.from(text);
    const compressed = deflateRawSync(payload);
    const checksum = crc32(payload);
    const size = mismatchedLength && name === "word/document.xml" ? 1 : payload.length;
    const member = Buffer.alloc(30);
    member.writeUInt32LE(0x04034b50, 0);
    member.writeUInt16LE(20, 4);
    member.writeUInt16LE(8, 8);
    member.writeUInt32LE(checksum, 14);
    member.writeUInt32LE(compressed.length, 18);
    member.writeUInt32LE(size, 22);
    member.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(path.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(member, path, compressed);
    central.push(entry, path);
    offset += member.length + path.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(central.length / 2, 8);
  footer.writeUInt16LE(central.length / 2, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, footer]);
}

const word = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
  <w:p><w:r><w:t>Batch Willow</w:t><w:br w:type="page"/><w:t>Word reference 6417</w:t></w:r></w:p>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>East</w:t></w:r></w:p></w:tc>
  <w:tc><w:p><w:r><w:t>264</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body></w:document>`;
const relationships = (type, ...targets) => "<Relationships>" + targets.map(([id, path]) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${path}"/>`)
  .join("") + "</Relationships>";

function slide(value) {
  return `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}

export function fixturePdf(pages = ["PDF first page 1739", "PDF second page 8241"]) {
  const content = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count " + pages.length + " /Kids [" + pages.map((_, index) => (4 + index * 2) + " 0 R").join(" ") + "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const value of pages) {
    content.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents "
      + (content.length + 2) + " 0 R >>");
    const commands = value ? "BT /F1 12 Tf 20 120 Td (" + value + ") Tj ET" : "0 0 40 40 re f";
    content.push("<< /Length " + commands.length + " >>\nstream\n" + commands + "\nendstream");
  }
  let document = "%PDF-1.4\n";
  const entries = ["0000000000 65535 f \n"];
  for (const [index, data] of content.entries()) {
    entries.push(String(document.length).padStart(10, "0") + " 00000 n \n");
    document += (index + 1) + " 0 obj\n" + data + "\nendobj\n";
  }
  return Buffer.from(document + "xref\n0 " + entries.length + "\n" + entries.join("") +
    "trailer\n<< /Size " + entries.length + " /Root 1 0 R >>\nstartxref\n" + document.length + "\n%%EOF\n");
}

export function proDocumentFixtures() {
  return [
    { format: "pdf", name: "receipt.pdf", mimeType: "application/pdf", buffer: fixturePdf(),
      match: ["第 1 页", "PDF first page 1739", "第 2 页", "PDF second page 8241"], answer: "8241" },
    { format: "docx", name: "contract.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: fixtureOfficeZip({ "word/document.xml": word }),
      match: ["Batch Willow", "[显式分页]", "Word reference 6417", '表格行 ["East","264"]'], answer: "6417" },
    { format: "xlsx", name: "accounts.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: fixtureOfficeZip({
        "xl/workbook.xml": '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Q4 West" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": relationships("worksheet", ["rId1", "/xl/worksheets/sheet1.xml"]),
        "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="5"><c r="A5" t="s"><v>0</v></c><c r="C5"><f>1+1</f><v>6027</v></c></row></sheetData></worksheet>',
        "xl/sharedStrings.xml": "<sst><si><t>West-5</t></si></sst>",
      }), match: ["工作表 Q4 West", '第 5 行 ["West-5","","6027"]'], answer: "6027" },
    { format: "pptx", name: "slides.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      buffer: fixtureOfficeZip({
        "ppt/presentation.xml": '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels": relationships("slide", ["rId1", "slides/slide9.xml"], ["rId2", "slides/slide1.xml"]),
        "ppt/slides/slide9.xml": slide("First slide 7034"),
        "ppt/slides/slide1.xml": slide("Second slide 5938"),
      }), match: ["幻灯片 1\nFirst slide 7034", "幻灯片 2\nSecond slide 5938"], answer: "5938" },
  ];
}
