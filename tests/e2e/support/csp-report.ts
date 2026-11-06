// 실기기 확인 장치의 TLS 프록시(https-proxy.ts)가 받은 CSP 위반 보고를 터미널에 한 줄로 찍는 형식.
// 보고는 같은 LAN의 누구나 POST할 수 있으므로, 값에 든 제어 문자(줄바꿈·ESC 등)를 모두 `?`로 바꿔 화면을 지우거나 가짜 줄을 끼워 넣지 못하게 한다.

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const FIELD_MAX = 200;

/** 제어 문자를 `?`로 바꾼 뒤 max자로 자른다. */
export const cleanForTerminal = (value: unknown, max = FIELD_MAX): string => String(value ?? "-").replace(CONTROL, "?").slice(0, max);

/** 보고 본문(JSON)을 `CSP 위반 ...` 한 줄로 만든다. 읽지 못하면 원문 앞부분을 같은 방식으로 정리해 넣는다. */
export function formatCspReport(body: string, now: Date = new Date()): string {
  try {
    const report = (JSON.parse(body) as { "csp-report"?: Record<string, unknown> } | null)?.["csp-report"] ?? {};
    const pick = (key: string) => cleanForTerminal(report[key]);
    return `CSP 위반 ${now.toISOString().slice(11, 19)} 지시문=${pick("effective-directive")} 막힌 주소=${pick("blocked-uri")} 문서=${pick("document-uri")} 위치=${pick("source-file")}:${pick("line-number")}`;
  } catch {
    return `CSP 위반 보고를 읽지 못했습니다: ${cleanForTerminal(body)}`;
  }
}
