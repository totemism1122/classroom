import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stripMetadata } from "@/modules/files/strip-metadata";
import { exifTags, ICC_BODY, jpegSegment, leaked, photoJpeg, photoPng, photoWebp, pngChunk, webpChunk, webpFile } from "../support/photo";

// 학생 사진의 촬영 정보 지우기(ADR 0031).
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const ORIENTATION = 0x0112;
const FORMATS = [
  ["image/jpeg", photoJpeg],
  ["image/png", photoPng],
  ["image/webp", photoWebp],
] as const;

describe.each(FORMATS)("%s", (mime, photo) => {
  it("시험 사진에는 지울 정보가 실제로 들어 있다", () => {
    expect(leaked(photo(6)).length).toBeGreaterThan(4);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("방향 %i: 위치·시각·기기 정보는 없고 방향만 남는다", (orientation) => {
    const out = stripMetadata(mime, photo(orientation))!;
    expect(leaked(out)).toEqual([]);
    expect(exifTags(out)).toEqual(orientation === 1 ? [] : [[ORIENTATION, orientation]]);
    expect(out.length).toBeLessThan(photo(orientation).length);
  });

  it("방향이 없거나 범위를 벗어나면 EXIF를 남기지 않는다", () => {
    for (const orientation of [null, 0, 9]) expect(exifTags(stripMetadata(mime, photo(orientation))!)).toEqual([]);
  });

  it("지운 결과를 다시 지워도 같다", () => {
    const once = stripMetadata(mime, photo(6))!;
    expect(stripMetadata(mime, once)!.equals(once)).toBe(true);
  });

  it("어느 길이에서 잘려도 던지지 않고 거절하거나 지운 결과를 낸다", () => {
    const whole = photo(6);
    for (let length = 0; length < whole.length; length++) {
      const out = stripMetadata(mime, whole.subarray(0, length));
      if (out) expect(leaked(out), `길이 ${length}`).toEqual([]);
    }
  });
});

it("덧붙은 정보가 없는 사진은 그대로다", () => {
  for (const [name, mime] of [["sample.jpg", "image/jpeg"], ["sample.png", "image/png"], ["sample.webp", "image/webp"]]) {
    expect(stripMetadata(mime, fixture(name))!.equals(fixture(name)), name).toBe(true);
  }
});

it("색 프로필은 남긴다", () => {
  expect(stripMetadata("image/jpeg", photoJpeg(6))!.includes(ICC_BODY)).toBe(true);
  expect(stripMetadata("image/png", photoPng(6))!.includes("gAMA")).toBe(true);
  expect(stripMetadata("image/webp", photoWebp(6))!.includes("fake-color-profile")).toBe(true);
});

it("JPEG의 Adobe APP14(CMYK·RGB 색 변환 표시)는 남긴다", () => {
  const jpg = fixture("sample.jpg");
  const adobe = jpegSegment(0xee, Buffer.from("Adobe\0\x64\0\0\0\0\x02", "latin1"));
  const input = Buffer.concat([jpg.subarray(0, 2), adobe, jpg.subarray(2)]);
  expect(stripMetadata("image/jpeg", input)!.includes(adobe)).toBe(true);
});

it("재시작 표식이 든 JPEG 압축 데이터는 한 바이트도 바뀌지 않는다", () => {
  const jpg = fixture("sample.jpg");
  const restart = Buffer.from([0x12, 0xff, 0xd0, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd7, 0x78]);
  const input = Buffer.concat([jpg.subarray(0, -2), restart, jpg.subarray(-2)]);
  expect(stripMetadata("image/jpeg", input)!.equals(input)).toBe(true);
});

it("PNG의 tIME(고친 시각)은 남지 않는다", () => {
  expect(photoPng(6).includes("tIME")).toBe(true);
  expect(stripMetadata("image/png", photoPng(6))!.includes("tIME")).toBe(false);
});

it("WebP VP8X의 EXIF·XMP 표시는 남은 청크와 맞춘다(색 프로필 표시는 그대로)", () => {
  const flags = (orientation: number) => {
    const out = stripMetadata("image/webp", photoWebp(orientation))!;
    return out[out.indexOf("VP8X") + 8];
  };
  expect(flags(6)).toBe(0x20 | 0x08);
  expect(flags(1)).toBe(0x20);
});

it("남기는 조각이 1만 개를 넘으면 null이다", () => {
  const jpg = fixture("sample.jpg");
  const png = fixture("sample.png");
  const many = (chunk: Buffer, count: number) => Buffer.concat(Array<Buffer>(count).fill(chunk));
  const jpeg = (count: number) => Buffer.concat([jpg.subarray(0, 2), many(jpegSegment(0xdb, Buffer.alloc(0)), count), jpg.subarray(2)]);
  const apng = (count: number) => Buffer.concat([png.subarray(0, 33), many(pngChunk("fdAT", Buffer.alloc(0)), count), png.subarray(33)]);
  const webp = (count: number) => webpFile([...Array<Buffer>(count).fill(webpChunk("UNKN", Buffer.alloc(0))), fixture("sample.webp").subarray(12)]);
  for (const [mime, build] of [["image/jpeg", jpeg], ["image/png", apng], ["image/webp", webp]] as const) {
    expect(stripMetadata(mime, build(9_000)), mime).not.toBeNull();
    expect(stripMetadata(mime, build(10_001)), mime).toBeNull();
  }
});

it("WebP 조각 상한은 ANMF 안까지 파일 전체를 함께 센다", () => {
  const frame = webpChunk("ANMF", Buffer.concat([Buffer.alloc(16), ...Array<Buffer>(99).fill(webpChunk("VP8L", Buffer.alloc(0)))]));
  const file = (frames: number) => webpFile(Array<Buffer>(frames).fill(frame));
  expect(stripMetadata("image/webp", file(90))).not.toBeNull();
  expect(stripMetadata("image/webp", file(101))).toBeNull();
});

it("리틀 엔디언 EXIF의 방향도 읽는다", () => {
  expect(exifTags(stripMetadata("image/jpeg", photoJpeg(8, true))!)).toEqual([[ORIENTATION, 8]]);
});

it("애니메이션 WebP의 프레임 안 청크도 거른다", () => {
  const frame = webpChunk("ANMF", Buffer.concat([Buffer.alloc(16), webpChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0])), webpChunk("EXIF", Buffer.from("SECRET-DEVICE"))]));
  const out = stripMetadata("image/webp", webpFile([webpChunk("VP8X", Buffer.alloc(10, 0x02)), webpChunk("ANIM", Buffer.alloc(6)), frame]))!;
  expect(leaked(out)).toEqual([]);
  expect(out.includes("ANMF")).toBe(true);
  expect(out.readUInt32LE(4)).toBe(out.length - 8);
});

