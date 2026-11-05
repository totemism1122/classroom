import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { readLimitedBytes } from "@/lib/body";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { record } from "@/modules/audit";
import { invalid } from "@/modules/courses/input";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { PROBLEM_IMPORT_ANALYZE_BUDGET_MS, PROBLEM_IMPORT_MAX_BYTES } from "./import-limits";
import { assignSorts, parseProblemLines, type ImportIssue, type InspectFn, type ParsedProblemImport, type RawProblemLine } from "./import-parse";
import { readProblemLines } from "./import-xlsx";
import { lockUnit } from "./problems";
import { RENDER_VERSION } from "./render";
import { renderHttpError } from "./render-cache";
import { analyzeMarkdown, MarkdownTimeoutError } from "./render-pool";
import { findOwnUnit, guardConflict } from "./units";

// 문항 xlsx 일괄 등록 서비스(ADR 0018 이력 #53). 미리보기(preview)는 아무것도 쓰지 않고, 반영(apply)은 오류 행이 하나라도 있으면 전체를 거부하고
// 소단원 행을 잠근 한 트랜잭션에서 모두 만든다(문항 추가·순서 변경과 같은 잠금 순서: 소단원 → 문항). 새 문항은 비공개로 시작하고 각 난이도의 기존 문항 뒤에 붙는다.
// 소단원은 `unit: { courseId, course: { teacherId } }`로 다시 확인한다(findOwnUnit). 그림은 받지 않으므로 problem_images·blob을 건드리지 않는다.

const unsupportedType = () => new HttpError(415, "xlsx 파일만 올릴 수 있습니다.", "unsupported_media_type");

/**
 * 파일을 읽기 전에 부르는 대상 확인: 내 강좌의 소단원이 아니면 404, 읽기 전용 학년도면 409.
 * 남의 소단원이나 닫힌 학년도에 대해 파일을 읽고 파싱하는 비용을 쓰지 않으려는 것이다(preview·apply가 같은 검사를 다시 한다).
 */
export async function assertImportTarget(teacherId: string, courseId: string, unitId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await findOwnUnit(db, teacherId, courseId, unitId);
}

const NO_VIOLATION = { violation: null, refs: [] };
const TOO_COMPLEX = { violation: { message: "글이 너무 복잡해 처리할 수 없습니다." }, refs: [] };
const OUT_OF_TIME = { violation: { message: "분석에 쓸 수 있는 시간을 넘어 이 칸은 검사하지 못했습니다. 문항 수를 줄여 나눠서 올려 주세요." }, refs: [] };

/** 분석을 마친 파일: 행·오류와, 칸의 마크다운 → 렌더한 HTML(그림은 받지 않으므로 자리표시자가 없다). apply가 HTML을 문항과 함께 저장한다. */
export type AnalyzedProblemImport = ParsedProblemImport & { htmls: ReadonlyMap<string, string> };

/**
 * 읽은 줄을 행과 오류로 나눈다. 칸의 검사와 렌더는 메인 스레드가 아니라 worker 풀에서 한다(ADR 0020): 첫 파싱으로 분석할 칸을 모으고(같은 글은 한 번), 칸마다 **차례로**(동시에 하나, 풀의 대기열 8을
 * 채우지 않는다) 풀에서 분석한 뒤 그 결과로 다시 파싱한다(파싱은 100행이라 싸다). 분석은 저장 API와 같은 검사 + 렌더라서 편집기가 400으로 막는 글(검사는 통과해도 렌더가 시간 제한을 넘는 글)은
 * 여기서도 그 칸의 오류이고, 통과한 칸의 HTML은 apply가 문항과 함께 저장한다(학생 첫 읽기가 렌더하지 않는다). preview도 같은 분석을 거쳐야 오류 표시가 apply와 일치하므로 HTML은 버려진다
 * (요청이 따로라 넘길 수 없다. apply는 원자성 때문에 파일을 다시 읽는다). 파일 전체에도 시간 상한이 있어(PROBLEM_IMPORT_ANALYZE_BUDGET_MS) 넘으면 남은 칸은 풀을 부르지 않고 오류로 알린다.
 * 대기열 초과는 503이고, 요청이 끊기면(signal) 멈춘다.
 */
export async function parseProblemImport(lines: RawProblemLine[], signal?: AbortSignal): Promise<AnalyzedProblemImport> {
  const wanted = new Set<string>();
  parseProblemLines(lines, (value) => {
    wanted.add(value);
    return NO_VIOLATION;
  });
  const results = new Map<string, ReturnType<InspectFn>>();
  const htmls = new Map<string, string>();
  const started = performance.now();
  for (const value of wanted) {
    if (value === "") {
      results.set(value, NO_VIOLATION);
    } else if (performance.now() - started > PROBLEM_IMPORT_ANALYZE_BUDGET_MS) {
      results.set(value, OUT_OF_TIME);
    } else {
      try {
        const analyzed = await analyzeMarkdown(value, "none", signal); // 그림은 받지 않는다: refs가 있으면 파서가 오류로 보고한다
        results.set(value, analyzed);
        htmls.set(value, analyzed.html);
      } catch (error) {
        if (!(error instanceof MarkdownTimeoutError)) renderHttpError(error);
        results.set(value, TOO_COMPLEX);
      }
    }
  }
  return { ...parseProblemLines(lines, (value) => results.get(value) ?? NO_VIOLATION), htmls };
}

