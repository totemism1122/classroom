// 의존성이 없는 파일이어야 한다: 렌더 worker가 읽는 src/modules/problems/render.ts도 쓰므로 `@/` 별칭이나 다른 모듈을 import하지 않는다.

/** 천 단위 쉼표 숫자. `Number#toLocaleString`과 같은 결과(locale 그대로)이며, 날짜 서식 금지 정적 시험(access-time-static)이 `.toLocaleString(`을 막으므로 숫자도 이것을 쓴다. */
export function formatNumber(n: number, locale: "ko-KR" | "en-US" = "en-US"): string {
  return new Intl.NumberFormat(locale).format(n);
}