it("구조가 깨진 파일은 null이다", () => {
  const jpg = fixture("sample.jpg");
  const png = fixture("sample.png");
  const broken: [string, string, Buffer][] = [
    ["SOI·EOI만", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
    ["길이가 파일을 넘음", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1, 2])],
    ["길이 0", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0xff, 0xd9])],
    ["EOI 없음", "image/jpeg", jpg.subarray(0, jpg.length - 2)],
    ["표식이 아닌 바이트", "image/jpeg", Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xfe, Buffer.from("a")), Buffer.alloc(8, 1)])],
    ["IEND 없음", "image/png", png.subarray(0, png.length - 12)],
    ["IDAT 없음", "image/png", Buffer.concat([png.subarray(0, 33), png.subarray(png.length - 12)])],
    ["모르는 필수 청크", "image/png", Buffer.concat([png.subarray(0, 33), pngChunk("ABCD", Buffer.alloc(1)), png.subarray(33)])],
    ["화상 청크 없음", "image/webp", webpFile([webpChunk("EXIF", Buffer.alloc(4))])],
    ["RIFF 크기가 파일보다 큼", "image/webp", fixture("sample.webp").subarray(0, 30)],
    ["모르는 형식", "image/gif", Buffer.from("GIF89a")],
  ];
  for (const [name, mime, bytes] of broken) expect(stripMetadata(mime, bytes), name).toBeNull();
});

it("해상도가 아주 큰 머리글이어도 화소를 펼치지 않는다", () => {
  const huge = Buffer.from(fixture("sample.jpg"));
  const sof = huge.indexOf(Buffer.from([0xff, 0xc0]));
  huge.writeUInt32BE(0xffffffff, sof + 5); // 65535×65535
  const before = process.memoryUsage().arrayBuffers;
  expect(stripMetadata("image/jpeg", huge)).not.toBeNull();
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(5 * 1024 * 1024);
});

it("5MiB가 작은 조각 수십만 개여도 금방 끝난다", () => {
  const jpg = fixture("sample.jpg");
  const many = Buffer.concat([jpg.subarray(0, 2), Buffer.from("fffe0002".repeat(1_300_000), "hex"), jpg.subarray(2)]);
  const started = performance.now();
  expect(stripMetadata("image/jpeg", many)!.equals(jpg)).toBe(true);
  expect(performance.now() - started).toBeLessThan(3000);
});
