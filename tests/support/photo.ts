import { readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

// 촬영 정보 지우기(ADR 0031) 시험용 사진을 만든다. 16×8 그림에 가짜 위치·시각·기기 정보를 덧붙인다(실제 사진·실제 위치 없음).
// 지워졌는지는 SECRETS의 글자가 결과에 하나도 없는지와 exifTags(남은 EXIF의 태그)로 본다.

export const SECRETS = ["SECRET-DEVICE", "2001:02:03", "SECRET-GPSDATE", "SECRET-XMP", "SECRET-IPTC", "SECRET-COMMENT", "SECRET-THUMB", "SECRET-TRAILER", "SECRET-TEXT"];
export const leaked = (bytes: Buffer) => SECRETS.filter((s) => bytes.includes(s));

const base = () => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", "sample.jpg"));
const ascii = (text: string) => Buffer.from(text, "latin1");

/** Orientation·Make·Model·DateTime·GPS IFD와 섬네일 자리 글자를 가진 EXIF TIFF. */
export function exifTiff(orientation: number | null, little = false): Buffer {
  const u16 = (v: number) => { const b = Buffer.alloc(2); if (little) b.writeUInt16LE(v); else b.writeUInt16BE(v); return b; };
  const u32 = (v: number) => { const b = Buffer.alloc(4); if (little) b.writeUInt32LE(v); else b.writeUInt32BE(v); return b; };
  type Field = { tag: number; type: number; count: number; data: Buffer };
  const text = (tag: number, value: string): Field => ({ tag, type: 2, count: value.length + 1, data: ascii(`${value}\0`) });
  const ifd = (at: number, fields: Field[]) => {
    let extraAt = at + 2 + fields.length * 12 + 4;
    const extra: Buffer[] = [];
    const entries = fields.map((f) => {
      let value = Buffer.concat([f.data, Buffer.alloc(4)]).subarray(0, 4);
      if (f.data.length > 4) {
        value = u32(extraAt);
        extra.push(f.data);
        extraAt += f.data.length;
      }
      return Buffer.concat([u16(f.tag), u16(f.type), u32(f.count), value]);
    });
    return Buffer.concat([u16(fields.length), ...entries, u32(0), ...extra]);
  };
  const header = Buffer.concat([ascii(little ? "II" : "MM"), u16(42), u32(8)]);
  const fields: Field[] = [
    text(0x010f, "SECRET-DEVICE Inc"),
    text(0x0110, "SECRET-DEVICE X1"),
    ...(orientation === null ? [] : [{ tag: 0x0112, type: 3, count: 1, data: u16(orientation) }]),
    text(0x0132, "2001:02:03 04:05:06"),
    { tag: 0x8825, type: 4, count: 1, data: u32(0) },
  ];
  const gpsAt = 8 + ifd(8, fields).length;
  fields[fields.length - 1].data = u32(gpsAt);
  const rational = (n: number) => Buffer.concat([u32(n), u32(1)]);
  const gps = ifd(gpsAt, [
    text(0x0001, "N"),
    { tag: 0x0002, type: 5, count: 3, data: Buffer.concat([rational(1), rational(2), rational(3)]) },
    text(0x001d, "SECRET-GPSDATE"),
  ]);
  return Buffer.concat([header, ifd(8, fields), gps, ascii("SECRET-THUMB")]);
}

export function jpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

export const ICC_BODY = ascii("ICC_PROFILE\0\x01\x01fake-color-profile");

export function photoJpeg(orientation: number | null, little = false): Buffer {
  const jpeg = base();
  return Buffer.concat([
    jpeg.subarray(0, 2),
    jpegSegment(0xe0, ascii("JFIF\0\x01\x02\x00\x00\x01\x00\x01\x01\x01SECRET-THUMB")), // 섬네일 1×1이 든 JFIF
    jpegSegment(0xe1, Buffer.concat([ascii("Exif\0\0"), exifTiff(orientation, little)])),
    jpegSegment(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRET-XMP</x:xmpmeta>")),
    jpegSegment(0xed, ascii("Photoshop 3.0\x008BIMSECRET-IPTC")),
    jpegSegment(0xe2, ICC_BODY),
    jpegSegment(0xe2, ascii("MPF\0SECRET-TRAILER")),
    jpegSegment(0xfe, ascii("SECRET-COMMENT")),
    jpeg.subarray(jpeg[3] === 0xe0 ? 4 + jpeg.readUInt16BE(4) : 2),
    ascii("\xff\xd8SECRET-TRAILER motion photo"),
  ]);
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

/** 8행×(필터 1바이트 + RGB 16화소): 왼쪽 절반만 빨강(sample.jpg와 같은 그림). 뒤집힘까지 가려낸다. */
const LEFT_HALF_RED = Buffer.from(Array.from({ length: 8 }, () => [0, ...Array.from({ length: 16 }, (_, x) => (x < 8 ? [255, 0, 0] : [0, 0, 0])).flat()]).flat());

/** `xmp: false`는 XMP(iTXt)만 뺀다(WebKit은 XMP가 든 PNG의 eXIf를 원본에서도 적용하지 않는다). */
export function photoPng(orientation: number | null, { xmp = true } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("gAMA", Buffer.from([0, 0, 0xb1, 0x8f])),
    pngChunk("eXIf", exifTiff(orientation)),
    pngChunk("tEXt", ascii("Comment\0SECRET-TEXT")),
    ...(xmp ? [pngChunk("iTXt", ascii("XML:com.adobe.xmp\0\0\0\0\0SECRET-XMP"))] : []),
    pngChunk("zTXt", ascii("x\0\0SECRET-TEXT")),
    pngChunk("tIME", Buffer.from([7, 209, 2, 3, 4, 5, 6])),
    pngChunk("prVt", ascii("SECRET-DEVICE private")),
    pngChunk("IDAT", deflateSync(LEFT_HALF_RED)),
    pngChunk("IEND", Buffer.alloc(0)),
    ascii("SECRET-TRAILER"),
  ]);
}

export function webpChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
}

