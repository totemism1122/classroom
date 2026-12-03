import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 절대 규칙 3: 시간표 판정은 access.isOpen만 한다(ADR 0024). 이 정적 시험이 두 가지를 막는다.
//  1) 시간표 표(access_windows·access_overrides·manual_opens)는 src/modules/access/ 밖에서 읽지 않는다. 다른 곳이 표를 읽어 열림을 따로 계산할 수 없다.
//  2) 서버 코드(src/app/api·src/modules)는 시각·요일을 로컬 getter(getHours·getDay 등)로 읽지 않는다. 한국 시각·요일은 src/lib/time.ts로만 구한다.
// 화면(src/components)의 표시용 시계는 대상이 아니다.

const SRC = join(process.cwd(), "src");
const ACCESS_DIR = join("src", "modules", "access") + sep;
const SERVER_DIRS = [join("src", "app", "api"), join("src", "modules")];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const files = sourceFiles(SRC).map((path) => ({ path: relative(process.cwd(), path), text: readFileSync(path, "utf8") }));

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("시간표 판정은 access 모듈 한 곳 (절대 규칙 3)", () => {
  it("시간표 표 델리게이트는 src/modules/access/ 안에서만 쓴다", () => {
    const offenders = files
      .filter((f) => !f.path.startsWith(ACCESS_DIR))
      .filter((f) => /\.(accessWindow|accessOverride|manualOpen)\b/.test(stripComments(f.text)))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it("서버 코드는 시각·요일을 로컬 getter로 읽지 않는다(src/lib/time.ts 사용)", () => {
    const offenders = files
      .filter((f) => SERVER_DIRS.some((dir) => f.path.startsWith(dir + sep)))
      .filter((f) => /\.(getHours|getUTCHours|getMinutes|getUTCMinutes|getDay|getUTCDay)\s*\(/.test(stripComments(f.text)))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it("시간표 판정 모듈이 실제로 있다(위 검사가 빈 목록으로 통과하지 않게)", () => {
    expect(files.some((f) => f.path.startsWith(ACCESS_DIR) && /\.accessWindow\b/.test(f.text))).toBe(true);
    expect(files.length).toBeGreaterThan(100);
  });
});
