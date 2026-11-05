import ExcelJS from "exceljs";
import JSZip from "jszip";
import { HttpError } from "@/lib/errors";
import { assertSafeXlsx, type XlsxLimits } from "@/lib/xlsx-guard";

// xlsx 업로드를 읽는 공통 첫 단계(명단·문항 일괄 등록): 압축 폭탄 검사 → 정의된 이름 제거 → ExcelJS 로드(값 말고는 읽지 않음) → 첫 시트 → 행 수 상한.
//
// 범위 폭주 방어: ExcelJS는 병합(mergeCells)·데이터 유효성(dataValidations) 등의 범위를 로드 중에 셀 단위로 펼치고, 정의된 이름(definedName)의 범위도
// 칸마다 펼친다. 범위 하나(`A1:XFD1048576`, 6.5KB)가 힙을 고갈시키고 1행짜리 병합 10만 개(600KB)가 40초 넘게 걸리며, 행·열 상한은 로드가 끝난 뒤에야 검사된다.
// 우리는 셀의 값만 읽으므로 두 가지로 막는다. XML을 직접 훑어 범위를 세는 방식은 주석·항목 이름 같은 속임수로 우회되어 쓰지 않는다.
//  1) ExcelJS 공식 옵션 ignoreNodes: 시트 XML에서 sheetData 말고는 파싱하지 않는다(시트 항목 이름·주석과 상관없이 모든 시트에 적용된다).
//     병합이 무시되면 종속 칸은 빈 칸이 되어 값이 복제되지 않고, 본문 필수 같은 행 검사가 그 줄을 오류로 잡는다. 열 너비·서식·조건부 서식·유효성은 잃지만 읽을 값이 아니다.
//  2) 정의된 이름은 ignoreNodes가 닿지 않는 워크북 쪽이라, 로드 전에 xl/workbook.xml에서 `<definedNames>`를 지우고 남은 `<definedName`이 있으면 거부한다.

const invalid = (message: string) => new HttpError(400, message, "invalid_request");

/** 시트 XML의 자식 중 sheetData(값이 든 행)만 남기고 모두 무시한다. */
export const IGNORED_SHEET_NODES = [
  "sheetPr",
  "dimension",
  "sheetViews",
  "sheetFormatPr",
  "cols",
  "autoFilter",
  "mergeCells",
  "rowBreaks",
  "hyperlinks",
  "pageMargins",
  "dataValidations",
  "pageSetup",
  "headerFooter",
  "printOptions",
  "picture",
  "drawing",
  "sheetProtection",
  "tableParts",
  "conditionalFormatting",
  "extLst",
];

// ExcelJS는 항목 이름 맨 앞의 `/` 하나만 떼고 `xl/workbook.xml`과 정확히 같은 이름만 워크북으로 읽는다.
const WORKBOOK_ENTRY = /^\/?xl\/workbook\.xml$/;
const DEFINED_NAMES_OPEN = /<(?:[\w.-]+:)?definedNames\b/;
const DEFINED_NAMES_CLOSE = /<\/(?:[\w.-]+:)?definedNames\s*>/g;
const DEFINED_NAMES_EMPTY = /<(?:[\w.-]+:)?definedNames\b[^>]*\/>/g;
const DEFINED_NAME_LEFT = /<(?:[\w.-]+:)?definedName\b/;

/** 첫 `<definedNames`부터 마지막 `</definedNames>`까지를 지운다(선형 시간. 정상 파일에는 블록이 하나뿐이다). 닫는 태그가 없으면 빈 요소(`<definedNames/>`)만 지운다. */
function withoutDefinedNames(xml: string): string {
  const open = DEFINED_NAMES_OPEN.exec(xml);
  if (!open) return xml;
  let end = -1;
  for (const close of xml.matchAll(DEFINED_NAMES_CLOSE)) end = close.index + close[0].length;
  return end > open.index ? xml.slice(0, open.index) + xml.slice(end) : xml.replace(DEFINED_NAMES_EMPTY, "");
}

