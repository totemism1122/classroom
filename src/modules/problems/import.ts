import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { readLimitedBytes } from "@/lib/body";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { record } from "@/modules/audit";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { invalid } from "@/modules/courses/input";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { PROBLEM_IMPORT_MAX_BYTES } from "./import-limits";
import { assignSorts, parseProblemLines, type ImportIssue, type ParsedProblemImport } from "./import-parse";
import { readProblemLines } from "./import-xlsx";
import { lockUnit } from "./problems";
import { findOwnUnit, guardConflict } from "./units";

// 문항 xlsx 일괄 등록 서비스(ADR 0018 이력 #53). 미리보기(preview)는 아무것도 쓰지 않고, 반영(apply)은 오류 행이 하나라도 있으면 전체를 거부하고
// 소단원 행을 잠근 한 트랜잭션에서 모두 만든다(문항 추가·순서 변경과 같은 잠금 순서: 소단원 → 문항). 새 문항은 비공개로 시작하고 각 난이도의 기존 문항 뒤에 붙는다.
// 소단원은 `unit: { courseId, course: { teacherId } }`로 다시 확인한다(findOwnUnit). 그림은 받지 않으므로 problem_images·blob을 건드리지 않는다.

const unsupportedType = () => new HttpError(415, "xlsx 파일만 올릴 수 있습니다.", "unsupported_media_type");

/** 요청 본문에서 문항을 읽는다: xlsx 바이트(Content-Type이 xlsx) 1MB까지. 읽기 전용 학년도·소단원 소속은 서비스가 본다. */
export async function readProblemImportRequest(req: Request): Promise<ParsedProblemImport> {
  assertSameSiteRequest(req);
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== XLSX_CONTENT_TYPE) throw unsupportedType();
  return parseProblemLines(await readProblemLines(await readLimitedBytes(req, PROBLEM_IMPORT_MAX_BYTES)));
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

export async function applyProblemImport(teacherId: string, courseId: string, unitId: string, parsed: ParsedProblemImport): Promise<ProblemImportResult> {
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
        data: planned.map((row) => ({ unitId, difficulty: row.difficulty, bodyMd: row.bodyMd, answerMd: row.answerMd, solutionMd: row.solutionMd, sort: row.sort, published: false })),
      });
      const counts = countByDifficulty(planned);
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "problem.import", target: unitId, meta: { created: planned.length, ...counts } }, tx);
      return { created: planned.length, counts };
    }),
  );
}
