import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// 3단계 관문(PLAN.md): 자동 제출은 없다. 마감·시간 종료·세션 만료 어느 쪽도 draft를 submitted로 바꾸지 않는다.
// 3단계의 isOpen은 항상 열려 있어 시간 경로를 시험으로 만들 수 없으므로, 시스템이 제출 상태로 바꾸는 코드 경로 자체가 없음을 정적으로 고정한다.
// 학생이 보낸 POST submit 요청(submitEntry)만 상태를 submitted로 쓴다. 4단계가 시간 종료 처리를 더해도 이 시험이 그 경로를 막는다.

const root = join(import.meta.dirname, "..", "..");
const SUBMIT_ROUTE = "src/app/api/courses/[courseId]/entries/[entryId]/submit/route.ts";
const ENTRIES_MODULE = "src/modules/sheets/entries.ts";

const rel = (path: string) => relative(root, path).split(sep).join("/");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(name) ? [rel(path)] : [];
  });
}

/** 주석을 걷어 낸 코드(주석 속 설명이 규칙에 걸리지 않게). 문자열 안의 `//`(https://)는 건드리지 않도록 줄 앞의 `//` 주석과 블록 주석만 지운다. */
const code = (file: string) =>
  readFileSync(join(root, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");

const serverFiles = [...sources(join(root, "src")), ...sources(join(root, "worker", "src"))];
const clientOnly = (file: string) => file.startsWith("src/modules/sheets/client/") || file.startsWith("src/components/");

describe("자동 제출 없음: 엔트리를 submitted로 쓰는 코드 경로", () => {
  it("status를 submitted로 쓰는 코드는 submitEntry가 있는 entries.ts 한 곳뿐이다", () => {
    const writers = serverFiles.filter((file) => !clientOnly(file) && /status\s*:\s*["']submitted["']|SET\s+status\s*=\s*'submitted'/i.test(code(file)));
    expect(writers).toEqual([ENTRIES_MODULE]);
    // 그 한 곳도 submitEntry 함수 안이다: 앞 문맥에서 가장 가까운 export 함수가 submitEntry
    const text = code(ENTRIES_MODULE);
    const at = text.search(/status\s*:\s*["']submitted["']/);
    const owner = [...text.slice(0, at).matchAll(/export (?:async )?function (\w+)/g)].pop()?.[1];
    expect(owner).toBe("submitEntry");
  });

  it("서버의 submitEntry를 부르는 곳은 학생 제출 라우트(POST)와 시드 스크립트뿐이다(worker·시간 처리·세션 코드에서는 부르지 않는다)", () => {
    const callers = [...serverFiles, ...sources(join(root, "scripts"))].filter((file) => !clientOnly(file) && file !== ENTRIES_MODULE && /\bsubmitEntry\b/.test(code(file)));
    expect(callers.sort()).toEqual(["scripts/seed-sheets.ts", SUBMIT_ROUTE]);
    const route = code(SUBMIT_ROUTE);
    expect(route).toMatch(/export const POST\b/);
    expect(route.match(/export const (GET|PUT|PATCH|DELETE)\b/)).toBeNull();
    expect(route).toMatch(/requireStudent\(/);
  });

  it("worker는 엔트리 행을 바꾸지 않는다(읽기 전용 조회와 첨부 정리만)", () => {
    for (const file of sources(join(root, "worker", "src"))) {
      const text = code(file);
      expect(text, file).not.toMatch(/\bsheetEntry\b/);
      expect(text, file).not.toMatch(/UPDATE\s+sheet_entries|INSERT\s+INTO\s+sheet_entries|DELETE\s+FROM\s+sheet_entries/i);
    }
  });

  it("세션·접근 시간 모듈은 엔트리를 만지지 않는다(세션 만료·마감이 상태를 바꾸는 경로가 없다)", () => {
    for (const file of serverFiles.filter((f) => f.startsWith("src/modules/auth/") || f.startsWith("src/modules/access/"))) {
      expect(code(file), file).not.toMatch(/\bsheetEntry\b|sheet_entries|submitEntry/);
    }
  });
});
