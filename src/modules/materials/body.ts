import { HttpError } from "@/lib/errors";
import { inspectMarkdown, renderMarkdown } from "@/modules/problems/render";

// 자료 본문의 마크다운(ADR 0018 7절). 문항과 같은 렌더러·같은 비용 상한을 쓴다(src/modules/problems/render.ts).
//  - 저장 때: inspectMarkdown이 중첩·표·수식 합계·매크로 정의 상한을 넘으면 400(code는 문항과 같다).
//  - 읽을 때: 학생 응답은 서버가 렌더·정화한 HTML(bodyHtml)만 받는다. 렌더가 상한을 넘거나 실패하면 던지지 않고 원문을 이스케이프해 보여 준다(렌더러가 한다).
// 자료 본문에는 그림 참조 표(problem_images)가 없어서 그림을 쓸 수 없다: 이미지 변환기에 "아무것도 허용하지 않음"을 넘겨
// `blob:`·`https:`·`data:`·`//host` 등 모든 img를 지운다(문항 쪽 동작은 그대로).

/** 저장 전 검사. 비용 상한을 넘는 본문은 400이다. */
export function assertValidMaterialBody(bodyMd: string): void {
  const { violation } = inspectMarkdown(bodyMd);
  if (violation) throw new HttpError(400, `본문: ${violation.message}`, violation.code);
}

/** 본문을 정화된 HTML로. 이미지는 모두 지운다. */
export function renderMaterialBody(bodyMd: string): Promise<string> {
  return renderMarkdown(bodyMd, () => null);
}
