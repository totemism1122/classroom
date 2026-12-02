import type { Prisma } from "@/generated/prisma/client";
import type { ProblemImageField } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { RENDER_VERSION } from "./render";
import { analyzeMarkdown, MarkdownTimeoutError, RENDER_POOL_SIZE, renderMarkdownHtml, RenderAbortedError, RenderBusyError, RenderUnavailableError } from "./render-pool";

// 렌더 결과 캐시의 공통 자리(ADR 0020). 이 모듈은 서비스(problems·materials)와 worker의 백필이 함께 쓰므로 교사 서비스·auth 모듈을 가져오지 않는다(db·errors·render·render-pool만).
//  1) 풀의 오류를 HTTP 오류로 바꾼다(3절).
//     - 저장·미리보기: 시간 초과는 400 markdown_too_expensive, 비용 상한 위반은 그 코드의 400, 대기열 초과는 503 render_busy, worker 불가는 503 render_unavailable.
//     - 읽기 경로의 채움: 시간 초과는 풀이 원문 폴백을 돌려주므로 오류가 아니고, 대기열 초과·worker 불가만 503이다.
//  2) 저장·미리보기의 분석(analyzeField).
//  3) 캐시가 없는 행(render_version이 현재가 아님)의 채움(6절): ensureProblemRendered·renderStaleProblem·renderStaleMaterial.
//     같은 행의 채움은 프로세스 안에서 하나로 합치고(Map), 동시에 채우는 행은 FILL_CONCURRENCY개로 제한한다: 백필 전에 학생 30명이 같은 문항을 열어도 풀 대기열이 넘치지 않는다.

const busy = () => new HttpError(503, "서버가 바쁩니다. 잠시 뒤 다시 시도해 주세요.", "render_busy", { "Retry-After": "1" });
const unavailable = () => new HttpError(503, "글을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.", "render_unavailable", { "Retry-After": "5" });

/** 풀의 오류를 HTTP 오류로. label이 있으면 시간 초과 안내 앞에 붙인다("문항 본문: …"). 풀 오류가 아니면 그대로 던진다. */
export function renderHttpError(error: unknown, label?: string): never {
  if (error instanceof MarkdownTimeoutError) {
    throw new HttpError(400, `${label ? `${label}: ` : ""}글이 너무 복잡해 처리할 수 없습니다.`, "markdown_too_expensive");
  }
  if (error instanceof RenderBusyError) throw busy();
  if (error instanceof RenderUnavailableError) throw unavailable();
  if (error instanceof RenderAbortedError) throw new HttpError(400, "요청이 취소되었습니다.", "aborted"); // 클라이언트가 이미 떠났다(응답은 버려진다)
  throw error;
}

/**
 * 저장·미리보기 때 마크다운 필드 하나를 분석한다: 비용 상한을 넘으면 400, 아니면 참조한 그림(blob id)과 렌더 결과(그림은 자리표시자)를 준다.
 * 트랜잭션 밖에서 부른다(풀을 기다리는 동안 DB 잠금을 쥐지 않는다). 빈 글은 풀을 거치지 않는다. signal은 요청이 끊기면 대기열에서 빼는 데 쓴다.
 */
export async function analyzeField(source: string, images: "referenced" | "none", label: string, signal?: AbortSignal): Promise<{ refs: string[]; html: string }> {
  if (source === "") return { refs: [], html: "" };
  let result;
  try {
    result = await analyzeMarkdown(source, images, signal);
  } catch (error) {
    return renderHttpError(error, label);
  }
  if (result.violation) throw new HttpError(400, `${label}: ${result.violation.message}`, result.violation.code);
  return { refs: result.refs, html: result.html };
}

/** 읽기 경로의 채움용 렌더(캐시가 없는 행). 시간 초과는 원문 폴백, 대기열 초과는 503. */
async function renderForRead(source: string, allowedBlobIds: string[]): Promise<string> {
  if (source === "") return "";
  try {
    return await renderMarkdownHtml(source, allowedBlobIds);
  } catch (error) {
    return renderHttpError(error);
  }
}

// ---- 캐시가 없는 행의 채움 ----

/**
 * 동시에 채우는 행 수의 상한: 풀 worker를 하나는 남긴다(크기 2 이하면 1행). 행 하나는 세 필드를 **차례로** 렌더하므로 지연 채움이 풀에 동시에 올리는 작업은 많아야 풀 크기 - 1개다.
 * 백필 전에 학생이 몰려도 같은 시각의 교사 저장(필드 3개 동시 분석)이 대기열 8에 걸려 503이 나지 않는다.
 */
const FILL_CONCURRENCY = Math.max(1, RENDER_POOL_SIZE - 1);
let filling = 0;
const fillWaiters: (() => void)[] = [];
const inflight = new Map<string, Promise<unknown>>();

async function limited<T>(work: () => Promise<T>): Promise<T> {
  if (filling >= FILL_CONCURRENCY) await new Promise<void>((resolve) => fillWaiters.push(resolve)); // 자리는 넘겨받는다(아래 finally)
  else filling++;
  try {
    return await work();
  } finally {
    const next = fillWaiters.shift();
    if (next) next();
    else filling--;
  }
}

