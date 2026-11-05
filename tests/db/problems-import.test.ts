import ExcelJS from "exceljs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as importPost } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/import/route";
import { GET as templateGet } from "@/app/api/admin/courses/[courseId]/units/[unitId]/problems/template.xlsx/route";
import { API_CSP } from "@/lib/csp";
import { db } from "@/lib/db";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { createSession } from "@/modules/auth/session";
import { PROBLEM_IMPORT_MAX_BYTES, PROBLEM_IMPORT_MAX_ROWS } from "@/modules/problems/import-limits";
import { MARKDOWN_LIMITS, PROBLEM_FIELD_MAX_CHARS, RENDER_VERSION, TEST_BLOCK_SOURCE } from "@/modules/problems/render";
import { definedName, FULL, listValidation, mergeCells, plainWorkbook, tamper } from "../support/xlsx-tamper";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 문항 xlsx 일괄 등록(이슈 #53, ADR 0018 이력 #53). 라우트 핸들러를 실제 DB로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
// 원자성 시험: apply 트랜잭션 안에서 audit 기록이 실패하게 만들 수 있도록 record를 감싼다(평소에는 원래 함수를 그대로 부른다).
const audit = vi.hoisted(() => ({ failNext: false }));
vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();
  return {
    ...actual,
    record: (...args: Parameters<typeof actual.record>) => {
      if (audit.failNext && args[0].action === "problem.import") {
        audit.failNext = false;
        throw new Error("audit 실패(시험용)");
      }
      return actual.record(...args);
    },
  };
});

// 분석 시간 상한을 사실상 끈다: 300번 분석(100문항 × 세 칸)이 CI 부하에서 벽시계 상한에 걸려 간헐 실패하지 않게 한다. 상한 동작은 tests/unit/problem-import-pool.test.ts가 결정적으로 본다.
vi.mock("@/modules/problems/import-limits", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/modules/problems/import-limits")>()), PROBLEM_IMPORT_ANALYZE_BUDGET_MS: 3_600_000 }));
// 렌더 시간 초과를 결정적으로 만든다: 지정한 글의 분석(검사+렌더)만 풀의 시간 초과로 끝나게 하고 나머지는 그대로 부른다(ADR 0020).
const pool = vi.hoisted(() => ({ timeoutFor: null as string | null }));
vi.mock("@/modules/problems/render-pool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/problems/render-pool")>();
  return {
    ...actual,
    analyzeMarkdown: (...args: Parameters<typeof actual.analyzeMarkdown>) => {
      if (args[0] === pool.timeoutFor) return Promise.reject(new actual.MarkdownTimeoutError());
      return actual.analyzeMarkdown(...args);
    },
  };
});

const call = routeCaller((token) => (cookie.token = token));

