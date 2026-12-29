// 명단(번호·이름 두 열) 파서. 붙여넣기 텍스트와 xlsx 시트가 같은 규칙을 쓴다.
// 순수 함수라 DB·HTTP를 모른다. 오류는 던지지 않고 줄 번호가 붙은 issues로 돌려준다(미리보기에서 한꺼번에 보여 주려고).
// 이름은 개인정보라 issues 메시지에도 싣지 않는다(줄 번호와 이유만).

export const MIN_STUDENT_NUMBER = 1;
export const MAX_STUDENT_NUMBER = 99;
export const MAX_NAME_LENGTH = 30;

/** 강좌를 옮길 때 넣어 둘 번호(이슈 192). 지금 번호가 비어 있으면 그대로, 아니면 가장 작은 빈 번호. 빈 번호가 없으면 undefined. */
export function suggestStudentNumber(taken: readonly number[], current: number): number | undefined {
  const used = new Set(taken);
  if (!used.has(current)) return current;
  for (let n = MIN_STUDENT_NUMBER; n <= MAX_STUDENT_NUMBER; n++) if (!used.has(n)) return n;
}
/** 명단 요청 본문(붙여넣기 JSON·xlsx 바이트)의 상한. 서버가 막고, 화면도 올리기 전에 안내한다. */
export const ROSTER_MAX_BYTES = 1024 * 1024;
/** 한 번에 읽는 데이터 줄 수(빈 줄·머리글 제외, 오류 줄 포함). 번호가 1~99이므로 이를 넘으면 중복이 있거나 잘못된 파일이다. */
export const MAX_ROSTER_ROWS = 200;

export type RosterRow = { number: number; name: string };
export type RosterIssue = { line: number; message: string };
export type ParsedRoster = { rows: RosterRow[]; issues: RosterIssue[] };

/** 원본 한 줄. line은 사용자가 보는 줄 번호(텍스트 줄·시트 행)다. */
export type RawRosterLine = { line: number; cells: string[] };

// 바이트 순서 표시(U+FEFF). 소스에 보이지 않는 문자를 두지 않으려고 코드 값으로 만든다.
const BOM_PATTERN = new RegExp(`^${String.fromCharCode(0xfeff)}`);
const HEADER_WORDS = /^(번호|순번|no\.?|num|number|#)$/i;
const NUMBER_SHAPE = /^\d+$/;

const isEmptyLine = (cells: string[]) => cells.every((c) => c.trim() === "");

// 전각 숫자(１２)는 NFKC로 ASCII가 된다. 이름에는 쓰지 않는다(호환 문자가 바뀔 수 있다).
const normalizeNumberCell = (cell: string) => cell.normalize("NFKC").trim();

function normalizeName(cell: string): string {
  return cell.normalize("NFC").trim().replace(/\s+/g, " ");
}

/** 이름 한 칸을 정리하고 검사한다. 붙여넣기·xlsx·단건 API가 같은 규칙을 쓴다. 메시지에는 이름을 싣지 않는다. */
export function checkName(cell: string): { name: string } | { error: string } {
  const name = normalizeName(cell);
  if (name === "") return { error: "이름이 비어 있습니다." };
  // \p{C}: 제어 문자·서식 문자(제로 폭 공백 등). 눈에 보이지 않는 문자는 이름으로 받지 않는다.
  if (/\p{C}/u.test(name)) return { error: "이름에 쓸 수 없는 문자가 있습니다." };
  if ([...name].length > MAX_NAME_LENGTH) return { error: `이름은 ${MAX_NAME_LENGTH}자 이하여야 합니다.` };
  return { name };
}

function stripQuotes(cell: string): string {
  const trimmed = cell.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

/** 한 줄을 칸으로 나눈다: 탭이 있으면 탭, 없으면 쉼표(전각 쉼표 포함), 둘 다 없으면 첫 공백 덩어리에서 둘로. */
function splitLine(raw: string): string[] {
  const line = raw.replace(/，/g, ",");
  if (line.includes("\t")) return line.split("\t").map(stripQuotes);
  if (line.includes(",")) return line.split(",").map(stripQuotes);
  const match = /^\s*(\S+)\s+(.+?)\s*$/.exec(line);
  return match ? [match[1], match[2]] : [line.trim()];
}

export function parseRosterText(text: string): ParsedRoster {
  const lines = text.replace(BOM_PATTERN, "").split(/\r\n|\n|\r/);
  return parseRosterLines(lines.map((raw, index) => ({ line: index + 1, cells: splitLine(raw) })));
}

export function parseRosterLines(lines: RawRosterLine[]): ParsedRoster {
  const rows: RosterRow[] = [];
  const issues: RosterIssue[] = [];
  const firstLineOf = new Map<number, number>();
  let seenContent = false;
  let dataLines = 0;

  for (const { line, cells } of lines) {
    if (isEmptyLine(cells)) continue;
    const isFirst = !seenContent;
    seenContent = true;

    const numberCell = normalizeNumberCell(cells[0] ?? "");
    // 머리글 행: 첫 내용 줄이 번호/순번 같은 머리글 단어로 시작하면 건너뛴다. 이름 열만 있는 줄을 머리글로 오해하지 않는다.
    if (isFirst && HEADER_WORDS.test(numberCell)) continue;

    if (dataLines >= MAX_ROSTER_ROWS) {
      issues.push({ line, message: `한 번에 ${MAX_ROSTER_ROWS}줄까지만 반영할 수 있습니다.` });
      break;
    }
    dataLines++;
    if (cells.length < 2) {
      issues.push({ line, message: "번호와 이름 두 열이 필요합니다." });
      continue;
    }
    // 3번째 이후 칸에 내용이 있으면 이름 속 쉼표·탭이거나 열이 하나 더 있는 파일이다. 조용히 버리지 않고 알린다.
    if (cells.slice(2).some((c) => c.trim() !== "")) {
      issues.push({ line, message: "번호와 이름 두 칸만 있어야 합니다. 칸이 더 있습니다(이름 안에 쉼표나 탭이 있는지 확인하세요)." });
      continue;
    }
    if (!NUMBER_SHAPE.test(numberCell)) {
      issues.push({ line, message: "번호가 숫자가 아닙니다." });
      continue;
    }
    const number = Number(numberCell);
    if (number < MIN_STUDENT_NUMBER || number > MAX_STUDENT_NUMBER) {
      issues.push({ line, message: `번호는 ${MIN_STUDENT_NUMBER}~${MAX_STUDENT_NUMBER} 사이여야 합니다.` });
      continue;
    }
    const checked = checkName(cells[1]);
    if ("error" in checked) {
      issues.push({ line, message: checked.error });
      continue;
    }
    const earlier = firstLineOf.get(number);
    if (earlier !== undefined) {
      issues.push({ line, message: `번호 ${number}이(가) ${earlier}줄과 중복됩니다.` });
      continue;
    }
    firstLineOf.set(number, line);
    rows.push({ number, name: checked.name });
  }
  return { rows, issues };
}
