import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { check, findNowBypasses } from "./support/time-checker";

// ADR 0025 2절·7절: 서버 코드는 "지금"을 src/lib/time.ts의 now()로만 얻는다. 인자 없는 new Date()·Date.now() 같은 직접 호출, 그리고 그것을 돌려 쓰는 형태
// (별칭·globalThis·Reflect.construct·new Date(undefined)·new Date(Date.now())·performance.timeOrigin·Temporal.Now·인자 없는 Intl.DateTimeFormat().format())를 TS 검사기로 잡는다.
// 시험 시계 아래에서 서버 코드 한 곳이라도 실제 시각을 쓰면 시계 앱의 판정이 어긋나기 때문이다.

const root = process.cwd();
// src/components는 'use client'가 없는 서버 컴포넌트만 검사한다(아래 isClientFile). src/proxy.ts는 모든 요청 앞의 서버 코드다.
const SCOPE = ["src/app", "src/modules", "src/lib", "src/components"];
const SCOPE_FILES = ["src/proxy.ts", "src/instrumentation.ts"];

// 실제 시각이어도 되는 곳. 이유와 개수가 정확히 맞아야 한다.
const EXEMPT_FILES: Record<string, string> = {
  "src/lib/time.ts": "now()의 구현 자리(시험 시계가 없을 때의 실제 시각)",
  "src/lib/test-clock-file.ts": "시계 파일 reader의 실제 시각(running 계산·파일이 없을 때)",
  "src/lib/test-clock-install.ts": "시험 시계 설치(시계를 켜는 경로 자체)",
};
const EXEMPT_PREFIXES: Record<string, string> = {
  "src/modules/sheets/client/": "브라우저 전용 코드(오프라인 저장소·자동 저장). 서버 now()와 무관한 기기 시각이다",
  "src/lib/video-players.ts": "브라우저 전용 동영상 라이브러리(위치 저장 간격)",
};
const EXEMPT_COUNTS: Record<string, { count: number; reason: string }> = {
  "src/modules/ai/limits.ts": { count: 1, reason: "AI 호출 예약의 만료는 프로세스 안 경과 시간(Date.now)이다. 서버 now()와 비교되지 않는다" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const isClientFile = (text: string) => /^\s*["']use client["']/.test(text.slice(0, 400));
const isExempt = (path: string) => path in EXEMPT_FILES || Object.keys(EXEMPT_PREFIXES).some((prefix) => path.startsWith(prefix));

const virtual = (name: string) => join(root, "virtual", name);
const bypasses = (source: string) => {
  const name = virtual("snippet.ts");
  const { checker, files } = check({ [name]: `import { now } from "@/lib/time";\n${source}` });
  return findNowBypasses(files.get(name)!, checker);
};

describe("서버 코드는 now()로만 지금을 얻는다 (실제 파일)", () => {
  const targets = [...SCOPE.flatMap((dir) => sourceFiles(join(root, dir))), ...SCOPE_FILES.map((f) => join(root, f))]
    .map((p) => ({ abs: p, path: relative(root, p).split(sep).join("/"), text: readFileSync(p, "utf8") }))
    .filter((f) => !isExempt(f.path) && !isClientFile(f.text));

  it("범위의 파일 전부가 직접 호출 없이 통과한다(허용 목록의 개수는 정확히 맞는다)", () => {
    const { checker, files } = check(Object.fromEntries(targets.map((f) => [f.abs, f.text])));
    const hits = targets.flatMap((f) => findNowBypasses(files.get(f.abs)!, checker).map((v) => ({ path: f.path, ...v })));
    const counts: Record<string, number> = {};
    for (const h of hits) counts[h.path] = (counts[h.path] ?? 0) + 1;
    const unexpected = hits.filter((h) => !(h.path in EXEMPT_COUNTS)).map((h) => `${h.path}:${h.line} ${h.why} (${h.text})`);
    expect(unexpected).toEqual([]);
    expect(Object.fromEntries(Object.keys(EXEMPT_COUNTS).map((p) => [p, counts[p] ?? 0]))).toEqual(Object.fromEntries(Object.entries(EXEMPT_COUNTS).map(([p, e]) => [p, e.count])));
    expect(targets.length).toBeGreaterThan(150);
  }, 30_000); // 단독 실행은 약 2초지만 전체 pnpm test(병렬 파일)에서는 6초를 넘어 5초 기본값에 걸렸다(2회 측정: 5975ms, 6353ms)
});

describe("우회 형태를 실제로 잡는다", () => {
  it.each([
    ["new Date()", "const a = new Date();"],
    ["Date.now()", "const a = Date.now();"],
    ["new Date(Date.now())", "const a = new Date(Date.now());"],
    ["new Date(undefined)", "const a = new Date(undefined);"],
    ["new Date(null as never)와 void 0", "const a = new Date(void 0);"],
    ["new Date(...spread)", "const a = new Date(...([] as number[]));"],
    ["Date() 문자열 호출", "const a = Date();"],
    ["별칭 const D = Date", "const D = Date; const a = new D();"],
    ["구조분해 Date.now", "const { now: n } = Date; const a = n();"],
    ["new globalThis.Date()", "const a = new globalThis.Date();"],
    ["globalThis.Date.now()", "const a = globalThis.Date.now();"],
    ["globalThis['Date']", "const a = new globalThis['Date']();"],
    ["Reflect.construct(Date)", "const a = Reflect.construct(Date, []);"],
    ["Reflect.apply(Date.now)", "const a = Reflect.apply(Date.now, Date, []);"],
    ["performance.timeOrigin", "const a = performance.timeOrigin + performance.now();"],
    ["Temporal.Now", "declare const Temporal: any; const a = Temporal.Now.instant();"],
    ["인자 없는 Intl.DateTimeFormat().format()", "const a = new Intl.DateTimeFormat('ko-KR').format();"],
    ["Intl.DateTimeFormat() 호출형", "const a = Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul' }).format();"],
    ["format(undefined)", "const a = new Intl.DateTimeFormat('en-US').format(undefined);"],
    ["(globalThis as any).Date", "const a = new (globalThis as any).Date(); const b = (globalThis as any).Date.now();"],
    ["formatToParts()", "const a = new Intl.DateTimeFormat('en-US').formatToParts();"],
  ])("위반: %s", (_name, source) => {
    expect(bypasses(source), source).not.toEqual([]);
  });

  it.each([
    ["now()", "const a = now();"],
    ["new Date(값)", "const a = new Date(0); const b = new Date('2027-03-02T00:00:00Z'); const c = new Date(a.getTime() + 1);"],
    ["Date.UTC·Date.parse", "const a = Date.UTC(2027, 2, 2); const b = Date.parse('2027-03-02');"],
    ["instanceof Date와 타입", "declare const x: unknown; const a: boolean = x instanceof Date; type T = Date; let d: Date | undefined;"],
    ["인자 있는 format", "const a = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul' }).format(now());"],
    ["다른 객체의 now", "const clock = { now: () => 1 }; const a = clock.now();"],
  ])("통과: %s", (_name, source) => {
    expect(bypasses(source), source).toEqual([]);
  });
});
