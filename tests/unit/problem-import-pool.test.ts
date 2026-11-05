import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseProblemImport } from "@/modules/problems/import";
import type { RawCell, RawProblemLine } from "@/modules/problems/import-parse";
import { TEST_BLOCK_SOURCE } from "@/modules/problems/render";
import { renderPoolStats } from "@/modules/problems/render-pool";

// 문항 일괄 등록의 마크다운 분석(검사 + 렌더)은 worker 풀에서, 칸마다 차례로, 파일 전체에 시간 상한을 두고 한다(ADR 0020).
// 시간 상한은 1초로 낮춰 쓴다: 풀의 칸당 제한(1.5초)을 넘는 칸 하나가 먼저 나오면 그 뒤 칸은 항상 상한을 넘은 뒤이므로 결정적이다.
vi.mock("@/modules/problems/import-limits", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/modules/problems/import-limits")>()), PROBLEM_IMPORT_ANALYZE_BUDGET_MS: 1_000 }));

const text = (value: string): RawCell => ({ text: value });
const header: RawProblemLine = { line: 1, cells: ["난이도", "본문", "정답", "해설", "순서"].map(text) };
const row = (line: number, body: string, answer = "", solution = ""): RawProblemLine => ({ line, cells: ["중", body, answer, solution, ""].map(text) });
/** 막히는 작업(시험 전용): 입력의 비용이 아니라 worker가 막혀 시간 제한(1.5초)에 걸린다(ADR 0020 7절) */
const BLOCK = TEST_BLOCK_SOURCE;
const SAFETY_NET = 60_000;

describe("parseProblemImport: 칸마다 풀에서 검사한다", () => {
  // worker의 첫 시작(1~2초)이 낮춘 시간 상한에 들어가 정상 파일을 오류로 만들지 않게 미리 띄워 둔다
  beforeAll(async () => {
    await parseProblemImport([header, row(2, "워밍업")]);
  }, SAFETY_NET);

  it("정상 파일은 풀에서 검사해 행으로 받고, 같은 글은 한 번만 검사한다", async () => {
    const before = renderPoolStats.runs;
    const parsed = await parseProblemImport([header, row(2, "본문 하나", "정답", "해설"), row(3, "본문 둘", "정답", "해설")]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows.map((r) => r.line)).toEqual([2, 3]);
    expect(parsed.htmls.get("본문 하나")).toBe("<p>본문 하나</p>"); // apply가 문항과 함께 저장할 렌더 결과
    expect(parsed.htmls.get("")).toBeUndefined(); // 빈 칸은 풀을 거치지 않는다
    expect(renderPoolStats.runs - before, "본문 2 + 정답 1 + 해설 1(같은 글은 한 번, 빈 칸은 부르지 않는다)").toBe(4);
  }, SAFETY_NET);

  it("비용 상한 위반은 그 칸의 오류로 돌아온다(풀의 검사가 render.ts와 같은 안내를 준다)", async () => {
    const parsed = await parseProblemImport([header, row(2, "정상"), row(3, `${"> ".repeat(40)}깊다`)]);
    expect(parsed.rows.map((r) => r.line)).toEqual([2]);
    expect(parsed.issues).toEqual([{ line: 3, message: "본문: 인용·목록 등의 중첩이 32단계를 넘습니다. 중첩을 줄여 주세요." }]);
  }, SAFETY_NET);

  it("풀의 시간 제한을 넘는 칸은 오류이고, 파일 전체의 시간 상한을 넘으면 남은 칸은 검사하지 못했다는 오류다(나머지 칸에 시간을 더 쓰지 않는다)", async () => {
    const before = renderPoolStats.runs;
    const parsed = await parseProblemImport([header, row(2, BLOCK), row(3, "뒤 칸 하나"), row(4, "뒤 칸 둘")]);
    expect(parsed.rows).toEqual([]);
    expect(parsed.issues.map((i) => `${i.line}:${i.message}`)).toEqual([
      "2:본문: 글이 너무 복잡해 처리할 수 없습니다.",
      "3:본문: 분석에 쓸 수 있는 시간을 넘어 이 칸은 검사하지 못했습니다. 문항 수를 줄여 나눠서 올려 주세요.",
      "4:본문: 분석에 쓸 수 있는 시간을 넘어 이 칸은 검사하지 못했습니다. 문항 수를 줄여 나눠서 올려 주세요.",
    ]);
    expect(renderPoolStats.runs - before, "시간 상한을 넘은 뒤의 칸은 풀을 부르지 않는다").toBe(1);
  }, SAFETY_NET);

  it("이미 끊긴 요청은 풀을 부르지 않고 멈춘다", async () => {
    const before = renderPoolStats.runs;
    await expect(parseProblemImport([header, row(2, "본문")], AbortSignal.abort())).rejects.toMatchObject({ code: "aborted" });
    expect(renderPoolStats.runs - before).toBe(1); // 호출은 받지만 풀에 넣지 않는다
  }, SAFETY_NET);
});
