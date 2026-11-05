// scripts/fixtures/의 샘플 파일을 다시 만든다. 결과 파일은 저장소에 커밋되어 있으므로 평소에는 실행하지 않는다(시드는 만들어 둔 파일을 읽을 뿐이다).
// 사용법: node --import tsx scripts/fixtures/build.ts   (글꼴 경로를 바꾸려면 FIXTURE_FONT)
// 외부에서 내려받는 것은 없다. 직접 만든 pdf·png·docx·xlsx와 저장소의 tests/fixtures/files/sample.hwp(OLE 구조만 맞는 최소 hwp)를 쓴다.
// pdf의 글자는 글꼴 부분집합(Noto Sans KR, OFL 1.1)을 pdf에 포함한다. 그래서 어느 기기에서 열어도 한글이 같은 모양으로 나온다.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import ExcelJS from "exceljs";
import JSZip from "jszip";

const outDir = import.meta.dirname;
const fontPath = process.env.FIXTURE_FONT || "C:/Windows/Fonts/NotoSansKR-VF.ttf";

// ---- TrueType 부분집합 ----
// 필요한 글자의 글리프만 골라 head·hhea·maxp·hmtx·loca·glyf 여섯 표로 새 글꼴을 만든다(pdf의 CIDFontType2, Identity 매핑이라 cmap은 필요 없다).
// 가변 글꼴이지만 기본 인스턴스(gvar를 적용하지 않은 윤곽)를 쓴다.

type Font = { buf: Buffer; table: (tag: string) => number; upem: number; longLoca: boolean; hMetrics: number };

function parseFont(buf: Buffer): Font {
  const tables = new Map<string, number>();
  for (let i = 0; i < buf.readUInt16BE(4); i++) tables.set(buf.toString("latin1", 12 + i * 16, 16 + i * 16), buf.readUInt32BE(20 + i * 16));
  const table = (tag: string) => {
    const offset = tables.get(tag);
    if (offset === undefined) throw new Error(`글꼴에 ${tag} 표가 없습니다.`);
    return offset;
  };
  return {
    buf,
    table,
    upem: buf.readUInt16BE(table("head") + 18),
    longLoca: buf.readInt16BE(table("head") + 50) === 1,
    hMetrics: buf.readUInt16BE(table("hhea") + 34),
  };
}

function glyphOf(font: Font, codePoint: number): number {
  const { buf } = font;
  const cmap = font.table("cmap");
  let subtable = -1;
  let wide = false;
  for (let i = 0; i < buf.readUInt16BE(cmap + 2); i++) {
    const platform = buf.readUInt16BE(cmap + 4 + i * 8);
    const encoding = buf.readUInt16BE(cmap + 6 + i * 8);
    const offset = cmap + buf.readUInt32BE(cmap + 8 + i * 8);
    if (platform === 3 && encoding === 10) {
      subtable = offset;
      wide = true;
      break;
    }
    if (platform === 3 && encoding === 1 && subtable < 0) subtable = offset;
  }
  if (subtable < 0) throw new Error("지원하는 cmap(3/1, 3/10)이 없습니다.");
  if (wide) {
    for (let i = 0, groups = buf.readUInt32BE(subtable + 12); i < groups; i++) {
      const group = subtable + 16 + i * 12;
      const start = buf.readUInt32BE(group);
      if (codePoint >= start && codePoint <= buf.readUInt32BE(group + 4)) return buf.readUInt32BE(group + 8) + codePoint - start;
    }
    return 0;
  }
  const segments = buf.readUInt16BE(subtable + 6) / 2;
  const ends = subtable + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const ranges = deltas + segments * 2;
  for (let i = 0; i < segments; i++) {
    if (codePoint > buf.readUInt16BE(ends + i * 2)) continue;
    if (codePoint < buf.readUInt16BE(starts + i * 2)) return 0;
    const range = buf.readUInt16BE(ranges + i * 2);
    if (range === 0) return (codePoint + buf.readInt16BE(deltas + i * 2)) & 0xffff;
    const gid = buf.readUInt16BE(ranges + i * 2 + range + (codePoint - buf.readUInt16BE(starts + i * 2)) * 2);
    return gid === 0 ? 0 : (gid + buf.readInt16BE(deltas + i * 2)) & 0xffff;
  }
  return 0;
}

