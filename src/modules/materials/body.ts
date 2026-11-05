import { analyzeField, renderForRead } from "@/modules/problems/render-cache";

// 자료 본문의 마크다운(ADR 0018 7절, 렌더 실행 위치는 ADR 0020). 문항과 같은 렌더러·같은 비용 상한·같은 worker 풀을 쓴다.
//  - 저장 때: analyzeMaterialBody가 풀에서 검사하고 렌더한다. 중첩·표·수식 합계·매크로 정의 상한을 넘으면 400(code는 문항과 같다), 시간 초과는 400 markdown_too_expensive.
//    결과(HTML)는 자료 행의 body_html에 함께 저장하고 학생 읽기는 그것을 준다.
//  - 캐시가 없는 행(마이그레이션 전·렌더러 규칙 변경 뒤)을 읽을 때: renderStoredMaterialBody가 렌더한다. 상한을 넘거나 시간이 초과되면 던지지 않고 원문을 이스케이프해 보여 준다.
// 자료 본문에는 그림 참조 표(problem_images)가 없어서 그림을 쓸 수 없다: 이미지 변환기에 "허용하는 그림 없음"을 넘겨
// `blob:`·`https:`·`data:`·`//host` 등 모든 img를 지운다(문항 쪽 동작은 그대로).

/** 저장 전 검사와 렌더. 비용 상한을 넘는 본문은 400이고, 아니면 렌더한 HTML을 돌려준다(이미지는 모두 지운 것). 트랜잭션 밖에서 부른다. */
export async function analyzeMaterialBody(bodyMd: string): Promise<string> {
  return (await analyzeField(bodyMd, "none", "본문")).html;
}

/** 저장해 둔 HTML이 없는 행의 본문을 렌더한다(읽기 경로의 채움·백필). */
export function renderStoredMaterialBody(bodyMd: string): Promise<string> {
  return renderForRead(bodyMd, []);
}
