import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// docs/security-checklist.md(이슈 #11)가 ARCHITECTURE.md 7절과 어긋나지 않게 한다:
// 항목 수·순서·원문이 같고, 판정이 항목의 [n] 표시와 맞으며, 표에 적은 시험 파일과 이름이 실제로 있다.

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");

/** 7절 항목: 첫 문단을 " · "로 나눈다("배포 점검·백업/복구 절차" 안내 문장은 항목이 아니다). */
function sectionSevenItems(): string[] {
  const doc = read("ARCHITECTURE.md");
  const start = doc.indexOf("## 7. 보안 점검표");
  expect(start, "ARCHITECTURE.md에 7절이 없다").toBeGreaterThanOrEqual(0);
  const body = doc.slice(start).split("\n").slice(1).find((line) => line.trim() !== "")!;
  const end = body.indexOf(". 배포 점검");
  expect(end, "7절 항목 문단의 끝(\". 배포 점검\")을 찾지 못했다").toBeGreaterThan(0);
  return body.slice(0, end).split(" · ");
}

type Row = string[];
/** 제목(`## ...`)으로 시작하는 절의 표 본문 행. 머리글·구분선 행은 뺀다. */
function tableRows(doc: string, heading: string): Row[] {
  const start = doc.indexOf(`\n${heading}\n`);
  expect(start, `${heading} 절이 없다`).toBeGreaterThanOrEqual(0);
  const section = doc.slice(start + 1).split(/\n## /)[0];
  return section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => line.slice(1, line.lastIndexOf("|")).split("|").map((cell) => cell.trim()));
}

const checklist = read("docs/security-checklist.md");
const items = sectionSevenItems();
const main = tableRows(checklist, "## 1. 7절 점검표");
const isolation = tableRows(checklist, "## 2. 교사 간 격리 대응표");
const later = tableRows(checklist, "## 3. 뒤 단계에서 검증하는 교사 간 격리 항목");

const STATUS = /^(통과|\[\d\](·\[\d\])*단계에서 검증|통과 \/ \[\d\](·\[\d\])*단계에서 검증)$/;
const stagesOf = (text: string) => [...new Set([...text.matchAll(/\[(\d)\]/g)].map((m) => m[1]))].sort();

describe("보안 점검표 대응표 (docs/security-checklist.md)", () => {
  it("7절에서 항목을 읽는다 (규칙이 빈 집합에 걸리지 않는다)", () => {
    expect(items.length).toBeGreaterThanOrEqual(21);
    for (const item of items) expect(item.trim()).not.toBe("");
  });

  it("표의 항목은 7절의 항목과 개수·순서·원문이 같다", () => {
    expect(main.map((row) => row[1])).toEqual(items);
    expect(main.map((row) => row[0])).toEqual(items.map((_, i) => String(i + 1)));
  });

  it("판정은 `통과` 또는 `[n]단계에서 검증` 형식이고 항목의 [n] 표시와 맞는다", () => {
    for (const row of main) {
      const [, item, status] = row;
      expect(status, item).toMatch(STATUS);
      const marked = stagesOf(item);
      const deferred = stagesOf(status);
      expect(deferred, `${item}: 판정의 단계와 항목의 [n] 표시`).toEqual(marked);
      if (marked.length === 0) expect(status, item).toBe("통과");
    }
  });

  it("모든 행에 검증 위치가 있고, 통과 행은 시험 파일(docs 밖)을, [n] 행은 PLAN.md의 관문을 가리킨다", () => {
    for (const row of main) {
      const [, item, status, where] = row;
      const entries = [...where.matchAll(/`([^`]+)::([^`]+)`/g)].map((m) => m[1]);
      expect(entries.length, `${item}: 검증 위치`).toBeGreaterThan(0);
      if (status.startsWith("통과")) expect(entries.some((file) => !file.startsWith("docs/")), item).toBe(true);
      if (status.includes("단계에서 검증")) expect(entries, item).toContain("docs/PLAN.md");
    }
  });

  it("요약의 개수가 표와 같다", () => {
    const statuses = main.map((row) => row[2]);
    const pass = statuses.filter((s) => s === "통과").length;
    const partial = statuses.filter((s) => s.startsWith("통과 /")).length;
    const deferred = statuses.length - pass - partial;
    expect(checklist).toContain(`요약: 통과 ${pass}개 · 일부 통과 ${partial}개 · 뒤 단계 ${deferred}개 (전체 ${items.length}개)`);
  });

  it("문서에 적은 `파일::시험 이름의 일부`가 모두 실제 파일에 있다", () => {
    const entries = [...checklist.matchAll(/`([^`:]+)::([^`]+)`/g)].map((m) => ({ file: m[1], name: m[2] }));
    expect(entries.length).toBeGreaterThan(30);
    for (const { file, name } of entries) {
      expect(existsSync(join(root, file)), `${file}이(가) 없다`).toBe(true);
      expect(read(file).includes(name), `${file}에 "${name}"이(가) 없다`).toBe(true);
    }
  });

  it("교사 간 격리 대응표에 이슈 #11이 나열한 대상이 모두 있다", () => {
    const targets = isolation.map((row) => row[0]).join("\n");
    for (const name of ["강좌 상세·수정", "명단 조회", "학생 수정·재발급·이동", "일괄 발급", "명단 반영", "알림", "감사 로그", "목록 API"]) {
      expect(targets, name).toContain(name);
    }
    for (const row of isolation) {
      expect(row[1], row[0]).toMatch(/^(통과|\[\d\]단계에서 검증)$/);
      expect(row[2], row[0]).toContain("::");
    }
    // 브라우저 확인이 필요한 대상은 security.spec이 맡는다
    expect(isolation.filter((row) => row[1] === "통과").every((row) => row[2].includes("tests/db/") || row[2].includes("tests/e2e/security.spec.ts")), "통과 대상은 db 시험이나 security.spec이 맡는다").toBe(true);
  });

  it("뒤 단계에서 검증하는 교사 간 격리 항목이 [n]단계 표시와 PLAN.md 행으로 있다", () => {
    expect(later.length).toBeGreaterThanOrEqual(5);
    const plan = read("docs/PLAN.md");
    for (const row of later) {
      expect(row[1], row[0]).toMatch(/^\[\d\]단계에서 검증$/);
      const stage = stagesOf(row[1])[0];
      // PLAN.md 표에서 해당 단계 행의 관문 칸에 있는지
      const stageRow = plan.split("\n").find((line) => line.startsWith(`| ${stage} |`));
      expect(stageRow, `PLAN.md의 ${stage}단계 행`).toBeDefined();
      const name = /`[^`]+::([^`]+)`/.exec(row[2])![1];
      expect(stageRow, `${row[0]}: PLAN.md의 ${stage}단계 관문에 "${name}"`).toContain(name);
    }
  });
});