let world: World;
let sA: string; // 교사 A(owner) - courseA
let sB: string; // 교사 B - courseB
let stA: string; // 학생 A1
let courseA: string;
let courseB: string;
let adminA: string;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
  courseA = world.courseA.id;
  courseB = world.courseB.id;
  adminA = `/api/admin/courses/${courseA}`;
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  audit.failNext = false;
  pool.timeoutFor = null;
  await resetRuntime();
  await db.problem.deleteMany();
  await db.unit.deleteMany();
  sA = (await createSession({ teacherId: world.teacherA.id, mfaPending: false })).token;
  sB = (await createSession({ teacherId: world.teacherB.id, mfaPending: false })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const makeUnit = (courseId = courseA) => db.unit.create({ data: { courseId, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1 } });
const problemsOf = (unitId: string) => db.problem.findMany({ where: { unitId }, orderBy: [{ difficulty: "asc" }, { sort: "asc" }] });

type Cells = (string | number | null | Date | { formula: string; result?: number })[];
const HEADER: Cells = ["난이도", "본문", "정답", "해설", "순서"];
async function xlsx(...rows: Cells[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("문항");
  for (const row of rows) ws.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const file = (...rows: Cells[]) => xlsx(HEADER, ...rows);

const run = (as: string | undefined, unitId: string, mode: string | null, bytes: Buffer | Uint8Array, opts: { courseId?: string; type?: string | null; headers?: Record<string, string> } = {}) => {
  const courseId = opts.courseId ?? courseA;
  return call(importPost, "POST", `/api/admin/courses/${courseId}/units/${unitId}/problems/import`, {
    as,
    params: { courseId, unitId },
    query: mode === null ? "" : `?mode=${mode}`,
    raw: bytes as BodyInit,
    type: opts.type === undefined ? XLSX_CONTENT_TYPE : opts.type,
    headers: opts.headers,
  });
};
const preview = (unitId: string, bytes: Buffer) => run(sA, unitId, "preview", bytes);
const apply = (unitId: string, bytes: Buffer) => run(sA, unitId, "apply", bytes);

describe("미리보기(preview)", () => {
  it("등록 계획과 행별 오류를 돌려주고 DB에는 아무것도 쓰지 않는다 (감사 기록 포함)", async () => {
    const unit = await makeUnit();
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "기존", sort: 4, published: true } });
    const before = await dbSnapshot();
    const res = await preview(unit.id, await file(["하", "문항 가", "답", "풀이", 2], ["하", "문항 나", "", "", 1], ["상", "문항 다", "", "", ""], ["이상한", "오류 행", "", "", ""], [null, null, null, null, null]));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = (await json(res)) as Json;
    expect(data).toMatchObject({ mode: "preview", canApply: false, counts: { low: 2, mid: 0, high: 1 } });
    expect(data.issues).toEqual([{ line: 5, message: "난이도: 하·중·상 중 하나여야 합니다." }]);
    // 기존 하 문항(sort 4) 뒤에 붙고 순서 칸이 작은 행이 앞이다
    expect(data.rows.map((r: Json) => [r.line, r.difficulty, r.sort, r.bodyExcerpt])).toEqual([
      [2, "low", 6, "문항 가"],
      [3, "low", 5, "문항 나"],
      [4, "high", 1, "문항 다"],
    ]);
    expect(await dbSnapshot()).toBe(before);
  });

  it("오류가 없으면 canApply, 본문 발췌는 60자로 줄인다", async () => {
    const unit = await makeUnit();
    const data = (await json(await preview(unit.id, await file(["중", "가".repeat(100), "", "", ""])))) as Json;
    expect(data.canApply).toBe(true);
    expect(data.rows[0].bodyExcerpt).toBe(`${"가".repeat(60)}…`);
  });

  it("문항이 하나도 없으면 canApply가 아니다", async () => {
    const unit = await makeUnit();
    const data = (await json(await preview(unit.id, await file()))) as Json;
    expect(data).toMatchObject({ canApply: false, issues: [], rows: [] });
  });
});

