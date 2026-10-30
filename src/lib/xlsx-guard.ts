import type { Readable } from "node:stream";
import JSZip from "jszip";
import { HttpError } from "@/lib/errors";

// xlsx는 zip이다. ExcelJS는 항목을 모두 메모리에 풀므로, 작은 파일이 수백 MB로 부푸는 압축 폭탄을 ExcelJS에 넘기기 전에 막는다.
// 선언된 uncompressedSize는 거짓일 수 있으므로 믿지 않고, 실제로 풀려 나온 바이트를 세다가 한도를 넘으면 그 자리에서 중단한다.
// ExcelJS와 같은 JSZip 버전으로 풀어야 두 쪽이 같은 내용을 본다(package.json의 jszip은 exceljs가 쓰는 버전과 같게 고정한다).

export const XLSX_MAX_ENTRIES = 50;
export const XLSX_MAX_ENTRY_BYTES = 5 * 1024 * 1024;
export const XLSX_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

type Limits = { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number };

/** 안전하지 않거나 zip이 아니면 HttpError(400). 통과해도 내용이 xlsx로 올바른지는 호출한 쪽(ExcelJS)이 판단한다. */
export async function assertSafeXlsx(
  bytes: Uint8Array,
  limits: Limits = { maxEntries: XLSX_MAX_ENTRIES, maxEntryBytes: XLSX_MAX_ENTRY_BYTES, maxTotalBytes: XLSX_MAX_TOTAL_BYTES },
): Promise<void> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes); // 항목 목록(중앙 디렉터리)만 읽는다. 내용은 풀지 않는다.
  } catch {
    throw invalid("xlsx 파일을 읽을 수 없습니다.");
  }
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > limits.maxEntries) throw invalid("xlsx 파일의 구조가 올바르지 않습니다.");

  let total = 0;
  for (const entry of entries) {
    const size = await countUnpacked(entry, limits.maxEntryBytes, limits.maxTotalBytes - total);
    total += size;
  }
}

/** 항목을 스트림으로 풀며 실제 바이트를 센다. 한도를 넘으면 스트림을 닫고 400. */
function countUnpacked(entry: JSZip.JSZipObject, maxEntry: number, remainingTotal: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const stream = entry.nodeStream("nodebuffer") as Readable;
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) {
        stream.destroy();
        reject(error);
      } else resolve(size);
    };
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxEntry || size > remainingTotal) finish(invalid("xlsx 파일이 너무 큽니다(압축을 푼 크기 초과)."));
    });
    stream.on("end", () => finish());
    stream.on("error", () => finish(invalid("xlsx 파일을 읽을 수 없습니다.")));
  });
}
