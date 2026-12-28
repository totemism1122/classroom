import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// ADR 0025 4절: 시험 시계의 이름(환경변수·경고 문구)이 브라우저로 나가는 번들(.next/static)에 없어야 한다. 서버 전용 코드(기동 훅)가 클라이언트 번들로 새면 여기서 하네스가 멈춘다.
// 훅 슬롯 키(Symbol.for)는 time.ts의 now()가 클라이언트 번들에도 들어가므로 검사하지 않는다. 슬롯에 값을 꽂는 함수(installServerClock)는 서버 전용 모듈에만 있다.
export const CLIENT_FORBIDDEN = ["E2E_CLOCK_FILE", "E2E_CLOCK_DB_TOKEN", "TEST CLOCK ENABLED", "installServerClock", "e2e_clock_marker"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** 번들 폴더에서 금지 문자열이 나온 (파일, 문자열) 목록. */
export function findClockInClientBundle(staticDir: string): string[] {
  return files(staticDir).flatMap((path) => {
    if (!/\.(js|mjs|css|map|html|json|txt)$/.test(path)) return [];
    const text = readFileSync(path, "utf8");
    return CLIENT_FORBIDDEN.filter((word) => text.includes(word)).map((word) => `${path}: ${word}`);
  });
}

export function assertNoClockInClientBundle(staticDir: string): void {
  const found = findClockInClientBundle(staticDir);
  if (found.length > 0) throw new Error(`브라우저 번들에 시험 시계 코드가 섞였습니다:\n${found.join("\n")}`);
}
