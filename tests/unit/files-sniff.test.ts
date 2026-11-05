import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { oleStreamHead } from "@/modules/files/ole";
import { bufferSource, extensionOf, formatForExtension, sniffUpload, zipEntryNames, SERVABLE_MIMES } from "@/modules/files/sniff";

// ADR 0018 3절: 확장자와 매직바이트를 둘 다 본다. 픽스처는 tests/fixtures/files/.
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const sniff = (name: string, bytes: Buffer = fixture(name)) => sniffUpload(name, bufferSource(bytes));

describe("정상 파일", () => {
  it.each([
    ["sample.pdf", "pdf", "application/pdf", "none"],
    ["sample.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "queued"],
    ["sample.xlsx", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "queued"],
    ["sample.hwp", "hwp", "application/x-hwp", "none"],
    ["sample.hwpx", "hwp", "application/vnd.hancom.hwpx", "none"], // hwpx는 kind hwp
    ["sample.png", "image", "image/png", "none"],
    ["sample.jpg", "image", "image/jpeg", "none"],
    ["sample.webp", "image", "image/webp", "none"],
  ])("%s: kind %s, 서버가 정한 mime %s, status %s", async (name, kind, mime, status) => {
    const result = await sniff(name);
    expect(result).toMatchObject({ ok: true, format: { kind, mime, status } });
  });

  it("jpeg 확장자는 jpg와 같고, 확장자 대소문자는 구분하지 않는다", async () => {
    expect(await sniff("사진.JPEG", fixture("sample.jpg"))).toMatchObject({ ok: true, format: { ext: "jpg", mime: "image/jpeg" } });
    expect(await sniff("자료.PDF", fixture("sample.pdf"))).toMatchObject({ ok: true });
  });

  it("문서는 50MiB, 그림은 5MiB 한도다", () => {
    expect(formatForExtension("a.pdf")?.maxBytes).toBe(50 * 1024 * 1024);
    expect(formatForExtension("a.hwpx")?.maxBytes).toBe(50 * 1024 * 1024);
    expect(formatForExtension("a.png")?.maxBytes).toBe(5 * 1024 * 1024);
    expect(formatForExtension("a.webp")?.maxBytes).toBe(5 * 1024 * 1024);
  });
});

describe("허용 밖 확장자", () => {
  it.each(["image.svg", "page.html", "anim.gif", "run.exe", "a.zip", "script.js", "noext", "archive.pdf.exe", ".pdf.", "x.7z"])("%s는 확장자에서 거부한다", async (name) => {
    // 내용이 무엇이든(여기서는 정상 PDF 바이트) 확장자가 허용 밖이면 거부한다.
    expect(await sniff(name, fixture("sample.pdf"))).toEqual({ ok: false, reason: "extension" });
  });

  it("확장자는 마지막 점 뒤다 (a.pdf.png는 png)", () => {
    expect(extensionOf("a.pdf.png")).toBe("png");
    expect(extensionOf("noext")).toBe("");
  });
});

describe("확장자 위장·손상", () => {
  it.each([
    ["html-as.pdf", "HTML을 pdf로"],
    ["png-as.pdf", "png를 pdf로"],
    ["text-as.png", "글자를 png로"],
    ["plain.zip.docx", "word/document.xml 없는 평범한 zip을 docx로"],
    ["xlsx-as.docx", "xlsx를 docx로"],
    ["truncated.pdf", "매직바이트가 잘린 pdf"],
    ["truncated.docx", "중앙 디렉터리가 잘린 docx"],
    ["word-as.hwp", ".doc 모양 OLE(FileHeader 스트림 없음)를 hwp로"],
    ["wrong-header.hwp", "FileHeader는 있으나 HWP 시그니처가 아닌 OLE를 hwp로"],
    ["ole-magic-only.hwp", "OLE 매직바이트만 있는 파일을 hwp로"],
    ["epub-as.hwpx", "EPUB(mimetype 항목 있음)을 hwpx로"],
    ["odt-as.hwpx", "ODT(mimetype 항목 있음)를 hwpx로"],
  ])("%s (%s)는 내용 불일치로 거부한다", async (name) => {
    expect(await sniff(name)).toEqual({ ok: false, reason: "content" });
  });

  it("빈 파일은 empty다 (확장자가 맞아도)", async () => {
    expect(await sniff("empty.pdf")).toEqual({ ok: false, reason: "empty" });
  });

  it("매직바이트는 맞아도 짧아서 헤더가 잘린 파일을 거부한다", async () => {
    expect(await sniff("a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toEqual({ ok: false, reason: "content" });
    expect(await sniff("a.webp", Buffer.from("RIFF\0\0\0\0WEB"))).toEqual({ ok: false, reason: "content" });
    expect(await sniff("a.hwp", Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).toEqual({ ok: false, reason: "content" });
  });

  it("webp는 RIFF와 WEBP를 모두 본다 (RIFF만 맞는 wav 등은 거부)", async () => {
    expect(await sniff("a.webp", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]))).toEqual({ ok: false, reason: "content" });
  });

  it("hwpx는 Contents/content.hpf가 있어야 한다 (mimetype 항목만으로는 EPUB·ODT가 통과한다)", async () => {
    expect((await sniff("a.hwpx", fixture("sample.hwpx"))).ok).toBe(true);
    expect(await sniff("a.hwpx", fixture("plain.zip.docx"))).toEqual({ ok: false, reason: "content" });
  });

  it("hwp는 FileHeader 스트림의 시그니처까지 본다 (진짜 hwp 모양만 통과)", async () => {
    expect((await sniff("a.hwp", fixture("sample.hwp"))).ok).toBe(true);
  });
});

describe("zipEntryNames", () => {
  it("중앙 디렉터리의 항목 이름을 돌려준다", async () => {
    expect(await zipEntryNames(bufferSource(fixture("sample.docx")))).toEqual(expect.arrayContaining(["word/document.xml", "[Content_Types].xml"]));
  });

  it("ZIP이 아니거나 EOCD가 없으면 null이다", async () => {
    expect(await zipEntryNames(bufferSource(fixture("sample.pdf")))).toBeNull();
    expect(await zipEntryNames(bufferSource(fixture("truncated.docx")))).toBeNull();
  });

  it("중앙 디렉터리 오프셋이 파일 밖을 가리키면 null이다", async () => {
    const broken = Buffer.from(fixture("sample.docx"));
    broken.writeUInt32LE(broken.length + 10, broken.length - 22 + 16); // EOCD의 중앙 디렉터리 오프셋(주석 없는 22바이트 EOCD)
    expect(await zipEntryNames(bufferSource(broken))).toBeNull();
  });
});

describe("oleStreamHead (OLE 해석은 깨진 입력에 안전하다)", () => {
  const head = (bytes: Buffer, name = "FileHeader") => oleStreamHead(bufferSource(bytes), name, 17);

  it("미니 스트림의 스트림 앞부분을 돌려준다 (루트 체인의 둘째 섹터에 있는 경우 포함)", async () => {
    expect((await head(fixture("sample.hwp")))?.toString("latin1")).toBe("HWP Document File");
    expect(await head(fixture("sample.hwp"), "NoSuchStream")).toBeNull();
    expect((await head(fixture("word-as.hwp"), "WordDocument"))?.toString("latin1")).toBe("not a hwp documen");
  });

  it("루트 체인이 제자리를 돌고 스트림 위치가 5×10^8 섹터 뒤를 가리켜도 읽기 횟수·시간이 유한하다 (DoS 방지)", async () => {
    // loop-chain.hwp: sample.hwp에서 루트 항목의 시작을 섹터 2로, FAT[2]를 2(자기 자신)로, FileHeader의 시작 미니 섹터를 0xFFFFFFF0으로 바꾼 3KB 파일.
    // 상한이 없으면 체인 따라가기 루프가 5×10^8번 돈다(이벤트 루프가 멈춘다). 읽기 횟수 상한으로 실패를 결정적으로 드러낸다.
    const bytes = fixture("loop-chain.hwp");
    let reads = 0;
    const source = {
      size: bytes.length,
      read: async (position: number, length: number) => {
        if (++reads > 100) throw new Error("읽기 횟수 초과: 체인 따라가기에 상한이 없다");
        return bytes.subarray(position, position + length);
      },
    };
    const started = performance.now();
    expect(await oleStreamHead(source, "FileHeader", 17)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(reads).toBeLessThan(100);
    expect(await sniff("a.hwp", bytes)).toEqual({ ok: false, reason: "content" });
  });

  it("미니 스트림 크기를 크게 속여 위치 검사를 통과해도 체인 따라가기는 상한(4096걸음)에서 끝난다", async () => {
    const forged = Buffer.from(fixture("loop-chain.hwp"));
    forged.writeUInt32LE(0xffffff00, 1024 + 120); // 루트 항목 size를 4GB 가까이로
    forged.writeUInt32LE(30000, 1024 + 128 + 116); // 위치 = 30000×64바이트 → 3750걸음(상한 안), 체인은 제자리를 돈다
    let reads = 0;
    const source = {
      size: forged.length,
      read: async (position: number, length: number) => {
        reads++;
        return forged.subarray(position, position + length);
      },
    };
    expect(await oleStreamHead(source, "FileHeader", 17)).toBeNull();
    expect(reads).toBeLessThan(5000);
  });

  it("잘리거나 값이 깨졌으면 null이다 (예외·무한 반복 없음)", async () => {
    const good = fixture("sample.hwp");
    expect(await head(good.subarray(0, 100))).toBeNull(); // 헤더가 잘림
    expect(await head(good.subarray(0, 1100))).toBeNull(); // 디렉터리 섹터가 잘림
    const brokenChain = Buffer.from(good);
    brokenChain.writeUInt32LE(0x7fffffff, 512 + 4 * 1); // FAT[1](디렉터리 다음 섹터)이 파일 밖을 가리킴
    expect(await head(brokenChain)).toBeNull();
    const loop = Buffer.from(good);
    loop.writeUInt32LE(1, 512 + 4 * 1); // 디렉터리 섹터가 자기 자신을 가리키는 순환
    expect(await head(loop)).toBeNull();
    const badShift = Buffer.from(good);
    badShift.writeUInt16LE(31, 0x1e);
    expect(await head(badShift)).toBeNull();
    const badFatCount = Buffer.from(good);
    badFatCount.writeUInt32LE(0xffffffff, 0x2c);
    expect(await head(badFatCount)).toBeNull();
    expect(await head(Buffer.alloc(0))).toBeNull();
  });
});

describe("응답 mime 표", () => {
  it("HTML·SVG·JS 계열 mime은 없다", () => {
    for (const mime of SERVABLE_MIMES) expect(mime).not.toMatch(/html|svg|javascript|ecmascript|xml$/i);
  });
});
