import { crc32 } from "node:zlib";

/**
 * The Excel files the runner uploads, built here as uncompressed ZIPs so
 * they are the same bytes every run and need no library.
 *
 * `officeFile` is the Office-conversion case's (SCRUM-455, DR7): a minimal
 * .xlsx with one sheet holding one cell, the smallest file Drive stores as
 * an Excel file and converts to a Google Sheet. `coverageWorkbook` is the
 * coverage case's (DR8): three tabs, the third hidden, and 30 columns on the
 * first, so a read of A1:Z1000 leaves tabs and columns out.
 */

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

const PARTS: Array<[string, string]> = [
  [
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      "</Types>",
  ],
  [
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>",
  ],
  [
    "xl/workbook.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
      "</workbook>",
  ],
  [
    "xl/_rels/workbook.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      "</Relationships>",
  ],
  [
    "xl/worksheets/sheet1.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>converted</t></is></c></row></sheetData>' +
      "</worksheet>",
  ],
];

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** The file's bytes and base64. */
export function officeFile(): { bytes: Buffer; base64: string } {
  return storedZip(PARTS);
}

/** A column's letters: 1 is A, 26 is Z, 30 is AD. */
function columnLetters(n: number): string {
  let letters = "";
  for (let rest = n; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}

/** One worksheet whose row 1 holds `columns` text cells. */
function worksheet(columns: number, label: string): string {
  const last = columnLetters(columns);
  const cells = Array.from({ length: columns }, (_, i) => {
    const ref = `${columnLetters(i + 1)}1`;
    return `<c r="${ref}" t="inlineStr"><is><t>${label} ${ref}</t></is></c>`;
  }).join("");
  return `${XML}<worksheet xmlns="${MAIN_NS}"><dimension ref="A1:${last}1"/><sheetData><row r="1">${cells}</row></sheetData></worksheet>`;
}

/** The tabs of the coverage workbook, in order: the first is the one a read
 * of A1:Z1000 returns, 30 columns wide; the third is hidden. */
const COVERAGE_TABS = [
  { name: "Wide", columns: 30, hidden: false },
  { name: "Second", columns: 1, hidden: false },
  { name: "HiddenThird", columns: 1, hidden: true },
];

/** The coverage case's workbook (DR8): bytes and base64. */
export function coverageWorkbook(): { bytes: Buffer; base64: string } {
  const sheetType = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
  const worksheetRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
  const n = COVERAGE_TABS.map((_, i) => i + 1);
  return storedZip([
    [
      "[Content_Types].xml",
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        n.map((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="${sheetType}"/>`).join("") +
        "</Types>",
    ],
    [
      "_rels/.rels",
      `${XML}<Relationships xmlns="${RELS_NS}">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        "</Relationships>",
    ],
    [
      "xl/workbook.xml",
      `${XML}<workbook xmlns="${MAIN_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
        COVERAGE_TABS.map(
          (tab, i) => `<sheet name="${tab.name}" sheetId="${i + 1}"${tab.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`
        ).join("") +
        "</sheets></workbook>",
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `${XML}<Relationships xmlns="${RELS_NS}">` +
        n.map((i) => `<Relationship Id="rId${i}" Type="${worksheetRel}" Target="worksheets/sheet${i}.xml"/>`).join("") +
        "</Relationships>",
    ],
    ...COVERAGE_TABS.map((tab, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, worksheet(tab.columns, tab.name)]),
  ]);
}

/** A ZIP of `parts` with stored (uncompressed) entries and a zero
 * timestamp, so nothing in it varies between runs. */
function storedZip(parts: ReadonlyArray<[string, string]>): { bytes: Buffer; base64: string } {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const data = Buffer.from(text, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0, 10); // time and date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...locals, ...centrals, end]);
  return { bytes, base64: bytes.toString("base64") };
}