describe("반영(apply)", () => {
  it("모든 문항을 비공개로, 난이도별 기존 문항 뒤에 순서 칸대로 만들고 감사 기록에는 개수만 남긴다", async () => {
    const unit = await makeUnit();
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "기존", sort: 7, published: true } });
    const res = await apply(unit.id, await file(["하", "문항 가", "$3x$", "풀이", 2], ["하", "문항 나", "", "", 1], ["중", "문항 다", "", "", ""], ["상", "문항 라", "", "", ""]));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ mode: "apply", created: 4, counts: { low: 2, mid: 1, high: 1 } });

    const rows = await problemsOf(unit.id);
    expect(rows.map((p) => [p.difficulty, p.sort, p.bodyMd, p.published])).toEqual([
      ["low", 7, "기존", true], // 기존 문항은 그대로
      ["low", 8, "문항 나", false],
      ["low", 9, "문항 가", false],
      ["mid", 1, "문항 다", false],
      ["high", 1, "문항 라", false],
    ]);
    expect(rows.find((p) => p.bodyMd === "문항 가")).toMatchObject({ answerMd: "$3x$", solutionMd: "풀이", copiedFromId: null });
    expect(await db.problemImage.count()).toBe(0);

    const log = await db.auditLog.findFirstOrThrow({ where: { action: "problem.import" } });
    expect(log).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: courseA, target: unit.id, meta: { created: 4, low: 2, mid: 1, high: 1 } });
    expect(JSON.stringify(log)).not.toContain("문항 가");
  });

  it("등록한 문항은 렌더 결과(HTML 열)와 render_version이 채워진 채 저장된다(학생 첫 읽기가 렌더하지 않는다, ADR 0020)", async () => {
    const unit = await makeUnit();
    expect((await apply(unit.id, await file(["하", "**굵게** 본문", "$x^2$", "해설 글", ""], ["상", "둘째", "", "", ""]))).status).toBe(200);
    const rows = await problemsOf(unit.id);
    expect(rows.map((p) => p.renderVersion)).toEqual([RENDER_VERSION, RENDER_VERSION]);
    const first = rows.find((p) => p.bodyMd === "**굵게** 본문")!;
    expect(first.bodyHtml).toBe("<p><strong>굵게</strong> 본문</p>");
    expect(first.answerHtml).toContain('class="katex"');
    expect(first.solutionHtml).toBe("<p>해설 글</p>");
    expect(rows.find((p) => p.bodyMd === "둘째")).toMatchObject({ bodyHtml: "<p>둘째</p>", answerHtml: "", solutionHtml: "" });
  });

  it("검사는 통과하지만 렌더가 시간 초과인 칸은 그 행의 오류이고, apply는 전체를 거부한다(편집기가 400으로 막는 글이 일괄 등록으로 들어가지 않는다)", async () => {
    const unit = await makeUnit();
    pool.timeoutFor = "렌더가 너무 오래 걸리는 글";
    const bytes = await file(["하", "정상 문항", "", "", ""], ["중", "본문", "", pool.timeoutFor, ""]);
    const data = (await json(await preview(unit.id, bytes))) as Json;
    expect(data.canApply).toBe(false);
    expect(data.issues).toEqual([{ line: 3, message: "해설: 글이 너무 복잡해 처리할 수 없습니다." }]);
    const res = await apply(unit.id, bytes);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_import");
    expect(await db.problem.count()).toBe(0);
  });

  it("오류 행이 하나라도 있으면 400(invalid_import)으로 전체를 거부하고 유효한 행도 만들지 않는다", async () => {
    const unit = await makeUnit();
    const res = await apply(unit.id, await file(["하", "좋은 문항", "", "", ""], ["x", "나쁜 문항", "", "", ""], ["상", "또 좋은 문항", "", "", ""]));
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_import");
    expect(await db.problem.count()).toBe(0);
    expect(await db.auditLog.count({ where: { action: "problem.import" } })).toBe(0);
  });

  it("문항이 없는 파일은 400이다", async () => {
    const unit = await makeUnit();
    expect((await apply(unit.id, await file())).status).toBe(400);
  });

  it("한 트랜잭션: 만든 뒤 감사 기록이 실패하면 문항도 모두 되돌려진다", async () => {
    const unit = await makeUnit();
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "기존", sort: 1, published: true } });
    audit.failNext = true;
    const res = await apply(unit.id, await file(["하", "가", "", "", ""], ["중", "나", "", "", ""], ["상", "다", "", "", ""]));
    expect(res.status).toBe(500);
    expect(audit.failNext).toBe(false); // 실제로 트랜잭션 안에서 실패 지점까지 갔다
    expect((await problemsOf(unit.id)).map((p) => p.bodyMd)).toEqual(["기존"]);
  });

  it("같은 소단원에 동시에 반영해도 순서가 겹치거나 빠지지 않는다 (소단원 잠금)", async () => {
    const unit = await makeUnit();
    const [one, two] = await Promise.all([
      apply(unit.id, await file(["하", "a1", "", "", ""], ["하", "a2", "", "", ""])),
      apply(unit.id, await file(["하", "b1", "", "", ""], ["하", "b2", "", "", ""])),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    const sorts = (await problemsOf(unit.id)).map((p) => p.sort);
    expect(sorts).toEqual([1, 2, 3, 4]);
  });

  it("같은 파일을 두 번 반영하면 두 번 다 만든다(중복 검사는 하지 않는다)", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "같은 문항", "", "", ""]);
    expect((await apply(unit.id, bytes)).status).toBe(200);
    expect((await apply(unit.id, bytes)).status).toBe(200);
    expect(await db.problem.count({ where: { unitId: unit.id } })).toBe(2);
  });
});

