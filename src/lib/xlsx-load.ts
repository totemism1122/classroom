import ExcelJS from "exceljs";
import { HttpError } from "@/lib/errors";
import { assertSafeXlsx, DEFAULT_XLSX_LIMITS, type XlsxLimits } from "@/lib/xlsx-guard";

// xlsx 업로드를 읽는 공통 첫 단계(명단·문항 일괄 등록): 압축 폭탄·범위 폭주 검사 → ExcelJS 로드 → 첫 시트 → 행 수 상한.
// ExcelJS는 파일 전체를 메모리에 올리고 병합·유효성 범위를 로드 중에 셀 단위로 펼친다. 그래서 로드 전에 가드가 막고(xlsx-guard·xlsx-ranges), 요청 단계의 본문 크기 상한과 로드 뒤의 행 수 상한이 함께 막는다.

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

/** maxRows는 범위 검사(가드)와 로드 뒤 행 수 검사에 함께 쓰인다. */
export async function loadFirstSheet(bytes: Uint8Array, options: { maxRows: number; limits?: XlsxLimits }): Promise<ExcelJS.Worksheet> {
  const limits = options.limits ?? DEFAULT_XLSX_LIMITS;
  await assertSafeXlsx(bytes, { ...limits, ranges: { ...limits.ranges, maxRows: options.maxRows } });
  const workbook = new ExcelJS.Workbook();
  try {
    // ExcelJS의 d.ts는 옛 Buffer 타입을 요구한다. 런타임에는 Node Buffer면 충분하다.
    await workbook.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);
  } catch {
    // 내부 오류 메시지에는 파일 내용이 섞일 수 있어 응답에 싣지 않는다.
    throw invalid("xlsx 파일을 읽을 수 없습니다.");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw invalid("시트가 없는 파일입니다.");
  if (sheet.rowCount > options.maxRows) throw invalid(`행이 너무 많습니다. ${options.maxRows}행 이하로 줄여 주세요.`);
  return sheet;
}
