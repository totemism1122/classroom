import ExcelJS from "exceljs";
import { HttpError } from "@/lib/errors";
import { assertSafeXlsx, type XlsxLimits } from "@/lib/xlsx-guard";

// xlsx 업로드를 읽는 공통 첫 단계(명단·문항 일괄 등록): 압축 폭탄 검사 → ExcelJS 로드 → 첫 시트 → 행 수 상한.
// ExcelJS는 파일 전체를 메모리에 올린다. 본문 크기 상한(요청 단계)과 행 수 상한으로 막는다.

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

export async function loadFirstSheet(bytes: Uint8Array, options: { maxRows: number; limits?: XlsxLimits }): Promise<ExcelJS.Worksheet> {
  await assertSafeXlsx(bytes, options.limits); // ExcelJS가 항목을 메모리에 풀기 전에 실제 풀린 크기를 센다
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
