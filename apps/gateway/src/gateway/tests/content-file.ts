import { createHash } from "node:crypto";

/**
 * The file the content-reference cases send (SCRUM-437): 1 KB, generated,
 * the same every run, with a PNG signature so a destination that looks at
 * the type sees an image. It is a fixture of the run, not of an account.
 */
export function contentFile(): { bytes: Buffer; base64: string; sha256: string } {
  const bytes = Buffer.alloc(1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  for (let i = 8; i < bytes.length; i++) bytes[i] = (i * 31) % 256;
  return {
    bytes,
    base64: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * The PDF the unreadable-file case sends (DR9): one blank page, built here
 * with its cross-reference table computed, so it is a well-formed PDF of a
 * few hundred bytes, the same every run. Drive stores it as a PDF, which
 * drive_read_file does not read.
 */
export function pdfFile(): { bytes: Buffer; base64: string } {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = Buffer.from(body, "latin1");
  return { bytes, base64: bytes.toString("base64") };
}