const advanceOf = (font: Font, gid: number) => font.buf.readUInt16BE(font.table("hmtx") + Math.min(gid, font.hMetrics - 1) * 4);
const bearingOf = (font: Font, gid: number) => {
  const hmtx = font.table("hmtx");
  return gid < font.hMetrics ? font.buf.readInt16BE(hmtx + gid * 4 + 2) : font.buf.readInt16BE(hmtx + font.hMetrics * 4 + (gid - font.hMetrics) * 2);
};

function glyphBytes(font: Font, gid: number): Buffer {
  const loca = font.table("loca");
  const at = (g: number) => (font.longLoca ? font.buf.readUInt32BE(loca + g * 4) : font.buf.readUInt16BE(loca + g * 2) * 2);
  const glyf = font.table("glyf");
  return Buffer.from(font.buf.subarray(glyf + at(gid), glyf + at(gid + 1)));
}

/** 합성 글리프가 참조하는 글리프 번호의 위치(바이트 오프셋) 목록 */
function componentOffsets(glyph: Buffer): number[] {
  if (glyph.length < 10 || glyph.readInt16BE(0) >= 0) return [];
  const offsets: number[] = [];
  for (let at = 10; ; ) {
    const flags = glyph.readUInt16BE(at);
    offsets.push(at + 2);
    at += 4 + (flags & 0x1 ? 4 : 2);
    if (flags & 0x8) at += 2;
    else if (flags & 0x40) at += 4;
    else if (flags & 0x80) at += 8;
    if (!(flags & 0x20)) return offsets;
  }
}

const checksum = (data: Buffer) => {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = (sum + data.readUInt32BE(i)) >>> 0;
  return sum;
};
const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);

type Subset = { file: Buffer; /** 새 글리프 번호 → 유니코드 */ unicodes: Map<number, number>; widths: number[]; font: Font; gidOf: (char: string) => number };