describe("저장 검사는 문항 API와 같다 (행별 오류, apply는 전체 거부)", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const wide = `|${" a |".repeat(MARKDOWN_LIMITS.maxTableColumns + 1)}\n|${"---|".repeat(MARKDOWN_LIMITS.maxTableColumns + 1)}`;
  const bad: [string, Cells, string][] = [
    ["필드 길이", ["하", "가".repeat(PROBLEM_FIELD_MAX_CHARS + 1), "", "", ""], "본문: 20,000자 이하여야 합니다."],
    ["표 열 상한", ["하", wide, "", "", ""], "본문: 표는 열 20개, 칸 전체 2,000개 이하여야 합니다."],
    ["수식 매크로 정의", ["하", "본문", "$\\def\\a{x}\\a$", "", ""], "정답: 수식에서 매크로 정의는 쓸 수 없습니다."],
    ["수식 글자 합계", ["하", "본문", "", `$${"x".repeat(1999)}$ $${"y".repeat(1999)}$`, ""], "해설: 수식은 한 필드에 모두 3,000자 이하여야 합니다."],
    ["중첩 상한", ["하", `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 2)}깊다`, "", "", ""], "본문: 인용·목록 등의 중첩이 32단계를 넘습니다. 중첩을 줄여 주세요."],
    ["그림 참조", ["하", `![그림](blob:${id})`, "", "", ""], "본문: 일괄 등록에서는 그림을 받지 않습니다. 그림은 편집기에서 추가하세요."],
    ["수식 셀", ["하", { formula: "1+1", result: 2 }, "", "", ""], "본문: 수식 셀은 받을 수 없습니다. 수식이 아니라 글자를 그대로 입력하세요."],
    ["날짜 셀", ["하", "본문", new Date(Date.UTC(2026, 2, 4)), "", ""], "정답: 날짜로 바뀐 셀입니다. 칸 서식을 '텍스트'로 바꾼 뒤 다시 입력하세요."],
  ];

  it.each(bad)("%s: preview는 그 행의 오류를 보고하고 apply는 아무것도 만들지 않는다", async (_name, row, message) => {
    const unit = await makeUnit();
    const bytes = await file(["상", "정상 문항", "", "", ""], row);
    const data = (await json(await preview(unit.id, bytes))) as Json;
    expect(data.canApply).toBe(false);
    expect(data.issues).toEqual([{ line: 3, message }]);
    expect(data.rows.map((r: Json) => r.line)).toEqual([2]);
    const res = await apply(unit.id, bytes);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_import");
    expect(await db.problem.count()).toBe(0);
  });

  it("100문항 × 세 칸(검사 300번)도 풀 대기열(503)에 걸리지 않고 통과한다 (칸마다 차례로 검사한다, ADR 0020)", async () => {
    const unit = await makeUnit();
    const rows = Array.from({ length: PROBLEM_IMPORT_MAX_ROWS }, (_, i): Cells => ["중", `문항 ${i} $x^2$`, `정답 ${i}`, `해설 ${i}`, ""]);
    const res = await apply(unit.id, await file(...rows));
    expect(res.status).toBe(200);
    expect(await db.problem.count({ where: { unitId: unit.id } })).toBe(PROBLEM_IMPORT_MAX_ROWS);
  }, 120_000);

  it("풀의 시간 제한을 넘는 칸(막히는 작업)은 그 행의 오류이고 apply는 아무것도 만들지 않는다", async () => {
    const unit = await makeUnit();
    const bytes = await file(["상", "정상 문항", "", "", ""], ["하", TEST_BLOCK_SOURCE, "", "", ""]);
    const data = (await json(await preview(unit.id, bytes))) as Json;
    expect(data.canApply).toBe(false);
    expect(data.issues).toEqual([{ line: 3, message: "본문: 글이 너무 복잡해 처리할 수 없습니다." }]);
    expect((await apply(unit.id, bytes)).status).toBe(400);
    expect(await db.problem.count()).toBe(0);
  }, 60_000);

  it("문항 100개는 통과하고 101개째는 오류다", async () => {
    const unit = await makeUnit();
    const rows = Array.from({ length: PROBLEM_IMPORT_MAX_ROWS }, (_, i): Cells => ["중", `문항 ${i}`, "", "", ""]);
    expect((await apply(unit.id, await file(...rows))).status).toBe(200);
    expect(await db.problem.count({ where: { unitId: unit.id } })).toBe(PROBLEM_IMPORT_MAX_ROWS);
    const over = (await json(await preview(unit.id, await file(...rows, ["중", "넘침", "", "", ""])))) as Json;
    expect(over.canApply).toBe(false);
    expect(over.issues).toEqual([{ line: PROBLEM_IMPORT_MAX_ROWS + 2, message: "한 번에 100문항까지만 등록할 수 있습니다." }]);
  });
});