export function webpFile(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([ascii("WEBP"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

export function photoWebp(orientation: number | null): Buffer {
  const lossless = Buffer.from("2f000000100710111188 88fe0700".replaceAll(" ", ""), "hex").subarray(0, 13);
  lossless.writeUInt32LE((15 | (7 << 14) | (1 << 28)) >>> 0, 1);
  const vp8x = Buffer.from([0x20 | 0x08 | 0x04, 0, 0, 0, 15, 0, 0, 7, 0, 0]);
  return Buffer.concat([
    webpFile([
      webpChunk("VP8X", vp8x),
      webpChunk("ICCP", ascii("fake-color-profile")),
      webpChunk("VP8L", lossless),
      webpChunk("EXIF", exifTiff(orientation, true)),
      webpChunk("XMP ", ascii("<x:xmpmeta>SECRET-XMP</x:xmpmeta>")),
      webpChunk("UNKN", ascii("SECRET-TEXT")),
    ]),
    ascii("SECRET-TRAILER"),
  ]);
}

/** 남은 파일에서 EXIF TIFF를 찾아 IFD0의 [태그, 값]을 돌려준다. EXIF가 없으면 빈 배열. */
export function exifTags(file: Buffer): [number, number][] {
  const at = [Buffer.from("MM\0\x2a", "latin1"), Buffer.from("II\x2a\0", "latin1")].map((m) => file.indexOf(m)).find((i) => i >= 0);
  if (at === undefined) return [];
  const little = file[at] === 0x49;
  const u16 = (p: number) => (little ? file.readUInt16LE(at + p) : file.readUInt16BE(at + p));
  const ifd = little ? file.readUInt32LE(at + 4) : file.readUInt32BE(at + 4);
  return Array.from({ length: u16(ifd) }, (_, i) => [u16(ifd + 2 + i * 12), u16(ifd + 2 + i * 12 + 8)]);
}