function subsetFont(font: Font, text: string): Subset {
  const old = [0];
  const seen = new Set([0]);
  const add = (gid: number) => {
    if (!seen.has(gid)) {
      seen.add(gid);
      old.push(gid);
    }
  };
  const oldOf = new Map<string, number>();
  for (const char of new Set(text)) {
    const gid = glyphOf(font, char.codePointAt(0)!);
    if (gid === 0) throw new Error(`글꼴에 없는 글자: ${char}`);
    oldOf.set(char, gid);
    add(gid);
  }
  for (let i = 0; i < old.length; i++) {
    const bytes = glyphBytes(font, old[i]);
    for (const at of componentOffsets(bytes)) add(bytes.readUInt16BE(at));
  }
  const index = new Map(old.map((gid, i) => [gid, i]));

  const glyphs = old.map((gid) => {
    const bytes = glyphBytes(font, gid);
    for (const at of componentOffsets(bytes)) bytes.writeUInt16BE(index.get(bytes.readUInt16BE(at))!, at);
    return padded(bytes);
  });
  const loca = Buffer.alloc((old.length + 1) * 4);
  let position = 0;
  glyphs.forEach((glyph, i) => {
    loca.writeUInt32BE(position, i * 4);
    position += glyph.length;
  });
  loca.writeUInt32BE(position, old.length * 4);
  const hmtx = Buffer.alloc(old.length * 4);
  old.forEach((gid, i) => {
    hmtx.writeUInt16BE(advanceOf(font, gid), i * 4);
    hmtx.writeInt16BE(bearingOf(font, gid), i * 4 + 2);
  });
  const head = Buffer.from(font.buf.subarray(font.table("head"), font.table("head") + 54));
  head.writeUInt32BE(0, 8);
  head.writeInt16BE(1, 50); // loca는 긴 형식
  const hhea = Buffer.from(font.buf.subarray(font.table("hhea"), font.table("hhea") + 36));
  hhea.writeUInt16BE(old.length, 34);
  const maxp = Buffer.from(font.buf.subarray(font.table("maxp"), font.table("maxp") + 32));
  maxp.writeUInt16BE(old.length, 4);

  const tables: [string, Buffer][] = [["glyf", Buffer.concat(glyphs)], ["head", head], ["hhea", hhea], ["hmtx", hmtx], ["loca", loca], ["maxp", maxp]];
  const directory = Buffer.alloc(12 + tables.length * 16);
  directory.writeUInt32BE(0x00010000, 0);
  directory.writeUInt16BE(tables.length, 4);
  directory.writeUInt16BE(64, 6); // 2^floor(log2(6)) * 16
  directory.writeUInt16BE(2, 8);
  directory.writeUInt16BE(tables.length * 16 - 64, 10);
  let offset = directory.length;
  tables.forEach(([tag, data], i) => {
    directory.write(tag, 12 + i * 16, "latin1");
    directory.writeUInt32BE(checksum(padded(data)), 16 + i * 16);
    directory.writeUInt32BE(offset, 20 + i * 16);
    directory.writeUInt32BE(data.length, 24 + i * 16);
    offset += padded(data).length;
  });
  const file = Buffer.concat([directory, ...tables.map(([, data]) => padded(data))]);
  file.writeUInt32BE((0xb1b0afba - checksum(file)) >>> 0, directory.length + padded(tables[0][1]).length + 8); // head의 checkSumAdjustment

  return {
    file,
    unicodes: new Map([...oldOf].map(([char, gid]) => [index.get(gid)!, char.codePointAt(0)!])),
    widths: old.map((gid) => Math.round((advanceOf(font, gid) * 1000) / font.upem)),
    font,
    gidOf: (char) => index.get(oldOf.get(char)!)!,
  };
}

// ---- PDF ----
// 한 쪽(A4)짜리 문서: 제목 한 줄과 본문 여러 줄. 글꼴은 위의 부분집합을 Type0/CIDFontType2(Identity-H)로 포함하고 ToUnicode를 달아 글자를 복사·검색할 수 있게 한다.

type PdfLine = { text: string; size?: number };