describe("요청 검사", () => {
  it("mode가 없거나 틀리면 400, xlsx가 아닌 Content-Type은 415, 깨진 파일은 400, 1MB를 넘으면 413", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "가", "", "", ""]);
    expect((await run(sA, unit.id, null, bytes)).status).toBe(400);
    expect((await run(sA, unit.id, "delete", bytes)).status).toBe(400);
    expect((await run(sA, unit.id, "apply", bytes, { type: "application/json" })).status).toBe(415);
    expect((await run(sA, unit.id, "apply", bytes, { type: null })).status).toBe(415);
    expect((await run(sA, unit.id, "apply", new Uint8Array([1, 2, 3]))).status).toBe(400);
    expect((await run(sA, unit.id, "apply", new Uint8Array(PROBLEM_IMPORT_MAX_BYTES + 1))).status).toBe(413);
    expect(await db.problem.count()).toBe(0);
  });

  it("전체 범위 데이터 유효성·정의된 이름이 든 작은 파일도 서버가 죽지 않고 빠르게 읽힌다(값만 읽는다)", async () => {
    const unit = await makeUnit();
    const bytes = await tamper(await plainWorkbook([["하", "범위 폭주 파일", "", ""]], ["난이도", "본문", "정답", "해설"]), {
      sheet1: listValidation(FULL),
      workbookAfterSheets: definedName(`'s'!$A$1:$XFD$1048576`),
    });
    const started = Date.now();
    expect(((await json(await preview(unit.id, bytes))) as Json).canApply).toBe(true);
    expect((await apply(unit.id, bytes)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await problemsOf(unit.id)).map((p) => p.bodyMd)).toEqual(["범위 폭주 파일"]);
  });

  it("병합된 칸이 있으면 preview·apply 모두 400이고(안내 문구), 아무것도 만들지 않는다", async () => {
    const unit = await makeUnit();
    const bytes = await tamper(await plainWorkbook([["하", "본문", "정답", "해설"]], ["난이도", "본문", "정답", "해설"]), { sheet1: mergeCells(["B2:D2"]) });
    for (const mode of ["preview", "apply"]) {
      const res = await run(sA, unit.id, mode, bytes);
      expect(res.status).toBe(400);
      expect(((await json(res)) as Json).error.message).toBe("병합된 칸이 있습니다. 병합을 풀고 다시 올려 주세요.");
    }
    expect(await db.problem.count()).toBe(0);
  });

  it("다른 사이트의 요청은 403이다(CSRF)", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "가", "", "", ""]);
    expect((await run(sA, unit.id, "apply", bytes, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(await db.problem.count()).toBe(0);
  });

  it("존재하지 않는 소단원·형식이 틀린 소단원 id·내 강좌 경로의 남의 소단원은 404이고 아무것도 만들지 않는다", async () => {
    const unitB = await makeUnit(courseB);
    const bytes = await file(["하", "가", "", "", ""]);
    for (const mode of ["preview", "apply"]) {
      expect((await run(sA, crypto.randomUUID(), mode, bytes)).status).toBe(404);
      expect((await run(sA, "not-a-uuid", mode, bytes)).status).toBe(404);
      expect((await run(sA, unitB.id, mode, bytes)).status).toBe(404);
    }
    expect(await db.problem.count()).toBe(0);
  });

  it("소단원 확인(404)과 읽기 전용 확인(409)은 파일을 읽기 전에 한다: 깨진 본문·xlsx가 아닌 Content-Type이어도 그 오류가 먼저다", async () => {
    const unit = await makeUnit();
    const unitB = await makeUnit(courseB);
    const garbage = new Uint8Array([1, 2, 3]);
    expect((await run(sA, unitB.id, "apply", garbage)).status).toBe(404);
    expect((await run(sA, crypto.randomUUID(), "preview", garbage, { type: "application/json" })).status).toBe(404);
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    try {
      expect((await run(sA, unit.id, "apply", garbage)).status).toBe(409);
      expect((await run(sA, unit.id, "preview", garbage, { type: "application/json" })).status).toBe(409);
    } finally {
      await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: false } });
    }
  });

  it("읽기 전용 학년도는 preview·apply 모두 409다(양식 내려받기는 된다)", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "가", "", "", ""]);
    await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: true } });
    try {
      expect((await preview(unit.id, bytes)).status).toBe(409);
      const res = await apply(unit.id, bytes);
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("read_only");
      expect(await db.problem.count()).toBe(0);
      expect((await call(templateGet, "GET", `${adminA}/units/${unit.id}/problems/template.xlsx`, { as: sA, params: { courseId: courseA, unitId: unit.id } })).status).toBe(200);
    } finally {
      await db.schoolYear.update({ where: { id: world.year.id }, data: { readOnly: false } });
    }
  });
});

