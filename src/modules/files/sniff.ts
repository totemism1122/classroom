// 업로드 형식 판정(ADR 0018 3절): 확장자와 매직바이트를 둘 다 본다. mime·kind는 서버가 판정한 값이고 업로드 헤더의 Content-Type은 믿지 않는다.
// docx·xlsx·hwpx는 ZIP 중앙 디렉터리의 항목 이름만 본다(압축을 풀지 않는다. 변환은 converter의 LibreOffice가 한다).
// hwp는 OLE 안의 FileHeader 스트림 시그니처까지 본다(ole.ts). OLE 매직바이트만으로는 .doc·.xls가 .hwp로 통과한다.
// hwpx는 Contents/content.hpf(한글 문서 본체 목록)를 필수로 한다. mimetype 항목은 EPUB·ODT에도 있어 판별에 쓰지 않는다.

import { oleStreamHead } from "./ole";

const MiB = 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 50 * MiB;
export const IMAGE_MAX_BYTES = 5 * MiB;

export type UploadKind = "pdf" | "hwp" | "docx" | "xlsx" | "image";

export type UploadFormat = {
  /** 소문자 확장자(점 없음) */
  ext: string;
  mime: string;
  /** hwpx는 hwp로 둔다(ADR 0018) */
  kind: UploadKind;
  maxBytes: number;
  /** docx·xlsx는 변환 대기, 나머지는 변환 없음 */
  status: "none" | "queued";
};

const OOXML = "application/vnd.openxmlformats-officedocument";

type Spec = UploadFormat & { check: (source: ByteSource) => Promise<boolean> };

/** 파일 내용을 읽는 최소 인터페이스(메모리 버퍼와 디스크 파일이 같은 판정 코드를 쓴다). */
export type ByteSource = { size: number; read(position: number, length: number): Promise<Buffer> };

export const bufferSource = (buffer: Buffer): ByteSource => ({
  size: buffer.length,
  read: async (position, length) => buffer.subarray(position, position + length),
});

const startsWith = async (source: ByteSource, magic: number[]) => {
  const head = await source.read(0, magic.length);
  return head.length === magic.length && magic.every((byte, i) => head[i] === byte);
};

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN = 22;
const EOCD_SEARCH = EOCD_MIN + 0xffff; // 주석 길이 상한까지
const CENTRAL_DIR_MAX = 4 * MiB;

/** ZIP 중앙 디렉터리의 항목 이름. ZIP이 아니거나 깨졌거나 ZIP64이면 null. */
export async function zipEntryNames(source: ByteSource): Promise<string[] | null> {
  if (!(await startsWith(source, ZIP_MAGIC))) return null;
  const tailLength = Math.min(source.size, EOCD_SEARCH);
  const tail = await source.read(source.size - tailLength, tailLength);
  let eocd = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entryCount = tail.readUInt16LE(eocd + 10);
  const size = tail.readUInt32LE(eocd + 12);
  const offset = tail.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || size === 0xffffffff || offset === 0xffffffff) return null; // ZIP64는 받지 않는다
  if (size > CENTRAL_DIR_MAX || offset + size > source.size) return null;

  const directory = await source.read(offset, size);
  if (directory.length !== size) return null;
  const names: string[] = [];
  let position = 0;
  while (names.length < entryCount) {
    if (position + 46 > directory.length || directory.readUInt32LE(position) !== CENTRAL_SIGNATURE) return null;
    const nameLength = directory.readUInt16LE(position + 28);
    const extraLength = directory.readUInt16LE(position + 30);
    const commentLength = directory.readUInt16LE(position + 32);
    if (position + 46 + nameLength > directory.length) return null;
    names.push(directory.toString("utf8", position + 46, position + 46 + nameLength));
    position += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

const zipHas = (required: string) => async (source: ByteSource) => (await zipEntryNames(source))?.includes(required) ?? false;

const HWP_SIGNATURE = "HWP Document File";
const isHwp = async (source: ByteSource) => (await oleStreamHead(source, "FileHeader", HWP_SIGNATURE.length))?.toString("latin1") === HWP_SIGNATURE;

const SPECS: Spec[] = [
  { ext: "pdf", mime: "application/pdf", kind: "pdf", maxBytes: DOCUMENT_MAX_BYTES, status: "none", check: (s) => startsWith(s, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  { ext: "docx", mime: `${OOXML}.wordprocessingml.document`, kind: "docx", maxBytes: DOCUMENT_MAX_BYTES, status: "queued", check: zipHas("word/document.xml") },
  { ext: "xlsx", mime: `${OOXML}.spreadsheetml.sheet`, kind: "xlsx", maxBytes: DOCUMENT_MAX_BYTES, status: "queued", check: zipHas("xl/workbook.xml") },
  { ext: "hwp", mime: "application/x-hwp", kind: "hwp", maxBytes: DOCUMENT_MAX_BYTES, status: "none", check: isHwp },
  { ext: "hwpx", mime: "application/vnd.hancom.hwpx", kind: "hwp", maxBytes: DOCUMENT_MAX_BYTES, status: "none", check: zipHas("Contents/content.hpf") },
  { ext: "png", mime: "image/png", kind: "image", maxBytes: IMAGE_MAX_BYTES, status: "none", check: (s) => startsWith(s, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { ext: "jpg", mime: "image/jpeg", kind: "image", maxBytes: IMAGE_MAX_BYTES, status: "none", check: (s) => startsWith(s, [0xff, 0xd8, 0xff]) },
  {
    ext: "webp",
    mime: "image/webp",
    kind: "image",
    maxBytes: IMAGE_MAX_BYTES,
    status: "none",
    // RIFF????WEBP: 0~3 "RIFF", 8~11 "WEBP"
    check: async (s) => {
      const head = await s.read(0, 12);
      return head.length === 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP";
    },
  },
];

/** 응답 Content-Type으로 내보낼 수 있는 mime 전부(허용 형식 표에서 나온다). */
export const SERVABLE_MIMES: ReadonlySet<string> = new Set(SPECS.map((spec) => spec.mime));

const EXTENSION_ALIASES: Record<string, string> = { jpeg: "jpg" };

const formatOf = (spec: Spec): UploadFormat => ({ ext: spec.ext, mime: spec.mime, kind: spec.kind, maxBytes: spec.maxBytes, status: spec.status });

const specOf = (ext: string) => SPECS.find((spec) => spec.ext === (EXTENSION_ALIASES[ext] ?? ext));

export const extensionOf = (fileName: string): string => {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
};

/** 확장자만으로 받을 수 있는 형식인지. 본문을 읽기 전에 크기 한도를 정할 때 쓴다. */
export function formatForExtension(fileName: string): UploadFormat | undefined {
  const spec = specOf(extensionOf(fileName));
  return spec && formatOf(spec);
}

export type SniffResult =
  | { ok: true; format: UploadFormat }
  /** extension: 허용 밖 확장자, empty: 0바이트, content: 내용이 확장자와 어긋남(위장·손상·잘림) */
  | { ok: false; reason: "extension" | "empty" | "content" };

export async function sniffUpload(fileName: string, source: ByteSource): Promise<SniffResult> {
  const spec = specOf(extensionOf(fileName));
  if (!spec) return { ok: false, reason: "extension" };
  if (source.size === 0) return { ok: false, reason: "empty" };
  if (!(await spec.check(source))) return { ok: false, reason: "content" };
  return { ok: true, format: formatOf(spec) };
}