function buildPdf(title: string, lines: PdfLine[], font: Font): Buffer {
  const all: PdfLine[] = [{ text: title, size: 24 }, ...lines];
  const subset = subsetFont(font, all.map((line) => line.text).join(""));
  const hex = (gid: number) => gid.toString(16).padStart(4, "0");

  const content: string[] = [];
  let y = 780;
  for (const { text, size = 14 } of all) {
    if (text !== "") content.push(`BT /F1 ${size} Tf 56 ${y} Td <${[...text].map((char) => hex(subset.gidOf(char))).join("")}> Tj ET`);
    y -= Math.round(size * 1.9);
  }
  const stream = (dictionary: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`), data, Buffer.from("\nendstream")]);
  const bfchars = [...subset.unicodes].map(([gid, unicode]) => `<${hex(gid)}> <${unicode.toString(16).padStart(4, "0")}>`);
  const toUnicode = [
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def",
    "1 begincodespacerange <0000> <FFFF> endcodespacerange",
    ...Array.from({ length: Math.ceil(bfchars.length / 100) }, (_, i) => {
      const block = bfchars.slice(i * 100, i * 100 + 100);
      return `${block.length} beginbfchar\n${block.join("\n")}\nendbfchar`;
    }),
    "endcmap CMapName currentdict /CMap defineresource pop end end",
  ].join("\n");
  const scale = (value: number) => Math.round((value * 1000) / font.upem);
  const headAt = font.table("head");
  const bbox = [36, 38, 40, 42].map((offset) => scale(font.buf.readInt16BE(headAt + offset)));
  const hheaAt = font.table("hhea");

  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"),
    stream("/Filter /FlateDecode", deflateSync(Buffer.from(content.join("\n"), "latin1"))),
    Buffer.from("<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+NotoSansKR /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 9 0 R >>"),
    Buffer.from(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /AAAAAA+NotoSansKR /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 7 0 R /DW 1000 /CIDToGIDMap /Identity /W [0 [${subset.widths.join(" ")}]] >>`,
    ),
    Buffer.from(
      `<< /Type /FontDescriptor /FontName /AAAAAA+NotoSansKR /Flags 4 /FontBBox [${bbox.join(" ")}] /ItalicAngle 0 /Ascent ${scale(font.buf.readInt16BE(hheaAt + 4))} /Descent ${scale(font.buf.readInt16BE(hheaAt + 6))} /CapHeight 733 /StemV 80 /FontFile2 8 0 R >>`,
    ),
    stream(`/Filter /FlateDecode /Length1 ${subset.file.length}`, deflateSync(subset.file)),
    stream("", Buffer.from(toUnicode, "latin1")),
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets: number[] = [];
  let length = parts[0].length;
  objects.forEach((object, i) => {
    offsets.push(length);
    const body = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from("\nendobj\n")]);
    parts.push(body);
    length += body.length;
  });
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f ", ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `)];
  parts.push(Buffer.from(`${xref.join("\n")}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return Buffer.concat(parts);
}

// ---- PNG ----
// 직접 그린 작은 그림(문항 그림 확인용). 격자·좌표축·도형만 그리므로 글자 없이 8비트 RGB로 만든다.

type Color = [number, number, number];
const GRID: Color = [222, 226, 232];
const INK: Color = [33, 37, 41];
const BLUE: Color = [37, 99, 235];
const RED: Color = [220, 38, 38];

class Canvas {
  readonly pixels: Buffer;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.pixels = Buffer.alloc(width * height * 3, 255);
  }
  dot(x: number, y: number, color: Color, radius: number) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const px = Math.round(x + dx);
        const py = Math.round(y + dy);
        if (dx * dx + dy * dy > radius * radius + 0.5 || px < 0 || py < 0 || px >= this.width || py >= this.height) continue;
        this.pixels.set(color, (py * this.width + px) * 3);
      }
    }
  }
  line(x0: number, y0: number, x1: number, y1: number, color: Color, radius = 1) {
    const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2) || 1;
    for (let i = 0; i <= steps; i++) this.dot(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, color, radius);
  }
  ring(cx: number, cy: number, r: number, color: Color, radius = 1) {
    const steps = Math.ceil(r * 8);
    for (let i = 0; i < steps; i++) this.dot(cx + r * Math.cos((2 * Math.PI * i) / steps), cy + r * Math.sin((2 * Math.PI * i) / steps), color, radius);
  }
  /** 한 칸이 unit 픽셀인 격자와 좌표축(원점 ox, oy) */
  plane(ox: number, oy: number, unit: number) {
    for (let x = ox % unit; x < this.width; x += unit) this.line(x, 0, x, this.height - 1, GRID, 0);
    for (let y = oy % unit; y < this.height; y += unit) this.line(0, y, this.width - 1, y, GRID, 0);
    this.line(0, oy, this.width - 1, oy, INK, 1);
    this.line(ox, 0, ox, this.height - 1, INK, 1);
  }
  png(): Buffer {
    const rows = Buffer.alloc((this.width * 3 + 1) * this.height);
    for (let y = 0; y < this.height; y++) this.pixels.copy(rows, y * (this.width * 3 + 1) + 1, y * this.width * 3, (y + 1) * this.width * 3);
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(data.length);
      return Buffer.concat([size, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
  }
}

/** y = x^2 - 2x - 3 의 그래프(문항 그림) */
function quadraticGraph(): Buffer {
  const canvas = new Canvas(400, 340);
  const [ox, oy, unit] = [200, 190, 30];
  canvas.plane(ox, oy, unit);
  let previous: [number, number] | null = null;
  for (let px = 0; px < canvas.width; px++) {
    const x = (px - ox) / unit;
    const py = oy - (x * x - 2 * x - 3) * unit;
    if (previous && py >= 0 && py < canvas.height && previous[1] >= 0 && previous[1] < canvas.height) canvas.line(previous[0], previous[1], px, py, BLUE, 2);
    previous = [px, py];
  }
  return canvas.png();
}

/** 좌표평면 위의 직각삼각형 A(0,0) B(4,0) C(4,3) (문항 본문·해설 그림) */
function distanceFigure(): Buffer {
  const canvas = new Canvas(400, 300);
  const [ox, oy, unit] = [60, 240, 60];
  canvas.plane(ox, oy, unit);
  const point = (x: number, y: number): [number, number] => [ox + x * unit, oy - y * unit];
  const [a, b, c] = [point(0, 0), point(4, 0), point(4, 3)];
  canvas.line(...a, ...b, BLUE, 2);
  canvas.line(...b, ...c, BLUE, 2);
  canvas.line(...a, ...c, RED, 2);
  canvas.line(b[0] - 14, b[1], b[0] - 14, b[1] - 14, INK, 1); // 직각 표시
  canvas.line(b[0] - 14, b[1] - 14, b[0], b[1] - 14, INK, 1);
  for (const [x, y] of [a, b, c]) canvas.dot(x, y, INK, 5);
  return canvas.png();
}

/** 두 집합의 벤 다이어그램(교사 2의 문항 그림) */
function venn(): Buffer {
  const canvas = new Canvas(400, 260);
  canvas.ring(155, 130, 90, BLUE, 2);
  canvas.ring(245, 130, 90, RED, 2);
  canvas.line(8, 8, 392, 8, INK, 1);
  canvas.line(392, 8, 392, 252, INK, 1);
  canvas.line(392, 252, 8, 252, INK, 1);
  canvas.line(8, 252, 8, 8, INK, 1);
  return canvas.png();
}

// ---- docx·xlsx ----

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function buildDocx(title: string, lines: string[]): Promise<Buffer> {
  const paragraph = (text: string, bold = false) =>
    `<w:p><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraph(title, true)}${lines.map((line) => paragraph(line)).join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const SCORE_ROWS = [
  ["번호", "이름", "수행평가1", "수행평가2", "합계"],
  [1, "학생01", 18, 17, 35],
  [2, "학생02", 15, 19, 34],
  [3, "학생03", 20, 16, 36],
  [4, "학생04", 12, 14, 26],
  [5, "학생05", 17, 18, 35],
] as const;

async function buildScoreXlsx(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("성적 산출표");
  sheet.addRows(SCORE_ROWS.map((row) => [...row]));
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((column) => (column.width = 14));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** 문항 일괄 등록 예시: 양식(import-xlsx.ts의 buildProblemTemplate)과 같은 머리글·열 서식이고, 그대로 올려도 통과한다. */
async function buildImportExample(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("문항");
  const text = { numFmt: "@", alignment: { wrapText: true, vertical: "top" } } as const;
  sheet.columns = [
    { header: "난이도", key: "difficulty", width: 10, style: { numFmt: "@", alignment: { vertical: "top" } } },
    { header: "본문", key: "body", width: 60, style: text },
    { header: "정답", key: "answer", width: 30, style: text },
    { header: "해설", key: "solution", width: 50, style: text },
    { header: "순서", key: "order", width: 8, style: { alignment: { vertical: "top" } } },
  ];
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  const rows = [
    ["하", "$f(x)=2x+1$일 때 $f(3)$의 값을 구하시오.", "$7$", "$f(3)=2\\cdot 3+1=7$", 1],
    ["하", "일차함수 $y=-x+4$의 $y$절편을 구하시오.", "$4$", "$x=0$을 대입하면 $y=4$이다.", 2],
    ["중", "이차함수 $y=x^2-6x+5$의 꼭짓점의 좌표를 구하시오.", "$(3,\\,-4)$", "$y=(x-3)^2-4$이므로 꼭짓점은 $(3,-4)$이다.", 1],
    ["중", "다음 표를 보고 $x=4$일 때 $y$의 값을 구하시오.\n\n| $x$ | 1 | 2 | 3 | 4 |\n|---|---|---|---|---|\n| $y$ | 3 | 5 | 7 | ? |", "$9$", "$y=2x+1$이므로 $x=4$일 때 $y=9$이다.", 2],
    ["상", "이차함수 $y=x^2+ax+b$의 그래프가 두 점 $(1,0)$, $(3,0)$을 지날 때 $a+b$의 값을 구하시오.", "$-1$", "$y=(x-1)(x-3)=x^2-4x+3$이므로 $a=-4$, $b=3$이고 $a+b=-1$이다.", 1],
    ["상", "$$\\int_0^2 (3x^2+1)\\,dx$$ 의 값을 구하시오.", "$10$", "$\\left[x^3+x\\right]_0^2=8+2=10$", 2],
  ];
  for (const [difficulty, body, answer, solution, order] of rows) sheet.addRow({ difficulty, body, answer, solution, order });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// ---- 만들기 ----

const font = parseFont(readFileSync(fontPath));
const write = (name: string, data: Buffer) => {
  writeFileSync(join(outDir, name), data);
  console.log(`${name} ${data.length}바이트`);
};

const LESSON_LINES = ["이차함수의 그래프", "", "y = a(x - p)^2 + q 의 그래프는 포물선이다.", "꼭짓점의 좌표는 (p, q) 이다.", "a > 0 이면 아래로 볼록하다.", "이차방정식의 해는 그래프와 x축이 만나는 점이다."];
const PLAN_LINES = ["단원 계획안: 도형의 방정식", "", "1차시 두 점 사이의 거리", "2차시 선분의 내분점", "3차시 직선의 방정식", "4차시 수행평가 안내"];

write(
  "hangul-check.pdf",
  buildPdf(
    "한글 표시 확인",
    [
      { text: "이 글자가 모두 또렷하게 보이면 정상입니다." },
      { text: "" },
      { text: "가나다라마바사아자차카타파하", size: 22 },
      { text: "다람쥐 헌 쳇바퀴에 타고파", size: 18 },
      { text: "키스의 고유조건은 입술끼리 만나야 하고" },
      { text: "ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ ㅏㅑㅓㅕㅗㅛㅜㅠㅡㅣ" },
      { text: "ABC abc 0123456789 x^2 - 2x - 3 = 0" },
    ],
    font,
  ),
);
write("worksheet.pdf", buildPdf("함수와 그래프 학습지", ["1. 이차함수 y = x^2 - 2x - 3 의 꼭짓점의 좌표를 구하시오.", "2. 이차방정식 x^2 - 5x + 6 = 0 의 해를 구하시오.", "3. 이차함수 y = -x^2 + 4x 의 최댓값을 구하시오."].map((text) => ({ text })), font));
write("lesson-notes.pdf", buildPdf(LESSON_LINES[0], LESSON_LINES.slice(1).map((text) => ({ text })), font));
write("score-table.pdf", buildPdf("성적 산출표", SCORE_ROWS.map((row) => ({ text: row.join("    ") })), font));
write("unit-plan.pdf", buildPdf(PLAN_LINES[0], PLAN_LINES.slice(1).map((text) => ({ text })), font));
write("lesson-notes.docx", await buildDocx(LESSON_LINES[0], LESSON_LINES.slice(1)));
write("score-table.xlsx", await buildScoreXlsx());
write("problem-import-example.xlsx", await buildImportExample());
write("quadratic-graph.png", quadraticGraph());
write("distance-figure.png", distanceFigure());
write("venn.png", venn());
copyFileSync(join(outDir, "..", "..", "tests", "fixtures", "files", "sample.hwp"), join(outDir, "unit-plan.hwp"));
console.log("unit-plan.hwp (tests/fixtures/files/sample.hwp 복사)");