/** 같은 키의 채움이 진행 중이면 그 결과를 함께 받는다(실패도 함께 받는다). */
function once<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = inflight.get(key);
  if (running) return running as Promise<T>;
  const promise = limited(work).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

export type Htmls = { bodyHtml: string; answerHtml: string; solutionHtml: string };

export const RENDERABLE_SELECT = {
  id: true,
  bodyMd: true,
  answerMd: true,
  solutionMd: true,
  bodyHtml: true,
  answerHtml: true,
  solutionHtml: true,
  renderVersion: true,
  images: { select: { field: true, blobId: true } },
} satisfies Prisma.ProblemSelect;

export type RenderableRow = Prisma.ProblemGetPayload<{ select: typeof RENDERABLE_SELECT }>;

const FIELDS = ["body", "answer", "solution"] as const satisfies readonly ProblemImageField[];
export const htmlColumns = (htmls: Htmls) => ({ ...htmls, renderVersion: RENDER_VERSION });

/**
 * 캐시가 없는 문항(render_version이 현재가 아님)을 렌더해 같은 행에 되쓴다. 마크다운이 읽은 값 그대로일 때만 쓴다(그 사이 저장됐으면 건드리지 않는다).
 * 그림은 이 행의 problem_images에 등록된 것만 남긴다. 시간 초과는 원문 폴백(풀이 돌려주고 그 폴백도 되써서 같은 렌더를 반복하지 않는다), 대기열 초과는 503.
 * 현재 버전인 행은 그대로 돌려준다. 같은 행의 동시 호출은 하나로 합친다.
 */
export function ensureProblemRendered(row: RenderableRow): Promise<Htmls> {
  if (row.renderVersion === RENDER_VERSION) return Promise.resolve({ bodyHtml: row.bodyHtml, answerHtml: row.answerHtml, solutionHtml: row.solutionHtml });
  return once(`problem:${row.id}`, async () => {
    // 합치기는 진행 중인 채움에만 걸린다. 채움이 끝난 직후 옛 사본을 들고 온 요청이 같은 행을 다시 렌더하지 않도록(이슈 127) 여기서 다시 읽는다. 마크다운이 사본과 같을 때만 저장된 HTML을 쓴다(그 사이 저장됐으면 사본의 렌더).
    const current = await db.problem.findUnique({
      where: { id: row.id },
      select: { renderVersion: true, bodyMd: true, answerMd: true, solutionMd: true, bodyHtml: true, answerHtml: true, solutionHtml: true },
    });
    if (current?.renderVersion === RENDER_VERSION && current.bodyMd === row.bodyMd && current.answerMd === row.answerMd && current.solutionMd === row.solutionMd) {
      return { bodyHtml: current.bodyHtml, answerHtml: current.answerHtml, solutionHtml: current.solutionHtml };
    }
    const md = { body: row.bodyMd, answer: row.answerMd, solution: row.solutionMd };
    const rendered: string[] = [];
    for (const field of FIELDS) {
      rendered.push(
        await renderForRead(
          md[field],
          row.images.filter((image) => image.field === field).map((image) => image.blobId),
        ),
      );
    }
    const htmls = { bodyHtml: rendered[0], answerHtml: rendered[1], solutionHtml: rendered[2] };
    await db.problem.updateMany({
      where: { id: row.id, bodyMd: row.bodyMd, answerMd: row.answerMd, solutionMd: row.solutionMd, renderVersion: { not: RENDER_VERSION } },
      data: htmlColumns(htmls),
    });
    return htmls;
  });
}

/** 캐시가 없는 문항 하나의 HTML을 채운다(학생 읽기용: 평소에는 마크다운을 읽지 않고, 이 때만 읽는다). 그 사이 지워졌으면 404. */
export async function renderStaleProblem(problemId: string): Promise<Htmls> {
  const row = await db.problem.findUnique({ where: { id: problemId }, select: RENDERABLE_SELECT });
  if (!row) throw new HttpError(404, "문항을 찾을 수 없습니다.");
  return ensureProblemRendered(row);
}

/**
 * 캐시가 없는 자료(render_version이 현재가 아님)의 본문을 렌더해 같은 행에 되쓴다. 본문이 읽은 값 그대로일 때만 쓴다(그 사이 저장됐으면 건드리지 않는다).
 * 시간 초과는 원문 폴백(되써서 같은 렌더를 반복하지 않는다), 대기열 초과는 503. 같은 행의 동시 호출은 하나로 합친다. 자료는 그림을 쓸 수 없다.
 */
export function renderStaleMaterial(materialId: string): Promise<string> {
  return once(`material:${materialId}`, async () => {
    const row = await db.material.findUnique({ where: { id: materialId }, select: { bodyMd: true, renderVersion: true, bodyHtml: true } });
    if (!row) throw new HttpError(404, "자료을(를) 찾을 수 없습니다.");
    if (row.renderVersion === RENDER_VERSION) return row.bodyHtml;
    const bodyHtml = await renderForRead(row.bodyMd, []);
    await db.material.updateMany({ where: { id: materialId, bodyMd: row.bodyMd, renderVersion: { not: RENDER_VERSION } }, data: { bodyHtml, renderVersion: RENDER_VERSION } });
    return bodyHtml;
  });
}
