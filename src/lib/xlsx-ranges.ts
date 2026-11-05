import { HttpError } from "@/lib/errors";

// 범위 폭주 방어. ExcelJS는 병합(mergeCell)·데이터 유효성(dataValidation)의 범위를 로드 중에 셀 단위로 펼친다.
// `<mergeCell ref="A1:XFD1048576">` 하나(6.5KB 파일)가 힙을 고갈시키고, 1행짜리 병합 10만 개(600KB)는 40초 넘게 걸린다. 행·열 수 상한은 로드가 끝난 뒤에야 검사되므로 막지 못한다.
// 그래서 압축 해제 크기를 세는 단계(xlsx-guard)에서, ExcelJS에 넘기기 전에 모든 .xml 항목의 범위 속성을 훑는다.
// 조각(chunk) 단위 스트리밍 스캔이라 메모리를 늘리지 않고, 요소 이름을 찾는 정규식 한 번과 태그 끝 찾기만 하므로 선형 시간이다.
// XML을 파싱하지 않는다: 이름이 맞는 모든 요소(주석·CDATA 안의 것 포함)를 같은 규칙으로 본다. 정상 파일에 거짓 양성이 거의 없고, 속임수로 숨기는 쪽만 막으면 된다.

/** 범위 상한. 행·열은 호출한 쪽이 읽을 크기(명단 1,000행, 문항 30열)에 맞춘다. */
export type RangeLimits = {
  maxRows: number;
  maxColumns: number;
  /** 펼쳐지는 요소(병합·유효성·조건부 서식·하이퍼링크 …)의 개수. 항목(시트) 하나당 */
  maxElements: number;
  /** 펼쳐지는 칸 수의 합계. 항목(시트) 하나당 */
  maxCells: number;
  /** 병합 셀이 하나라도 있으면 거부(값이 칸 하나에만 있어 읽기가 헷갈리는 파일) */
  rejectMerges: boolean;
};

/** 엑셀의 열 수 상한(XFD) */
const EXCEL_MAX_COLUMNS = 16_384;
/** 끝나지 않은 태그를 이어 붙여 두는 한도. 긴 sqref(범위 수천 개)도 들어가지만 끝없는 태그로 메모리를 늘리지는 못한다. */
const MAX_PENDING_TAG = 1024 * 1024;

const rangeError = () => new HttpError(400, "xlsx 파일에 너무 넓거나 너무 많은 범위(병합·데이터 유효성·조건부 서식 등)가 있습니다. 서식을 지운 새 파일에 값만 붙여 넣어 주세요.", "invalid_request");

// 요소 이름(접두어 허용) 바로 뒤가 공백·`/`·`>`여야 한다(`col`이 `colBreaks`·`c`에 걸리지 않게).
const ELEMENT = /<(?:[\w.-]+:)?(mergeCell|dataValidation|conditionalFormatting|hyperlink|autoFilter|ignoredError|protectedRange|dimension|table|col)(?=[\s/>])/g;
const ATTRIBUTE = /([\w.-]+(?::[\w.-]+)?)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const CELL_REF = /^\$?([A-Z]{1,3})\$?(\d{1,8})$/;

// 요소 → 범위가 든 속성. expands가 참이면 ExcelJS가 칸 단위로 펼칠 수 있는 요소(개수·칸 수 합계를 센다), 거짓이면 끝 좌표만 본다.
const RANGE_ATTRIBUTE: Record<string, { attribute: string; expands: boolean }> = {
  mergeCell: { attribute: "ref", expands: true },
  dataValidation: { attribute: "sqref", expands: true },
  conditionalFormatting: { attribute: "sqref", expands: true },
  hyperlink: { attribute: "ref", expands: true },
  autoFilter: { attribute: "ref", expands: true },
  ignoredError: { attribute: "sqref", expands: true },
  protectedRange: { attribute: "sqref", expands: true },
  dimension: { attribute: "ref", expands: false },
  table: { attribute: "ref", expands: false },
};

const columnNumber = (letters: string) => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);

