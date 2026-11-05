import JSZip from "jszip";
import { HttpError } from "@/lib/errors";
import { createRangeScanner, type RangeLimits } from "@/lib/xlsx-ranges";

// xlsx는 zip이다. ExcelJS는 항목을 모두 메모리에 풀므로, 작은 파일이 수백 MB로 부푸는 압축 폭탄을 ExcelJS에 넘기기 전에 막는다.
// 선언된 uncompressedSize는 거짓일 수 있으므로 믿지 않고, 실제로 풀려 나온 바이트를 세다가 한도를 넘으면 그 자리에서 중단한다.
// ExcelJS와 같은 JSZip 버전으로 풀어야 두 쪽이 같은 내용을 본다(package.json의 jszip은 exceljs가 쓰는 버전과 같게 고정한다).
// 같은 스트림에서 .xml 항목의 범위 속성(병합·데이터 유효성 등)도 훑는다: ExcelJS가 로드 중에 범위를 셀 단위로 펼쳐 작은 파일이 서버를 죽이기 때문이다(xlsx-ranges.ts).

// 명단 xlsx는 작다(4.9MB 시트 XML에서 ExcelJS가 6초 넘게 썼다). 더 큰 값이 필요한 호출(2단계 문항 일괄 등록)은 limits 인자로 넘긴다.
export const XLSX_MAX_ENTRIES = 50;
export const XLSX_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const XLSX_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

export type XlsxLimits = { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number; ranges: RangeLimits };

export const DEFAULT_XLSX_LIMITS: XlsxLimits = {
  maxEntries: XLSX_MAX_ENTRIES,
  maxEntryBytes: XLSX_MAX_ENTRY_BYTES,
  maxTotalBytes: XLSX_MAX_TOTAL_BYTES,
  // 명단은 1,000행까지, 병합은 허용하되 범위 상한만 둔다. 열 50개는 정상 파일에 넉넉하다.
  ranges: { maxRows: 1000, maxColumns: 50, maxElements: 1000, maxCells: 100_000, rejectMerges: false },
};

/** 안전하지 않거나 zip이 아니면 HttpError(400). 통과해도 내용이 xlsx로 올바른지는 호출한 쪽(ExcelJS)이 판단한다. */
export async function assertSafeXlsx(bytes: Uint8Array, limits: XlsxLimits = DEFAULT_XLSX_LIMITS): Promise<void> {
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
    // 워크북이 어느 경로의 xml을 시트로 읽을지는 관계 파일이 정하므로 이름으로 시트를 가리지 않고 모든 .xml을 훑는다.
    const scanner = /\.xml$/i.test(entry.name) ? createRangeScanner(limits.ranges) : undefined;
    total += await countUnpacked(entry, limits.maxEntryBytes, limits.maxTotalBytes - total, scanner);
  }
}

// JSZip의 내부 스트림(worker 체인). 한도를 넘었을 때 멈추려면 이 객체의 pause()를 불러야 한다:
// nodeStream()의 destroy()는 Node 쪽 Readable만 닫을 뿐 압축 해제 worker는 계속 돌아 CPU를 쓴다.
type InternalStream = {
  on(event: "data", handler: (chunk: Uint8Array) => void): InternalStream;
  on(event: "end", handler: () => void): InternalStream;
  on(event: "error", handler: (error: Error) => void): InternalStream;
  pause(): InternalStream;
  resume(): InternalStream;
};

/** 항목을 풀며 실제 바이트를 센다(scanner가 있으면 범위도 훑는다). 한도를 넘으면 그 자리에서 풀기를 멈추고 400. */
function countUnpacked(entry: JSZip.JSZipObject, maxEntry: number, remainingTotal: number, scanner?: { write(chunk: Uint8Array): void }): Promise<number> {
  return new Promise((resolve, reject) => {
    const stream = (entry as unknown as { internalStream(type: "nodebuffer"): InternalStream }).internalStream("nodebuffer");
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) {
        stream.pause();
        reject(error);
      } else resolve(size);
    };
    stream
      .on("data", (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > maxEntry || size > remainingTotal) return finish(invalid("xlsx 파일이 너무 큽니다(압축을 푼 크기 초과)."));
        try {
          scanner?.write(chunk);
        } catch (error) {
          finish(error as Error);
        }
      })
      .on("end", () => finish())
      .on("error", () => finish(invalid("xlsx 파일을 읽을 수 없습니다.")))
      .resume();
  });
}