describe("권한", () => {
  it("교사 간 격리: 교사 B는 A의 강좌에서 양식·미리보기·반영 모두 403이고 DB는 그대로다(소유 교사 양성 대조 포함)", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "가", "", "", ""]);
    const params = { courseId: courseA, unitId: unit.id };
    const path = `${adminA}/units/${unit.id}/problems`;
    await expectOtherTeacherForbidden(
      [
        { name: "GET template.xlsx", handler: templateGet, method: "GET", path: `${path}/template.xlsx`, params },
        { name: "POST import preview", handler: importPost, method: "POST", path: `${path}/import`, params, query: "?mode=preview", body: {} },
        { name: "POST import apply", handler: importPost, method: "POST", path: `${path}/import`, params, query: "?mode=apply", body: {} },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    // 본문이 정상 xlsx여도 마찬가지다
    expect((await run(sB, unit.id, "apply", bytes)).status).toBe(403);
    expect(await db.problem.count()).toBe(0);
  });

  it("교사 A는 교사 B의 강좌에도 403이다", async () => {
    const unitB = await makeUnit(courseB);
    const bytes = await file(["하", "가", "", "", ""]);
    expect((await run(sA, unitB.id, "preview", bytes, { courseId: courseB })).status).toBe(403);
    expect((await run(sA, unitB.id, "apply", bytes, { courseId: courseB })).status).toBe(403);
    expect(await db.problem.count()).toBe(0);
  });

  it("무세션 401, 학생 세션 403, TOTP 전 단계 세션 403", async () => {
    const unit = await makeUnit();
    const bytes = await file(["하", "가", "", "", ""]);
    const pending = (await createSession({ teacherId: world.teacherA.id, mfaPending: true })).token;
    for (const [as, status] of [[undefined, 401], [stA, 403], [pending, 403]] as const) {
      expect((await run(as, unit.id, "preview", bytes)).status).toBe(status);
      expect((await run(as, unit.id, "apply", bytes)).status).toBe(status);
      expect((await call(templateGet, "GET", `${adminA}/units/${unit.id}/problems/template.xlsx`, { as, params: { courseId: courseA, unitId: unit.id } })).status).toBe(status);
    }
    expect(await db.problem.count()).toBe(0);
  });

  it("오류 응답에는 API CSP가 하나 붙는다", async () => {
    const unit = await makeUnit();
    const res = await run(undefined, unit.id, "apply", await file(["하", "가", "", "", ""]));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
  });
});

describe("양식 파일", () => {
  it("xlsx로 내려받고 헤더·예시 행이 있으며 그대로 올리면 모두 등록 가능하다", async () => {
    const unit = await makeUnit();
    const res = await call(templateGet, "GET", `${adminA}/units/${unit.id}/problems/template.xlsx`, { as: sA, params: { courseId: courseA, unitId: unit.id } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(XLSX_CONTENT_TYPE);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await res.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    expect(wb.worksheets.map((s) => s.name)).toEqual(["문항", "안내"]);
    expect(wb.worksheets[0].getRow(1).values).toEqual([undefined, "난이도", "본문", "정답", "해설", "순서"]);
    const data = (await json(await preview(unit.id, bytes))) as Json;
    expect(data).toMatchObject({ canApply: true, issues: [], counts: { low: 1, mid: 1, high: 1 } });
  });
});