/** `A1` 또는 `A1:C3` → 정규화한 모서리. 범위가 아니면 null. */
function parseRange(token: string): { row1: number; col1: number; row2: number; col2: number } | null {
  const [from, to, extra] = token.split(":");
  if (extra !== undefined) return null;
  const a = CELL_REF.exec(from);
  const b = to === undefined ? a : CELL_REF.exec(to);
  if (!a || !b) return null;
  const [col1, col2] = [columnNumber(a[1]), columnNumber(b[1])].sort((x, y) => x - y);
  const [row1, row2] = [Number(a[2]), Number(b[2])].sort((x, y) => x - y);
  return { row1, col1, row2, col2 };
}

/** 태그 안에서 따옴표 밖의 첫 `>` 위치(속성값 안의 `>`는 건너뛴다). 없으면 -1. */
function tagEnd(text: string, from: number): number {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

function attributesOf(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, name, double, single] of text.matchAll(ATTRIBUTE)) found.set(name, double ?? single ?? "");
  return found;
}

/**
 * 항목(.xml) 하나를 조각 단위로 먹여 범위를 검사한다. 넘으면 write가 HttpError(400)를 던진다.
 * 조각 경계에서 요소가 잘려도 놓치지 않는다: 끝나지 않은 태그는 다음 조각에 이어 붙이고, 이미 센 태그는 다시 세지 않는다.
 */
export function createRangeScanner(limits: RangeLimits) {
  let pending = "";
  let elements = 0;
  let cells = 0;

  function handle(name: string, attributes: string): void {
    if (name === "mergeCell" && limits.rejectMerges) throw new HttpError(400, "병합된 셀이 있습니다. 병합을 풀고 다시 올려 주세요.", "invalid_request");
    const found = attributesOf(attributes);
    if (name === "col") {
      // 열 정의는 열 전체 너비 지정(1~16384)이 흔하다. 엑셀의 상한만 넘지 않으면 된다.
      for (const key of ["min", "max"]) if (found.has(key) && !(Number(found.get(key)) <= EXCEL_MAX_COLUMNS)) throw rangeError();
      return;
    }
    const spec = RANGE_ATTRIBUTE[name];
    const value = found.get(spec.attribute);
    if (value === undefined) return;
    if (spec.expands && ++elements > limits.maxElements) throw rangeError();
    for (const token of value.trim().split(/\s+/)) {
      const range = parseRange(token);
      if (!range || range.row2 > limits.maxRows || range.col2 > limits.maxColumns) throw rangeError();
      if (spec.expands) {
        cells += (range.row2 - range.row1 + 1) * (range.col2 - range.col1 + 1);
        if (cells > limits.maxCells) throw rangeError();
      }
    }
  }

  return {
    write(chunk: Uint8Array): void {
      // 요소·속성 이름과 범위는 ASCII다. latin1은 바이트 하나가 글자 하나라 UTF-8 한글이 조각 경계에서 잘려도 깨지지 않는다.
      const text = pending + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
      let handledUpTo = 0;
      let unfinishedAt = -1;
      ELEMENT.lastIndex = 0;
      for (let hit = ELEMENT.exec(text); hit; hit = ELEMENT.exec(text)) {
        const end = tagEnd(text, ELEMENT.lastIndex);
        if (end < 0) {
          unfinishedAt = hit.index;
          break;
        }
        handle(hit[1], text.slice(ELEMENT.lastIndex, end));
        handledUpTo = ELEMENT.lastIndex = end + 1;
      }
      if (unfinishedAt < 0) {
        // 끝에 이름이 잘린 태그(`<mergeC`)가 있을 수 있어 마지막 `<`부터 남겨 둔다. 이미 처리한 태그 뒤일 때만(다시 세지 않게).
        const lastOpen = text.lastIndexOf("<");
        unfinishedAt = lastOpen >= handledUpTo ? lastOpen : -1;
      }
      pending = unfinishedAt < 0 ? "" : text.slice(unfinishedAt);
      if (pending.length > MAX_PENDING_TAG) throw rangeError();
    },
  };
}
