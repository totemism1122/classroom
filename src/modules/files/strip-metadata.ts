// 학생 사진에서 촬영 장소·시각·기기 등 덧붙은 정보를 지운다(ADR 0031). 화소는 복호하지 않고 파일 구조만 다시 쓴다.
// 남길 것만 정해 두고(그림·색 프로필) 나머지는 모두 뺀다. EXIF 방향(2~8)은 그 값 하나만 든 최소 EXIF로 다시 넣는다.
// 구조를 끝까지 읽지 못하면 null: 호출자는 저장하지 않는다.

import { crc32 } from "node:zlib";

const ascii = (text: string) => Buffer.from(text, "latin1");
const startsWith = (data: Buffer, text: string) => data.subarray(0, text.length).equals(ascii(text));

/** 결과로 모으는 조각(JPEG 표식·PNG 청크·WebP 청크) 상한. 빈 조각 수십만 개로 메모리를 부풀리지 못하게 한다. 정상 사진은 수백 개를 넘지 않는다. */
const MAX_PIECES = 10_000;

/** EXIF(TIFF) IFD0의 방향 값. 돌릴 필요가 없거나(1) 읽을 수 없으면 undefined. */
function orientationOf(exif: Buffer): number | undefined {
  const tiff = startsWith(exif, "Exif\0\0") ? exif.subarray(6) : exif;
  const little = startsWith(tiff, "II*\0");
  if (tiff.length < 8 || (!little && !startsWith(tiff, "MM\0*"))) return;
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  if (ifd + 2 > tiff.length) return;
  for (let i = 0, at = ifd + 2; i < u16(ifd) && at + 12 <= tiff.length; i++, at += 12) {
    if (u16(at) !== 0x0112) continue;
    const value = u16(at + 8);
    return u16(at + 2) === 3 && value >= 2 && value <= 8 ? value : undefined;
  }
}

/** 방향 태그 하나만 든 빅 엔디언 TIFF. */
const orientationTiff = (orientation: number) =>
  Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);

function jpegSegment(marker: number, data: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
}

/** SOS 뒤 압축 데이터가 끝나는 곳(다음 표식의 위치). 끝을 못 찾으면 -1. */
function scanEnd(file: Buffer, from: number): number {
  for (let at = file.indexOf(0xff, from); at >= 0 && at + 1 < file.length; at = file.indexOf(0xff, at)) {
    const next = file[at + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) at += 2; // 데이터 속 0xFF와 재시작 표식
    else if (next === 0xff) at += 1; // 채움 바이트
    else return at;
  }
  return -1;
}

