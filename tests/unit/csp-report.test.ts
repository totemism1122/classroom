import { describe, expect, it } from "vitest";
import { cleanForTerminal, formatCspReport } from "../e2e/support/csp-report";

const at = new Date("2026-11-06T01:02:03Z");
const body = (report: Record<string, unknown>) => JSON.stringify({ "csp-report": report });
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

describe("CSP 위반 보고 출력 (실기기 확인 장치)", () => {
  it("정상 보고는 한 줄이다", () => {
    const line = formatCspReport(
      body({ "effective-directive": "img-src", "blocked-uri": "https://x.example/a.png", "document-uri": "https://192.168.0.2:8443/courses/1", "source-file": "https://192.168.0.2:8443/_next/a.js", "line-number": 7 }),
      at,
    );
    expect(line).toBe("CSP 위반 01:02:03 지시문=img-src 막힌 주소=https://x.example/a.png 문서=https://192.168.0.2:8443/courses/1 위치=https://192.168.0.2:8443/_next/a.js:7");
  });

  it("값에 든 줄바꿈·ESC·C1 제어 문자는 `?`가 되어 줄이 나뉘거나 화면이 지워지지 않는다", () => {
    const line = formatCspReport(
      body({ "effective-directive": "img-src\nCSP 위반 00:00:00 지시문=없음", "blocked-uri": "\u001b[2J\u001b[Hx\r\u0085y\u2028z\u007f", "document-uri": "a\u0000b" }),
      at,
    );
    expect(line).not.toMatch(CONTROL);
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain("img-src?CSP 위반 00:00:00");
    expect(line).toContain("?[2J?[Hx?");
  });

  it("JSON이 아닌 원문 폴백도 제어 문자를 지우고 잘린다", () => {
    const line = formatCspReport(`\u001b[2J\n가짜 줄\n${"a".repeat(500)}`, at);
    expect(line).not.toMatch(CONTROL);
    expect(line.startsWith("CSP 위반 보고를 읽지 못했습니다: ?[2J?가짜 줄?")).toBe(true);
    expect(line.length).toBeLessThan(260);
  });

  it("값이 문자열이 아니거나 없어도 던지지 않는다", () => {
    expect(formatCspReport(body({ "blocked-uri": { a: 1 }, "line-number": null }), at)).toContain("막힌 주소=[object Object]");
    expect(formatCspReport("null", at)).toContain("지시문=-");
    expect(cleanForTerminal("x".repeat(300))).toHaveLength(200);
  });
});