/**
 * 워크북 XML에서 정의된 이름 블록을 지운다. 지운 뒤에도 `<definedName`이 남아 있으면(블록 밖의 것·주석 속 것) 400.
 * 정의된 이름이 없으면 같은 바이트를 그대로 돌려준다(다시 압축하지 않는다).
 */
export async function stripDefinedNames(bytes: Uint8Array): Promise<Uint8Array> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw invalid("xlsx 파일을 읽을 수 없습니다.");
  }
  let changed = false;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !WORKBOOK_ENTRY.test(entry.name)) continue;
    const xml = await entry.async("string"); // ExcelJS가 읽는 방식과 같다
    if (!xml.includes("definedName")) continue;
    const stripped = withoutDefinedNames(xml);
    if (DEFINED_NAME_LEFT.test(stripped)) throw invalid("xlsx 파일의 구조가 올바르지 않습니다(정의된 이름).");
    zip.file(entry.name, stripped);
    changed = true;
  }
  // 압축하지 않고 묶는다(JSZip 기본은 STORE): 크기는 앞선 압축 해제 상한 검사로 이미 제한되어 있다.
  return changed ? zip.generateAsync({ type: "nodebuffer" }) : bytes;
}

const MERGE_ELEMENT = /<(?:[\w.-]+:)?mergeCell/i;

/**
 * 시트 항목에 병합 셀(`<mergeCell`)이 있으면 400. **사용 안내용이지 보안 장치가 아니다**(범위 폭주는 위의 ignoreNodes가 막는다).
 * 병합 정보를 읽지 않으면 가로 병합(B:D)의 종속 칸 값이 빈 칸이 되어 조용히 사라지므로, 값을 버리는 대신 올리는 사람에게 병합을 풀라고 알린다.
 * 단순 문자열 검사라 주석 속 글자에도 걸릴 수 있지만 그때도 거부 쪽이라 괜찮다. 항목 이름은 ExcelJS가 시트로 고르는 느슨한 규칙을 따라 `xl/worksheets/` 아래를 모두 본다.
 */
async function assertNoMergedCells(bytes: Uint8Array): Promise<void> {
  const zip = await JSZip.loadAsync(bytes);
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !/^\/?xl\/worksheets\//i.test(entry.name)) continue;
    if (MERGE_ELEMENT.test(await entry.async("string"))) throw invalid("병합된 칸이 있습니다. 병합을 풀고 다시 올려 주세요.");
  }
}

/** maxRows는 로드 뒤 행 수 검사에 쓰인다. rejectMerges: 병합 셀이 있으면 거부한다(문항 일괄 등록. 명단은 병합을 무시하고 읽는다). */
export async function loadFirstSheet(bytes: Uint8Array, options: { maxRows: number; limits?: XlsxLimits; rejectMerges?: boolean }): Promise<ExcelJS.Worksheet> {
  await assertSafeXlsx(bytes, options.limits); // ExcelJS가 항목을 메모리에 풀기 전에 실제 풀린 크기를 센다
  if (options.rejectMerges) await assertNoMergedCells(bytes);
  const safe = await stripDefinedNames(bytes);
  const workbook = new ExcelJS.Workbook();
  try {
    // ExcelJS의 d.ts는 옛 Buffer 타입을 요구한다. 런타임에는 Node Buffer면 충분하다.
    await workbook.xlsx.load(Buffer.from(safe) as unknown as ExcelJS.Buffer, { ignoreNodes: IGNORED_SHEET_NODES });
  } catch {
    // 내부 오류 메시지에는 파일 내용이 섞일 수 있어 응답에 싣지 않는다.
    throw invalid("xlsx 파일을 읽을 수 없습니다.");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw invalid("시트가 없는 파일입니다.");
  if (sheet.rowCount > options.maxRows) throw invalid(`행이 너무 많습니다. ${options.maxRows}행 이하로 줄여 주세요.`);
  return sheet;
}
