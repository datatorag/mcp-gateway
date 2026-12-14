import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { coverageWorkbook, officeFile } from "./office-file";
import { pdfFile } from "./content-file";

/** The entries of a ZIP of stored (uncompressed) entries, read from the
 * local headers, each checked against its CRC. */
function storedEntries(bytes: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let at = 0;
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    expect(bytes.readUInt16LE(at + 8), "stored, not compressed").toBe(0);
    const crc = bytes.readUInt32LE(at + 14);
    const size = bytes.readUInt32LE(at + 18);
    const nameLength = bytes.readUInt16LE(at + 26);
    const name = bytes.subarray(at + 30, at + 30 + nameLength).toString("utf8");
    const data = bytes.subarray(at + 30 + nameLength, at + 30 + nameLength + size);
    expect(crc32(data), name).toBe(crc);
    entries.set(name, data.toString("utf8"));
    at += 30 + nameLength + size;
  }
  expect(bytes.readUInt32LE(at), "the central directory follows the entries").toBe(0x02014b50);
  return entries;
}

describe("officeFile, DR7's Excel fixture", () => {
  it("is the same bytes it always was, so DR7's standing fixture still matches", () => {
    expect(createHash("sha256").update(officeFile().bytes).digest("hex")).toBe(
      "168dcb0e75eee4d95825402bce04615cca8225f54dc337f82181d3d797319fdc"
    );
  });
});

describe("coverageWorkbook, DR8's Excel file", () => {
  const entries = storedEntries(coverageWorkbook().bytes);

  it("has three tabs, the third hidden", () => {
    const workbook = entries.get("xl/workbook.xml") ?? "";
    const sheets = [...workbook.matchAll(/<sheet [^>]*\/>/g)].map((m) => m[0]);
    expect(sheets).toHaveLength(3);
    expect(sheets[0]).not.toContain("hidden");
    expect(sheets[1]).not.toContain("hidden");
    expect(sheets[2]).toContain('state="hidden"');
    for (const n of [1, 2, 3]) expect(entries.has(`xl/worksheets/sheet${n}.xml`), `sheet${n}`).toBe(true);
    expect((entries.get("[Content_Types].xml") ?? "").match(/worksheet\+xml/g)).toHaveLength(3);
    expect((entries.get("xl/_rels/workbook.xml.rels") ?? "").match(/<Relationship /g)).toHaveLength(3);
  });

  it("puts 30 columns of values on the first tab, A1 to AD1", () => {
    const first = entries.get("xl/worksheets/sheet1.xml") ?? "";
    const refs = [...first.matchAll(/<c r="([A-Z]+)1"/g)].map((m) => m[1]);
    expect(refs).toHaveLength(30);
    expect(refs[0]).toBe("A");
    expect(refs[25]).toBe("Z");
    expect(refs[29]).toBe("AD");
    expect(first).toContain('<dimension ref="A1:AD1"/>');
  });
});

describe("pdfFile, DR9's PDF", () => {
  it("is a small PDF: the header, an xref whose offsets point at its objects, and the end marker", () => {
    const { bytes } = pdfFile();
    const text = bytes.toString("latin1");
    expect(text.startsWith("%PDF-1.")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(bytes.length).toBeLessThan(2048);
    const offsets = [...text.matchAll(/^(\d{10}) 00000 n ?$/gm)].map((m) => Number(m[1]));
    expect(offsets.length).toBeGreaterThan(0);
    offsets.forEach((offset, i) => expect(text.startsWith(`${i + 1} 0 obj\n`, offset), `object ${i + 1}`).toBe(true));
    const startxref = Number(/startxref\s+(\d+)/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
  });
});