/** 요청 본문에서 문항을 읽고 분석한다: xlsx 바이트(Content-Type이 xlsx) 1MB까지. 같은 사이트 요청 확인(CSRF)은 라우트가 이 앞에서 한다. */
export async function readProblemImportRequest(req: Request): Promise<AnalyzedProblemImport> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== XLSX_CONTENT_TYPE) throw unsupportedType();
  return parseProblemImport(await readProblemLines(await readLimitedBytes(req, PROBLEM_IMPORT_MAX_BYTES)), req.signal);
}

type Counts = Record<ProblemDifficulty, number>;
const countByDifficulty = (rows: { difficulty: ProblemDifficulty }[]): Counts => {
  const counts: Counts = { low: 0, mid: 0, high: 0 };
  for (const row of rows) counts[row.difficulty]++;
  return counts;
};

/** 난이도별 현재 최대 sort(문항이 없으면 0). */
async function maxSorts(client: Pick<Prisma.TransactionClient, "problem">, unitId: string): Promise<Counts> {
  const base: Counts = { low: 0, mid: 0, high: 0 };
  for (const row of await client.problem.groupBy({ by: ["difficulty"], where: { unitId }, _max: { sort: true } })) base[row.difficulty] = row._max.sort ?? 0;
  return base;
}

const EXCERPT_CHARS = 60;
const excerpt = (value: string) => {
  const flat = [...value.replace(/\s+/g, " ").trim()];
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS).join("")}…` : flat.join("");
};

export type ProblemImportPreview = {
  issues: ImportIssue[];
  canApply: boolean;
  /** 오류가 없는 행의 등록 계획(등록 후 순서 포함). 본문은 앞부분만 싣는다. */
  rows: { line: number; difficulty: ProblemDifficulty; sort: number; bodyExcerpt: string; answerExcerpt: string; solutionExcerpt: string }[];
  counts: Counts;
};

export async function previewProblemImport(teacherId: string, courseId: string, unitId: string, parsed: ParsedProblemImport): Promise<ProblemImportPreview> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await findOwnUnit(db, teacherId, courseId, unitId);
  const planned = assignSorts(parsed.rows, await maxSorts(db, unitId));
  return {
    issues: parsed.issues,
    canApply: parsed.issues.length === 0 && parsed.rows.length > 0,
    rows: planned
      .sort((a, b) => a.line - b.line)
      .map((row) => ({ line: row.line, difficulty: row.difficulty, sort: row.sort, bodyExcerpt: excerpt(row.bodyMd), answerExcerpt: excerpt(row.answerMd), solutionExcerpt: excerpt(row.solutionMd) })),
    counts: countByDifficulty(parsed.rows),
  };
}

export type ProblemImportResult = { created: number; counts: Counts };

export async function applyProblemImport(teacherId: string, courseId: string, unitId: string, parsed: AnalyzedProblemImport): Promise<ProblemImportResult> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  if (parsed.issues.length > 0) {
    throw new HttpError(400, "파일에 오류가 있어 하나도 등록하지 않았습니다. 미리보기에서 오류를 고친 뒤 다시 시도해 주세요.", "invalid_import");
  }
  if (parsed.rows.length === 0) throw invalid("등록할 문항이 없습니다.");

  return guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, unitId);
      await findOwnUnit(tx, teacherId, courseId, unitId);
      const planned = assignSorts(parsed.rows, await maxSorts(tx, unitId));
      await tx.problem.createMany({
        data: planned.map((row) => ({
          unitId,
          difficulty: row.difficulty,
          bodyMd: row.bodyMd,
          answerMd: row.answerMd,
          solutionMd: row.solutionMd,
          // 분석 때 렌더해 둔 결과를 마크다운과 함께 쓴다(ADR 0020 4절). 그림이 없으므로 problem_images는 만들지 않는다.
          bodyHtml: parsed.htmls.get(row.bodyMd) ?? "",
          answerHtml: parsed.htmls.get(row.answerMd) ?? "",
          solutionHtml: parsed.htmls.get(row.solutionMd) ?? "",
          renderVersion: RENDER_VERSION,
          sort: row.sort,
          published: false,
        })),
      });
      const counts = countByDifficulty(planned);
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "problem.import", target: unitId, meta: { created: planned.length, ...counts } }, tx);
      return { created: planned.length, counts };
    }),
  );
}
