import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// docs/security-checklist.md(이슈 #11)가 ARCHITECTURE.md 7절과 어긋나지 않게 한다:
// 항목 수·순서·원문이 같고, 판정이 항목의 [n] 표시와 맞으며, 표에 적은 시험이 실제로 돌고, 뒤 단계 판정은 PLAN.md 그 단계에 근거가 있다.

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
/** 표 한 줄의 칸 나누기. 이스케이프한 `\|`는 칸을 나누지 않고 `|` 글자로 읽는다. */
function splitCells(line: string): string[] {
  return line
    .slice(1, line.lastIndexOf("|"))
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replaceAll("\\|", "|").trim());
}

/** 제목(`## ...`)으로 시작하는 절의 표 본문 행. 머리글·구분선 행은 뺀다. */
function tableRows(doc: string, heading: string): Row[] {
  const start = doc.indexOf(`\n${heading}\n`);
  expect(start, `${heading} 절이 없다`).toBeGreaterThanOrEqual(0);
  const section = doc.slice(start + 1).split(/\n## /)[0];
  return section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map(splitCells);
}

/** 건너뛰는 시험(skipIf)을 허용하는 파일: 도구(bash·age·pg_dump)가 없는 환경에서만 건너뛴다. 나머지는 인용한 시험이 반드시 돌아야 한다. */
const SKIP_IF_ALLOWED = new Set(["tests/db/backup-restore.test.ts", "tests/unit/backup-scripts.test.ts"]);
const TEST_CALL = /^\s*(?:it|test)((?:\.\w+(?:\([^)]*\))?)*)\(\s*(["'`])(.*)$/;

/** `it`/`test` 호출의 제목 안에 name이 있는 줄들의 수정자(.skip, .only, .skipIf(...) 등). 제목 밖(주석·describe·본문)에 있는 name은 세지 않는다. */
function testModifiers(source: string, name: string): string[] {
  return source
    .split("\n")
    .map((line) => TEST_CALL.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && m[3].includes(name))
    .map((m) => m[1]);
}

const checklist = read("docs/security-checklist.md");
const items = sectionSevenItems();
const main = tableRows(checklist, "## 1. 7절 점검표");
const isolation = tableRows(checklist, "## 2. 교사 간 격리 대응표");
const later = tableRows(checklist, "## 3. 뒤 단계에서 검증하는 교사 간 격리 항목");

/** 관문 판정을 마친 마지막 단계. 이 단계 이하의 [n] 표시는 판정에서 `통과`로 넘어가고, 더 큰 n만 `[n]단계에서 검증`으로 남는다. 단계 관문을 판정하는 PR이 올린다(2단계: 이슈 #57, 3단계: 이슈 #115, 4단계: 이슈 #154). */
const PASSED_STAGE = 4;

const STATUS = /^(통과|\[\d\](·\[\d\])*단계에서 검증|통과 \/ \[\d\](·\[\d\])*단계에서 검증)$/;
const stagesOf = (text: string) => [...new Set([...text.matchAll(/\[(\d)\]/g)].map((m) => m[1]))].sort();

/** `[n]단계에서 검증` 행의 PLAN.md 근거 위반 목록. */
function planViolations(rows: { label: string; status: string; where: string }[], plan: string): string[] {
  const stageRow = (stage: string) => plan.split("\n").find((line) => line.startsWith(`| ${stage} |`));
  return rows
    .filter((row) => row.status.includes("단계에서 검증"))
    .flatMap(({ label, status, where }) => {
      const stages = stagesOf(status);
      const names = [...where.matchAll(/`docs\/PLAN\.md::([^`]+)`/g)].map((m) => m[1]);
      const found: string[] = [];
      if (names.length === 0) found.push(`${label}: PLAN.md 근거`);
      for (const stage of stages) if (!names.some((name) => stageRow(stage)?.includes(name))) found.push(`${label}: PLAN.md ${stage}단계 행에 근거 문구가 없다`);
      for (const name of names) if (!stages.some((stage) => stageRow(stage)?.includes(name))) found.push(`${label}: "${name}"이(가) 표시한 단계의 PLAN.md 행에 없다`);
      return found;
    });
}

describe("보안 점검표 대응표 (docs/security-checklist.md)", () => {
  it("7절에서 항목을 읽는다 (규칙이 빈 집합에 걸리지 않는다)", () => {
    expect(items.length).toBeGreaterThanOrEqual(21);
    for (const item of items) expect(item.trim()).not.toBe("");
  });

  it("표의 항목은 7절의 항목과 개수·순서·원문이 같다", () => {
    expect(main.map((row) => row[1])).toEqual(items);
    expect(main.map((row) => row[0])).toEqual(items.map((_, i) => String(i + 1)));
  });

  it("판정은 `통과` 또는 `[n]단계에서 검증` 형식이고 항목의 [n] 표시 중 아직 판정하지 않은 단계(PASSED_STAGE 초과)와 맞는다", () => {
    for (const row of main) {
      const [, item, status] = row;
      expect(status, item).toMatch(STATUS);
      const stillDeferred = stagesOf(item).filter((stage) => Number(stage) > PASSED_STAGE);
      const deferred = stagesOf(status);
      expect(deferred, `${item}: 판정의 단계와 항목의 [n] 표시(${PASSED_STAGE}단계까지 판정을 마쳤다)`).toEqual(stillDeferred);
      if (stillDeferred.length === 0) expect(status, item).toBe("통과");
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

  it("문서에 적은 `파일::시험 이름의 일부`가 모두 실제로 도는 시험(it/test 제목)이다", () => {
    const entries = [...checklist.matchAll(/`([^`:]+)::([^`]+)`/g)].map((m) => ({ file: m[1], name: m[2] }));
    expect(entries.length).toBeGreaterThan(30);
    for (const { file, name } of entries) {
      expect(existsSync(join(root, file)), `${file}이(가) 없다`).toBe(true);
      if (!/\.(test|spec)\.ts$/.test(file)) {
        expect(read(file).includes(name), `${file}에 "${name}"이(가) 없다`).toBe(true); // ci.yml·.gitignore·PLAN.md 같은 설정·문서
        continue;
      }
      const found = testModifiers(read(file), name);
      expect(found.length, `${file}의 it/test 제목에 "${name}"이(가) 없다`).toBeGreaterThan(0);
      for (const modifier of found) {
        const skipIf = /^\.skipIf(\(.*\))?$/.test(modifier);
        expect(!skipIf && /\.(skip|todo|fixme|only|fails)\b/.test(modifier), `${file}의 "${name}"은(는) 돌지 않거나 다른 시험을 가린다(${modifier})`).toBe(false);
        if (skipIf) expect(SKIP_IF_ALLOWED.has(file), `${file}의 "${name}"은(는) skipIf를 쓴다. 허용 목록(도구가 없는 환경 전용)에 없다`).toBe(true);
      }
    }
  });

  it("시험 이름 확인기 자체: 제목 밖의 이름은 세지 않고, skip·only 같은 수정자를 잡는다", () => {
    const source = [
      'it("돌아가는 시험", () => {});',
      'it.skip("건너뛰는 시험", () => {});',
      'test.only("가리는 시험", async () => {});',
      'it.skipIf(process.platform === "win32")("조건부 시험", () => {});',
      "it(`템플릿 제목 ${A}번`, () => {});",
      '// it("주석 속 시험", () => {});  본문에만 있는 글: 본문 글자',
      'describe("묶음 이름", () => {});',
    ].join("\n");
    expect(testModifiers(source, "돌아가는 시험")).toEqual([""]);
    expect(testModifiers(source, "건너뛰는 시험")).toEqual([".skip"]);
    expect(testModifiers(source, "가리는 시험")).toEqual([".only"]);
    expect(testModifiers(source, "조건부 시험")).toEqual([".skipIf(process.platform === \"win32\")"]);
    expect(testModifiers(source, "템플릿 제목")).toEqual([""]);
    expect(testModifiers(source, "주석 속 시험")).toEqual([]);
    expect(testModifiers(source, "묶음 이름")).toEqual([]);
    expect(testModifiers(source, "본문 글자")).toEqual([]);
  });

  it("표 칸 나누기는 이스케이프한 `\\|`를 견딘다", () => {
    expect(splitCells("| 1 | a \\| b | 통과 |")).toEqual(["1", "a | b", "통과"]);
  });

  it("교사 간 격리 대응표에 이슈 #11과 3·4단계 관문이 나열한 대상이 모두 있다", () => {
    const targets = isolation.map((row) => row[0]).join("\n");
    for (const name of ["강좌 상세·수정", "명단 조회", "학생 수정·재발급·이동", "일괄 발급", "명단 반영", "알림", "감사 로그", "목록 API", "학생 엔트리", "내보내기", "템플릿: 읽기", "시간표(", "AI 설정·AI 기록"]) {
      expect(targets, name).toContain(name);
    }
    for (const row of isolation) {
      expect(row[1], row[0]).toMatch(/^(통과|\[\d\]단계에서 검증)$/);
      expect(row[2], row[0]).toContain("::");
    }
    // 브라우저 확인이 필요한 대상은 security.spec이 맡는다
    expect(isolation.filter((row) => row[1] === "통과").every((row) => row[2].includes("tests/db/") || row[2].includes("tests/e2e/security.spec.ts")), "통과 대상은 db 시험이나 security.spec이 맡는다").toBe(true);
  });

  it("6절에 4단계 관문의 행(예산·단가·보존 정리)이 있고 통과이며 검증 위치가 있다", () => {
    const gate = tableRows(checklist, "## 6. 4단계 관문의 그 밖의 확인 (7절 항목 밖, 이슈 #154)");
    for (const name of ["학생 일일 30회", "일일 전체 상한", "월 $90의 80%·100% 알림", "1회 단가 재측정", "보존 정리"]) {
      const row = gate.find((cells) => cells[0].startsWith(name));
      expect(row, name).toBeDefined();
      expect(row![1], name).toBe("통과");
      expect(row![2], name).toContain("::");
    }
  });

  it("뒤 단계에서 검증하는 교사 간 격리 항목은 3절에 [n]단계 표시로 있다", () => {
    for (const row of later) expect(row[1], row[0]).toMatch(/^\[\d\]단계에서 검증$/);
  });

  it("2·3절에도 이미 판정한 단계(PASSED_STAGE 이하)의 `[n]단계에서 검증` 행은 남지 않는다", () => {
    const rows = [...isolation.map((row) => ({ label: row[0], status: row[1] })), ...later.map((row) => ({ label: row[0], status: row[1] }))];
    for (const { label, status } of rows.filter((row) => row.status.includes("단계에서 검증"))) {
      const stages = stagesOf(status);
      expect(stages.length, label).toBeGreaterThan(0);
      for (const stage of stages) expect(Number(stage), `${label}: ${stage}단계는 이미 판정을 마쳤다(통과로 바꾸고 2절로 옮긴다)`).toBeGreaterThan(PASSED_STAGE);
    }
  });

  it("[n]단계에서 검증으로 표시한 모든 행(1~3절)은 표시한 단계마다 PLAN.md 그 단계 행에 근거 문구가 있다", () => {
    const all = [
      ...main.map((row) => ({ label: row[1], status: row[2], where: row[3] })),
      ...isolation.map((row) => ({ label: row[0], status: row[1], where: row[2] })),
      ...later.map((row) => ({ label: row[0], status: row[1], where: row[2] })),
    ];
    expect(planViolations(all, read("docs/PLAN.md"))).toEqual([]);
  });

  it("PLAN.md 근거 검사기 자체: 지금은 뒤 단계 행이 없을 수 있으므로 예제로 위반을 잡는지 본다", () => {
    const plan = "| 5 | 테스트 | 산출물 | 개학 전 개통 |";
    const row = (status: string, where: string) => [{ label: "예", status, where }];
    expect(planViolations(row("[5]단계에서 검증", "`docs/PLAN.md::개학 전 개통`"), plan)).toEqual([]);
    expect(planViolations(row("[5]단계에서 검증", "`tests/a.test.ts::x`"), plan)).toHaveLength(2); // 근거 없음
    expect(planViolations(row("[6]단계에서 검증", "`docs/PLAN.md::개학 전 개통`"), plan)).not.toEqual([]); // 없는 단계 행
    expect(planViolations(row("[5]단계에서 검증", "`docs/PLAN.md::없는 문구`"), plan)).not.toEqual([]);
    expect(planViolations(row("통과", ""), plan)).toEqual([]);
  });
});
