import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/errors";
import { XLSX_MAX_ENTRY_BYTES, assertSafeXlsx } from "@/lib/xlsx-guard";
import { readXlsxLines } from "@/modules/courses/roster-xlsx";

const MB = 1024 * 1024;

async function zipOf(entries: Record<string, number>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, size] of Object.entries(entries)) zip.file(name, Buffer.alloc(size, 0x20));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 1 } });
}
const status = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  return error instanceof HttpError ? error.status : error === undefined ? 200 : -1;
};

// 시험용 zip을 만드는 데 수 MB를 압축하므로 기본 5초로는 느린 환경에서 모자란다.
describe("xlsx 압축 폭탄 방지", { timeout: 60_000 }, () => {
  it("정상 xlsx(fixture)는 통과한다", async () => {
    await expect(assertSafeXlsx(readFileSync(join(import.meta.dirname, "fixtures", "roster.xlsx")))).resolves.toBeUndefined();
  });

  it("약 30MB 공백 항목이 든 작은 파일은 빠르게 400이고 메모리가 크게 늘지 않는다 (ExcelJS까지 가지 않는다)", async () => {
    const bomb = await zipOf({ "[Content_Types].xml": 30 * MB });
    expect(bomb.length).toBeLessThan(200 * 1024); // 작은 파일 하나
    global.gc?.();
    const before = process.memoryUsage().rss;
    const started = Date.now();
    expect(await status(readXlsxLines(bomb))).toBe(400);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * MB);
  });

  it("한도를 넘겨 400을 낸 뒤에는 압축 해제가 계속 돌지 않는다 (중단 뒤 더 풀려 나오는 바이트가 없다)", async () => {
    const bomb = await zipOf({ "a.xml": 200 * MB });
    // JSZip 항목의 내부 스트림에 계수기를 붙여, 가드가 중단한 뒤에도 바이트가 더 풀려 나오는지 본다(CPU 시간 대신 결정적인 신호).
    const proto = Object.getPrototypeOf((await JSZip.loadAsync(bomb)).files["a.xml"]) as {
      internalStream(this: unknown, type: string): { on(event: string, handler: (chunk: Uint8Array) => void): unknown };
    };
    const original = proto.internalStream;
    let unpacked = 0;
    const spy = vi.spyOn(proto, "internalStream").mockImplementation(function (this: unknown, type: string) {
      const stream = original.call(this, type);
      stream.on("data", (chunk) => {
        unpacked += chunk.length;
      });
      return stream;
    });
    try {
      expect(await status(assertSafeXlsx(bomb))).toBe(400);
      const atAbort = unpacked;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(atAbort).toBeGreaterThan(XLSX_MAX_ENTRY_BYTES); // 한도를 넘는 순간 멈췄다
      expect(atAbort).toBeLessThan(20 * MB); // 200MB를 끝까지 풀지 않았다
      expect(unpacked - atAbort).toBeLessThan(MB); // 멈춘 뒤에는 더 풀리지 않는다
    } finally {
      spy.mockRestore();
    }
  });

  it("항목당 한도(2MB)를 넘으면 400, 한도 안이면 통과", async () => {
    expect(await status(assertSafeXlsx(await zipOf({ a: XLSX_MAX_ENTRY_BYTES + 1 })))).toBe(400);
    expect(await status(assertSafeXlsx(await zipOf({ a: XLSX_MAX_ENTRY_BYTES })))).toBe(200);
  });

  it("항목은 작아도 합계(8MB)를 넘으면 400", async () => {
    const entries = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`e${i}.xml`, (1.9 * MB) | 0]));
    expect(await status(assertSafeXlsx(await zipOf(entries)))).toBe(400);
  });

  it("항목 수가 50개를 넘으면 400", async () => {
    const entries = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`e${i}.xml`, 10]));
    expect(await status(assertSafeXlsx(await zipOf(entries)))).toBe(400);
  });

  it("zip이 아니거나 깨진 바이트는 400", async () => {
    expect(await status(assertSafeXlsx(Buffer.from("not a zip")))).toBe(400);
    const good = await zipOf({ a: 1000 });
    expect(await status(assertSafeXlsx(good.subarray(0, good.length - 10)))).toBe(400);
  });
});