function stripJpeg(file: Buffer): Buffer | null {
  if (file.length < 2 || file.readUInt16BE(0) !== 0xffd8) return null;
  let jfif: Buffer | undefined;
  let orientation: number | undefined;
  let sawExif = false;
  let frame = false;
  let scan = false;
  const kept: Buffer[] = [];
  let at = 2;
  for (;;) {
    if (kept.length > MAX_PIECES || file[at] !== 0xff) return null;
    while (file[at + 1] === 0xff) at++;
    const marker = file[at + 1];
    if (marker === 0xd9) break; // EOI: 뒤에 붙은 보조 이미지·영상·꼬리표는 버린다
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === undefined || marker === 0x00 || marker === 0xd8 || at + 4 > file.length) return null;
    const end = at + 2 + file.readUInt16BE(at + 2);
    if (end < at + 4 || end > file.length) return null;
    const segment = file.subarray(at, end);
    const data = segment.subarray(4);
    at = end;
    if (marker === 0xe0) {
      // JFIF는 밀도까지만 남기고 섬네일(0×0)을 뺀다
      if (!jfif && data.length >= 14 && startsWith(data, "JFIF\0")) jfif = jpegSegment(0xe0, Buffer.concat([data.subarray(0, 12), Buffer.alloc(2)]));
    } else if (marker === 0xe1) {
      if (!sawExif && startsWith(data, "Exif\0\0")) {
        sawExif = true;
        orientation = orientationOf(data);
      }
    } else if (marker === 0xe2) {
      if (startsWith(data, "ICC_PROFILE\0")) kept.push(segment);
    } else if (marker === 0xee) {
      if (data.length >= 12 && startsWith(data, "Adobe")) kept.push(jpegSegment(0xee, data.subarray(0, 12)));
    } else if (marker >= 0xc0 && marker <= 0xdf) {
      // SOF·DHT·DAC·SOS·DQT·DNL·DRI·DHP·EXP
      kept.push(segment);
      if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) frame = true;
      if (marker === 0xda) {
        scan = true;
        const next = scanEnd(file, at);
        if (next < 0) return null;
        kept.push(file.subarray(at, next));
        at = next;
      }
    }
  }
  if (!frame || !scan) return null;
  const exif = orientation ? [jpegSegment(0xe1, Buffer.concat([ascii("Exif\0\0"), orientationTiff(orientation)]))] : [];
  return Buffer.concat([file.subarray(0, 2), ...(jfif ? [jfif] : []), ...exif, ...kept, Buffer.from([0xff, 0xd9])]);
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCv", "cLLi", "bKGD", "pHYs", "acTL", "fcTL", "fdAT"]);

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([ascii(type), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

function stripPng(file: Buffer): Buffer | null {
  if (!file.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const kept: Buffer[] = [];
  let orientation: number | undefined;
  let image = false;
  for (let at = 8; at + 12 <= file.length; ) {
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    const end = at + 12 + length;
    if (kept.length > MAX_PIECES || end > file.length || !/^[A-Za-z]{4}$/.test(type) || (at === 8 && (type !== "IHDR" || length !== 13))) return null;
    if (PNG_KEEP.has(type)) kept.push(file.subarray(at, end));
    else if (type === "eXIf") orientation ??= orientationOf(file.subarray(at + 8, end - 4));
    else if (type[0] <= "Z") return null; // 모르는 필수 청크
    if (type === "IDAT") image = true;
    if (type === "IEND") {
      if (!image) return null;
      const [header, ...rest] = kept;
      const exif = orientation ? [pngChunk("eXIf", orientationTiff(orientation))] : [];
      return Buffer.concat([PNG_SIGNATURE, header, ...exif, ...rest]);
    }
    at = end;
  }
  return null;
}

type Chunk = { type: string; data: Buffer };

/** RIFF 청크 나열. 길이가 어긋나거나 상한을 넘으면 null. */
function riffChunks(body: Buffer, budget: { pieces: number }): Chunk[] | null {
  const chunks: Chunk[] = [];
  let at = 0;
  while (at < body.length) {
    if (budget.pieces-- <= 0 || at + 8 > body.length) return null;
    const length = body.readUInt32LE(at + 4);
    if (at + 8 + length > body.length) return null;
    chunks.push({ type: body.toString("latin1", at, at + 4), data: body.subarray(at + 8, at + 8 + length) });
    at += 8 + length + (length & 1);
  }
  return chunks;
}

function riffChunk({ type, data }: Chunk): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
}

const WEBP_FRAME = new Set(["VP8 ", "VP8L", "ALPH"]);
const WEBP_KEEP = new Set([...WEBP_FRAME, "VP8X", "ANIM", "ANMF", "ICCP"]);
const ANMF_HEADER = 16;
const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;

function stripWebp(file: Buffer): Buffer | null {
  if (file.length < 12 || !startsWith(file, "RIFF") || file.toString("latin1", 8, 12) !== "WEBP") return null;
  const end = 8 + file.readUInt32LE(4);
  if (end < 12 || end > file.length) return null;
  const budget = { pieces: MAX_PIECES }; // ANMF 안의 청크까지 파일 전체를 함께 센다
  const chunks = riffChunks(file.subarray(12, end), budget);
  if (!chunks || !chunks.some((c) => c.type === "VP8 " || c.type === "VP8L" || c.type === "ANMF")) return null;

  // 방향은 VP8X가 있는 파일만 EXIF를 가질 수 있다
  const header = chunks.find((c) => c.type === "VP8X" && c.data.length >= 10);
  const exif = header && chunks.find((c) => c.type === "EXIF");
  const orientation = exif && orientationOf(exif.data);

  const kept: Buffer[] = [];
  for (const chunk of chunks) {
    if (!WEBP_KEEP.has(chunk.type)) continue;
    let { data } = chunk;
    if (chunk.type === "VP8X") {
      if (data.length < 10) return null;
      data = Buffer.from(data);
      data[0] = (data[0] & ~(VP8X_EXIF | VP8X_XMP)) | (orientation ? VP8X_EXIF : 0);
    } else if (chunk.type === "ANMF") {
      const inner = data.length >= ANMF_HEADER ? riffChunks(data.subarray(ANMF_HEADER), budget) : null;
      if (!inner) return null;
      data = Buffer.concat([data.subarray(0, ANMF_HEADER), ...inner.filter((c) => WEBP_FRAME.has(c.type)).map(riffChunk)]);
    }
    kept.push(riffChunk({ type: chunk.type, data }));
  }
  if (orientation) kept.push(riffChunk({ type: "EXIF", data: orientationTiff(orientation) }));
  const body = Buffer.concat([ascii("WEBP"), ...kept]);
  return riffChunk({ type: "RIFF", data: body });
}

const STRIPPERS: Record<string, (file: Buffer) => Buffer | null> = { "image/jpeg": stripJpeg, "image/png": stripPng, "image/webp": stripWebp };

export function stripMetadata(mime: string, file: Buffer): Buffer | null {
  return STRIPPERS[mime]?.(file) ?? null;
}
