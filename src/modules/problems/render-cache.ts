import { HttpError } from "@/lib/errors";
import { analyzeMarkdown, MarkdownTimeoutError, renderMarkdownHtml, RenderBusyError, RenderUnavailableError } from "./render-pool";

// 문항·자료 서비스가 풀을 부르는 공통 자리(ADR 0020 3절): 풀의 오류를 HTTP 오류로 바꾼다.
//  - 저장·미리보기: 시간 초과는 400 markdown_too_expensive, 비용 상한 위반은 그 코드의 400, 대기열 초과·worker 불가는 503.
//  - 읽기 경로의 채움: 시간 초과는 풀이 원문 폴백을 돌려주므로 오류가 아니고, 대기열 초과·worker 불가만 503이다.

const busy = () => new HttpError(503, "서버가 바쁩니다. 잠시 뒤 다시 시도해 주세요.", "render_busy", { "Retry-After": "1" });
const unavailable = () => new HttpError(503, "글을 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.", "render_unavailable", { "Retry-After": "5" });

/** 풀의 오류를 HTTP 오류로. label이 있으면 시간 초과 안내 앞에 붙인다("문항 본문: …"). 풀 오류가 아니면 그대로 던진다. */
export function renderHttpError(error: unknown, label?: string): never {
  if (error instanceof MarkdownTimeoutError) {
    throw new HttpError(400, `${label ? `${label}: ` : ""}글이 너무 복잡해 처리할 수 없습니다.`, "markdown_too_expensive");
  }
  if (error instanceof RenderBusyError) throw busy();
  if (error instanceof RenderUnavailableError) throw unavailable();
  throw error;
}

/**
 * 저장·미리보기 때 마크다운 필드 하나를 분석한다: 비용 상한을 넘으면 400, 아니면 참조한 그림(blob id)과 렌더 결과(그림은 자리표시자)를 준다.
 * 트랜잭션 밖에서 부른다(풀을 기다리는 동안 DB 잠금을 쥐지 않는다). 빈 글은 풀을 거치지 않는다.
 */
export async function analyzeField(source: string, images: "referenced" | "none", label: string): Promise<{ refs: string[]; html: string }> {
  if (source === "") return { refs: [], html: "" };
  let result;
  try {
    result = await analyzeMarkdown(source, images);
  } catch (error) {
    return renderHttpError(error, label);
  }
  if (result.violation) throw new HttpError(400, `${label}: ${result.violation.message}`, result.violation.code);
  return { refs: result.refs, html: result.html };
}

/** 읽기 경로의 채움용 렌더(캐시가 없는 행). 시간 초과는 원문 폴백, 대기열 초과는 503. */
export async function renderForRead(source: string, allowedBlobIds: string[]): Promise<string> {
  if (source === "") return "";
  try {
    return await renderMarkdownHtml(source, allowedBlobIds);
  } catch (error) {
    return renderHttpError(error);
  }
}
