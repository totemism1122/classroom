import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as imagesGet } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/export-images.zip/route";
import { GET as xlsxGet } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/export.xlsx/route";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import { newEntryStorageKey, pathForKey } from "@/modules/files/storage";
import type { TemplateSchema } from "@/modules/sheets/types";
import { errorCode, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 학생 기록 xlsx·사진 zip 내보내기(이슈 112, ADR 0022 2절 '이슈 112' 판단): 권한·목록 구성·옵션·주석·zip 내용·감사. 라우트 핸들러를 실제 DB로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("@/modules/access", () => ({
  isOpen: async (...args: unknown[]) => {
    access.calls.push(args);
    return true;
  },
}));

const opened = vi.hoisted(() => ({ streams: [] as { destroyed: boolean }[] }));
vi.mock("@/modules/files/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/files/storage")>();
  return {
    ...actual,
    openStored: (...args: Parameters<typeof actual.openStored>) => {
      const stream = actual.openStored(...args);
      opened.streams.push(stream);
      return stream;
    },
  };
});

const rawCall = routeCaller((token) => (cookie.token = token));
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

let world: World;
let courseRO: { id: string };
let studentRO: { id: string };
let courseMoved: { id: string };
let sA: string;
let sB: string;
let st1: string;
const PNG = readFileSync(join(import.meta.dirname, "..", "fixtures", "files", "sample.png"));

beforeAll(async () => {
  vi.stubEnv("FILES_DIR", mkdtempSync(join(tmpdir(), "classroom-export-db-")));
  await resetDb();
  world = await makeWorld();
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2093, readOnly: true }), classNo: 8 });
  studentRO = await makeStudent({ course: courseRO, number: 1, name: "읽기전용생" });
  courseMoved = await makeCourse({ teacher: world.teacherA, classNo: 9 });
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  access.calls = [];
  await resetRuntime();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  studentOf.clear();
  studentOf.set(st1, world.studentA1.id);
});

const SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "소견", type: "long_text" },
    { key: "photo", label: "사진", type: "image", maxCount: 3 },
    { key: "opinion", label: "교사 의견", type: "long_text", teacherOnly: true },
    { key: "old", label: "옛 열", type: "text", hidden: true },
  ],
};
const GROW: TemplateSchema = { ...SCHEMA, rowMode: "growable", rowCount: undefined };
const OBSERVATION: TemplateSchema = { ...SCHEMA, columns: [{ key: "obs", label: "관찰", type: "long_text", teacherOnly: true }] };

const seedTemplate = (courseId: string, schema: TemplateSchema = SCHEMA, title = "수행평가") =>
  db.sheetTemplate.create({ data: { courseId, title, mode: schema.mode, schemaJson: schema as never, version: schema.version, published: true } });
const seedEntry = (templateId: string, studentId: string, over: Partial<{ data: unknown; teacher: unknown; status: "empty" | "draft" | "submitted" | "graded"; score: number }> = {}) => {
  const status = over.status ?? "draft";
  const at = new Date("2026-12-01T00:30:00Z"); // 서울 09:30
  return db.sheetEntry.create({
    data: {
      templateId,
      studentId,
      status,
      dataJson: (over.data ?? (status === "empty" ? {} : { rows: [{ id: "r1", cells: { memo: "안녕" } }] })) as never,
      teacherJson: (over.teacher ?? {}) as never,
      score: over.score,
      lastSavedAt: status === "empty" ? null : at,
      submittedAt: status === "submitted" || status === "graded" ? at : null,
      gradedAt: status === "graded" ? at : null,
    },
  });
};
const attach = async (entryId: string, studentId: string, columnKey: string, rowId: string, name: string, mime = "image/png") => {
  const storageKey = newEntryStorageKey();
  mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
  writeFileSync(pathForKey(storageKey), PNG);
  return db.entryAttachment.create({ data: { entryId, studentId, columnKey, rowId, storageKey, originalName: name, mime, size: PNG.length, sha256: "b".repeat(64) } });
};

const cid = (c: { id: string } = world.courseA) => c.id;
const base = (courseId = cid()) => `/api/admin/courses/${courseId}`;
const xlsx = (as: string | undefined, templateId: string, query = "", courseId = cid()) =>
  call(xlsxGet, "GET", `${base(courseId)}/templates/${templateId}/export.xlsx`, { as, params: { courseId, templateId }, query });
const zip = (as: string | undefined, templateId: string, query = "", courseId = cid()) =>
  call(imagesGet, "GET", `${base(courseId)}/templates/${templateId}/export-images.zip`, { as, params: { courseId, templateId }, query });

async function workbookOf(res: Response): Promise<ExcelJS.Workbook> {
  expect(res.status).toBe(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never);
  return wb;
}
const header = (sheet: ExcelJS.Worksheet) => (sheet.getRow(1).values as unknown[]).slice(1);
const noteOf = (cell: ExcelJS.Cell) => {
  const value = cell.note as string | { texts: { text: string }[] } | undefined;
  return typeof value === "object" ? value.texts.map((t) => t.text).join("") : value;
};
const column = (sheet: ExcelJS.Worksheet, col: string) => {
  const out: unknown[] = [];
  sheet.eachRow((r, i) => i > 1 && out.push(r.getCell(col).value));
  return out;
};

describe("xlsx: 목록 구성과 상태", () => {
  it("활성 명단 + 엔트리 있는 이동·비활성 학생, 엔트리 없는 학생은 미작성. 다른 교사의 학생은 섞이지 않는다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id, { status: "submitted", score: 7.5, data: { rows: [{ id: "r1", cells: { memo: "첫째\n둘째" } }] }, teacher: { cells: { r1: { opinion: "좋음" } } } });
    await seedEntry(t.id, world.inactiveA.id, { status: "draft" });
    const mover = await makeStudent({ course: world.courseA, number: 20, name: "이동생" });
    await seedEntry(t.id, mover.id, { status: "graded", score: 9 });
    await db.student.update({ where: { id: mover.id }, data: { courseId: courseMoved.id, number: 77 } });
    const other = await seedTemplate(world.courseB.id);
    await seedEntry(other.id, world.studentB1.id);

    const res = await xlsx(sA, t.id, "?teacherColumns=1");
    expect(res.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const disposition = res.headers.get("content-disposition")!;
    expect(disposition).toMatch(/^attachment; filename="[^"]*\.xlsx"; filename\*=UTF-8''/);
    expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1])).toMatch(/^수학 1학년 1반_수행평가_\d{4}-\d{2}-\d{2}\.xlsx$/);
    const sheet = (await workbookOf(res)).getWorksheet("수행평가")!;
    // 번호 순 명단(1, 2) 다음에 명단 밖(비활성 3, 이동 77)
    expect(sheet.getRow(2).getCell("A").value).toBe(1);
    const rows: [unknown, unknown, unknown][] = [];
    sheet.eachRow((r, i) => i > 1 && rows.push([r.getCell("A").value, r.getCell("B").value, r.getCell("C").value]));
    expect(rows).toEqual([
      [1, "가학생", "제출"],
      [1, "가학생", "제출"],
      [2, "나학생", "미작성"],
      [3, "휴학생", "미제출(임시저장) (비활성)"],
      [3, "휴학생", "미제출(임시저장) (비활성)"],
      [77, "이동생", "채점 완료 (다른 강좌로 이동)"],
      [77, "이동생", "채점 완료 (다른 강좌로 이동)"],
    ]);
    expect(JSON.stringify(rows)).not.toContain("다학생");
    expect(header(sheet)).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "소견", "사진", "교사 의견"]);
    expect(sheet.getRow(2).getCell("D").value).toBe("2026-12-01 09:30");
    expect(sheet.getRow(2).getCell("E").value).toBe("2026-12-01 09:30");
    expect(sheet.getRow(2).getCell("F").value).toBe(7.5);
    expect(sheet.getRow(3).getCell("F").value).toBeNull();
    expect(sheet.getRow(2).getCell("H").value).toBe("첫째\n둘째");
    expect(sheet.getRow(2).getCell("J").value).toBe("좋음");
    expect(sheet.getRow(5).getCell("D").value).toBe("2026-12-01 09:30"); // 미제출: 마지막 저장은 있고
    expect(sheet.getRow(5).getCell("E").value).toBeNull(); // 제출 시각은 없다
  });

  it("관찰기록 표: 기본으로 교사 열 포함, 제출 시각 열은 '기록 확정 시각', 상태는 기록 없음·기록 중·기록 완료", async () => {
    const t = await seedTemplate(cid(), OBSERVATION);
    await seedEntry(t.id, world.studentA1.id, { status: "graded", data: {}, teacher: { cells: { r1: { obs: "발표 적극적" } } } });
    await seedEntry(t.id, world.studentA2.id, { status: "draft", data: {} });
    const sheet = (await workbookOf(await xlsx(sA, t.id))).getWorksheet("수행평가")!;
    expect(header(sheet)).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "기록 확정 시각", "총점", "행", "관찰"]);
    expect(sheet.getRow(2).getCell("C").value).toBe("기록 완료");
    expect(sheet.getRow(2).getCell("H").value).toBe("발표 적극적");
    expect(sheet.getRow(4).getCell("C").value).toBe("기록 중");
    const none = await seedTemplate(cid(), OBSERVATION, "기록 없는 표");
    const empty = (await workbookOf(await xlsx(sA, none.id))).worksheets[0];
    expect(column(empty, "C")).toEqual(["기록 없음", "기록 없음"]);
  });

  it("가변 행: 학생이 지운 행에 남은 교사 값·메모는 '삭제된 행'으로 묶음 끝에 싣는다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "a", cells: { memo: "첫 행" } }, { id: "b", cells: { memo: "둘째 행" } }] }, teacher: { cells: { gone: { opinion: "지워진 행 의견" } } } });
    await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "gone", columnKey: "memo", body: "지워진 행 메모" } });
    const sheet = (await workbookOf(await xlsx(sA, t.id, "?teacherColumns=1"))).getWorksheet("수행평가")!;
    expect(column(sheet, "G").slice(0, 3)).toEqual([1, 2, "삭제된 행"]);
    expect(sheet.getRow(4).getCell("J").value).toBe("지워진 행 의견");
    expect(noteOf(sheet.getRow(4).getCell("H"))).toBe("지워진 행 메모");
  });
});

describe("xlsx: 옵션", () => {
  it("교사 열 포함/제외·숨긴 열 포함/제외(총점 열 포함). 옵션이 없으면 스키마의 export.includeTeacherColumns, 없으면 포함", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "x", old: "옛 값" } }] }, teacher: { cells: { r1: { opinion: "의견" } } }, score: 3 });
    const headerOf = async (query: string) => header((await workbookOf(await xlsx(sA, t.id, query))).worksheets[0]);
    expect(await headerOf("")).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "소견", "사진", "교사 의견"]);
    expect(await headerOf("?teacherColumns=0")).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "행", "소견", "사진"]);
    expect(await headerOf("?teacherColumns=1")).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "소견", "사진", "교사 의견"]);
    expect(await headerOf("?teacherColumns=0&hidden=1")).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "행", "소견", "사진", "옛 열 (삭제된 열)"]);
    const sheet = (await workbookOf(await xlsx(sA, t.id, "?teacherColumns=1&hidden=1"))).worksheets[0];
    expect(sheet.getRow(2).getCell("K").value).toBe("옛 값");
    const withDefault = await seedTemplate(cid(), { ...SCHEMA, export: { includeTeacherColumns: true } }, "기본 포함");
    expect(header((await workbookOf(await xlsx(sA, withDefault.id))).worksheets[0])).toContain("교사 의견");
    expect(header((await workbookOf(await xlsx(sA, withDefault.id, "?teacherColumns=0"))).worksheets[0])).not.toContain("교사 의견");
  });

  it("layout=perStudent는 학생마다 시트", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id);
    const wb = await workbookOf(await xlsx(sA, t.id, "?layout=perStudent"));
    expect(wb.worksheets.map((s) => s.name)).toEqual(["1번 가학생", "2번 나학생"]);
    expect(wb.worksheets[1].getRow(2).getCell("C").value).toBe("미작성");
  });

  it("알 수 없는 옵션·값은 400", async () => {
    const t = await seedTemplate(cid());
    for (const query of ["?layout=x", "?teacherColumns=2", "?hidden=true", "?foo=1"]) {
      const res = await xlsx(sA, t.id, query);
      expect([res.status, await errorCode(res)]).toEqual([400, "invalid_request"]);
    }
    const bad = await zip(sA, t.id, "?layout=single");
    expect(bad.status).toBe(400);
  });
});

describe("xlsx: 셀 메모와 수식 주입", () => {
  it("교사 메모는 그 셀의 주석(숨긴 열 메모는 hidden=1일 때만), 수식으로 시작하는 학생 입력은 문자열 그대로 텍스트 서식", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "=HYPERLINK(\"http://x\")", old: "-옛" } }] } });
    for (const [key, body] of [["memo", "메모 하나"], ["old", "숨긴 열 메모"]]) {
      await db.cellNote.create({ data: { entryId: e.id, studentId: world.studentA1.id, teacherId: world.teacherA.id, rowId: "r1", columnKey: key, body } });
    }
    const sheet = (await workbookOf(await xlsx(sA, t.id, "?teacherColumns=0"))).worksheets[0];
    expect(sheet.getRow(2).getCell("F").value).toBe(1);
    expect(sheet.getRow(2).getCell("G").value).toBe("=HYPERLINK(\"http://x\")");
    expect(noteOf(sheet.getRow(2).getCell("G"))).toBe("메모 하나");
    expect(sheet.getRow(2).getCell("I").value).toBeNull(); // 숨긴 열은 기본 제외(주석도 없다)
    const all = (await workbookOf(await xlsx(sA, t.id, "?teacherColumns=0&hidden=1"))).worksheets[0];
    expect(noteOf(all.getRow(2).getCell("I"))).toBe("숨긴 열 메모");
    expect(all.getRow(2).getCell("I").value).toBe("-옛");
  });
});

describe("xlsx: 권한", () => {
  it("소유 교사 200(owner도 남의 강좌는 403), 다른 교사 403, 학생 403, 무세션 401, 없는 템플릿 404·다른 강좌 템플릿 404, DB는 감사 한 줄 외에 바뀌지 않는다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id);
    const otherCourse = await seedTemplate(courseMoved.id);
    expect((await xlsx(sA, t.id)).status).toBe(200);
    expect((await xlsx(st1, t.id)).status).toBe(403);
    const none = await xlsx(undefined, t.id);
    expect([none.status, await errorCode(none)]).toEqual([401, "unauthorized"]);
    expect((await xlsx(sA, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await xlsx(sA, otherCourse.id)).status).toBe(404); // 내 다른 강좌의 템플릿
    expect((await xlsx(sA, "not-a-uuid")).status).toBe(404);
    const params = { courseId: cid(), templateId: t.id };
    await expectOtherTeacherForbidden(
      [
        { name: "xlsx", handler: xlsxGet, method: "GET", path: `${base()}/templates/${t.id}/export.xlsx`, params },
        { name: "사진 zip", handler: imagesGet, method: "GET", path: `${base()}/templates/${t.id}/export-images.zip`, params },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    expect(access.calls).toEqual([]);
    const cross = await xlsx(sB, t.id, "", world.courseB.id); // B의 강좌 경로에 A의 템플릿 id
    expect(cross.status).toBe(404);
  });

  it("읽기 전용 학년도·보관·비공개 템플릿도 내보낼 수 있다", async () => {
    const t = await seedTemplate(courseRO.id);
    await seedEntry(t.id, studentRO.id);
    const wb = await workbookOf(await xlsx(sA, t.id, "", courseRO.id));
    expect(column(wb.worksheets[0], "B")).toEqual(["읽기전용생", "읽기전용생"]); // 고정 행 둘
    const archived = await seedTemplate(cid());
    await db.sheetTemplate.update({ where: { id: archived.id }, data: { archivedAt: new Date(), published: false } });
    expect((await xlsx(sA, archived.id)).status).toBe(200);
  });

  it("조회만 한다: 내보내기는 감사 한 줄(sheet.export, 템플릿 id와 옵션만) 외에 DB를 바꾸지 않는다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const before = JSON.parse(await dbSnapshot()) as Record<string, string[]>;
    expect((await xlsx(sA, t.id, "?layout=perStudent&teacherColumns=1&hidden=1")).status).toBe(200);
    const after = JSON.parse(await dbSnapshot()) as Record<string, string[]>;
    const changed = Object.keys(after).filter((table) => JSON.stringify(after[table]) !== JSON.stringify(before[table]));
    expect(changed).toEqual(["audit_log"]);
    const log = await db.auditLog.findMany({ where: { action: "sheet.export" } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, courseId: cid(), target: t.id, meta: { layout: "perStudent", teacherColumns: true, hidden: true } });
    expect(JSON.stringify(log[0])).not.toMatch(/가학생|나학생/);
  });

  it("교사당 xlsx 동시 생성은 한 건: 겹치면 429 export_busy", async () => {
    const t = await seedTemplate(cid());
    const statuses = (await Promise.all([xlsx(sA, t.id), xlsx(sA, t.id)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 429]);
    expect((await xlsx(sA, t.id)).status).toBe(200); // 끝나면 풀린다
  });

  it("?check=1도 교사당 동시 1건이고(자료를 읽는 비용이 같다), 확인이 끝난 직후의 내려받기는 거절되지 않는다", async () => {
    const t = await seedTemplate(cid());
    const results = await Promise.all(Array.from({ length: 10 }, () => xlsx(sA, t.id, "?check=1")));
    expect(results.some((r) => r.status === 200)).toBe(true);
    const refused = results.filter((r) => r.status !== 200);
    expect(refused.length).toBeGreaterThan(0);
    for (const res of refused) expect(await errorCode(res)).toBe("export_busy");
    expect((await xlsx(sA, t.id)).status).toBe(200);
  });
});

describe("사진 zip", () => {
  const entriesOf = async (res: Response) => {
    expect(res.status).toBe(200);
    const z = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
    return z;
  };

  it("셀에 붙은 사진만 xlsx의 사진 셀과 같은 이름으로 담는다(제출본에만 남은 사진·고아 업로드·숨긴 열·학생 이름 없음)", async () => {
    const t = await seedTemplate(cid(), { ...SCHEMA, columns: [...SCHEMA.columns, { key: "hp", label: "숨긴 사진", type: "image", hidden: true }] });
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: {} }, { id: "r2", cells: {} }] } });
    const a1 = await attach(e.id, world.studentA1.id, "photo", "r1", "첫.png");
    const a2 = await attach(e.id, world.studentA1.id, "photo", "r1", "둘.png");
    const a3 = await attach(e.id, world.studentA1.id, "photo", "r2", "=셋.png");
    const hidden = await attach(e.id, world.studentA1.id, "hp", "r1", "숨김.png");
    const kept = await attach(e.id, world.studentA1.id, "photo", "r2", "제출본.png");
    await attach(e.id, world.studentA1.id, "photo", "r2", "고아.png");
    await db.sheetEntry.update({
      where: { id: e.id },
      data: { dataJson: { rows: [{ id: "r1", cells: { photo: [a1.id, a2.id], hp: [hidden.id] } }, { id: "r2", cells: { photo: [a3.id] } }] } },
    });
    await db.sheetEntryVersion.create({ data: { entryId: e.id, studentId: world.studentA1.id, version: 9, dataJson: { rows: [{ id: "r2", cells: { photo: [kept.id] } }] }, teacherJson: {}, status: "submitted", reason: "submit", submittedAt: new Date() } });
    const m = await makeStudent({ course: world.courseA, number: 20, name: "이동생" });
    const e2 = await seedEntry(t.id, m.id, { data: { rows: [{ id: "r1", cells: {} }] } });
    const b1 = await attach(e2.id, m.id, "photo", "r1", "이동.png");
    await db.sheetEntry.update({ where: { id: e2.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [b1.id] } }] } } });
    await db.student.update({ where: { id: m.id }, data: { courseId: courseMoved.id, number: 1 } }); // 번호가 활성 학생과 겹친다

    const res = await zip(sA, t.id);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(decodeURIComponent(res.headers.get("content-disposition")!.split("filename*=UTF-8''")[1])).toMatch(/^수학 1학년 1반_수행평가_사진_\d{4}-\d{2}-\d{2}\.zip$/);
    const z = await entriesOf(res);
    const names = Object.keys(z.files).sort();
    expect(names).toEqual(["01-2_1_photo_1.png", "01_1_photo_1.png", "01_1_photo_2.png", "01_2_photo_1.png"]);
    expect(names.join("")).not.toMatch(/이동생|가학생/);
    expect(Buffer.from(await z.file("01_1_photo_2.png")!.async("nodebuffer"))).toEqual(PNG);

    // xlsx 사진 셀의 문구와 zip 안 이름이 일치한다
    const sheet = (await workbookOf(await xlsx(sA, t.id, "?teacherColumns=0"))).worksheets[0];
    const cells: string[] = [];
    sheet.eachRow((r, i) => i > 1 && cells.push(String(r.getCell("H").value ?? "")));
    const text = cells.join("\n");
    for (const name of names) expect(text).toContain(`→ ${name}`);
    expect(text).toContain("=셋.png → 01_2_photo_1.png");
    expect(text).not.toContain("제출본.png");
    expect(text).not.toContain("고아.png");

    const all = await entriesOf(await zip(sA, t.id, "?hidden=1"));
    expect(Object.keys(all.files)).toContain("01_1_hp_1.png");
    expect(Object.keys(all.files)).toHaveLength(5);
  });

  it("사진이 없으면 404 no_images, 디스크에서 사라진 파일은 건너뛴다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id);
    const none = await zip(sA, t.id);
    expect([none.status, await errorCode(none)]).toEqual([404, "no_images"]);
    const e = await db.sheetEntry.findFirstOrThrow({ where: { templateId: t.id } });
    const lost = await attach(e.id, world.studentA1.id, "photo", "r1", "없음.png");
    const ok = await attach(e.id, world.studentA1.id, "photo", "r1", "있음.png");
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [lost.id, ok.id] } }] } } });
    await import("node:fs/promises").then((fs) => fs.rm(pathForKey(lost.storageKey)));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const z = await entriesOf(await zip(sA, t.id));
    spy.mockRestore();
    expect(Object.keys(z.files)).toEqual(["01_1_photo_2.png"]);
  });

  it("권한: 다른 교사·학생 403, 무세션 401. 다른 교사의 사진은 내 zip에 들어오지 않는다. 감사 한 줄", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await attach(e.id, world.studentA1.id, "photo", "r1", "a.png");
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [a.id] } }] } } });
    const other = await seedTemplate(world.courseB.id);
    const e2 = await seedEntry(other.id, world.studentB1.id);
    const b = await attach(e2.id, world.studentB1.id, "photo", "r1", "b.png");
    await db.sheetEntry.update({ where: { id: e2.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [b.id] } }] } } });
    expect((await zip(sB, t.id)).status).toBe(403);
    expect((await zip(st1, t.id)).status).toBe(403);
    expect((await zip(undefined, t.id)).status).toBe(401);
    expect(await db.auditLog.count({ where: { action: "sheet.export_images" } })).toBe(0);
    const z = await entriesOf(await zip(sA, t.id));
    expect(Object.keys(z.files)).toEqual(["01_1_photo_1.png"]);
    const log = await db.auditLog.findMany({ where: { action: "sheet.export_images" } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorType: "teacher", actorId: world.teacherA.id, target: t.id, meta: { hidden: false } });
  });
});

describe("사진 zip: 보강", () => {
  const seedPhotos = async (count: number, size = 1024 * 1024) => {
    const t = await seedTemplate(cid(), { ...SCHEMA, columns: [{ key: "photo", label: "사진", type: "image", maxCount: 10 }] });
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: {} }] } });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const a = await attach(e.id, world.studentA1.id, "photo", "r1", `${i}.png`);
      writeFileSync(pathForKey(a.storageKey), Buffer.alloc(size, i));
      ids.push(a.id);
    }
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: ids } }] } } });
    return { t, e, ids };
  };

  it("다른 엔트리·다른 학생의 첨부 id를 내 셀에 넣어도 zip·xlsx에 들어가지 않는다", async () => {
    const mine = await seedPhotos(1);
    const other = await seedTemplate(world.courseB.id);
    const e2 = await seedEntry(other.id, world.studentB1.id);
    const foreign = await attach(e2.id, world.studentB1.id, "photo", "r1", "남의.png"); // 다른 교사의 학생
    const sibling = await seedEntry((await seedTemplate(cid())).id, world.studentA2.id); // 같은 교사의 다른 엔트리
    const sib = await attach(sibling.id, world.studentA2.id, "photo", "r1", "옆.png");
    await db.sheetEntry.update({ where: { id: mine.e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [...mine.ids, foreign.id, sib.id] } }] } } });
    const z = await JSZip.loadAsync(Buffer.from(await (await zip(sA, mine.t.id)).arrayBuffer()));
    expect(Object.keys(z.files)).toEqual(["01_1_photo_1.png"]);
    const sheet = (await workbookOf(await xlsx(sA, mine.t.id, "?teacherColumns=0"))).worksheets[0];
    const text = String(sheet.getRow(2).getCell("G").value);
    expect(text).toContain("0.png");
    expect(text).not.toMatch(/남의|옆/);
  });

  it("내려받기가 중간에 끊기면 열어 둔 사진 파일이 모두 닫히고 잠금이 풀린다", async () => {
    const { t } = await seedPhotos(3, 4 * 1024 * 1024);
    opened.streams.length = 0;
    const res = await zip(sA, t.id);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let got = 0;
    while (got < 1024 * 1024) got += (await reader.read()).value!.length;
    expect(opened.streams.length).toBeGreaterThan(0);
    await reader.cancel();
    await vi.waitFor(() => expect(opened.streams.every((s) => s.destroyed)).toBe(true));
    await vi.waitFor(async () => expect((await zip(sA, t.id, "?check=1")).status).toBe(200)); // 잠금 해제
  });

  it("교사당 zip 동시 생성 한 건(429 export_busy), 스트림을 끝까지 보내면 풀린다", async () => {
    const { t } = await seedPhotos(1);
    const first = await zip(sA, t.id);
    expect(first.status).toBe(200);
    const second = await zip(sA, t.id);
    expect([second.status, await errorCode(second), second.headers.get("retry-after")]).toEqual([429, "export_busy", "5"]);
    expect((await zip(sA, t.id, "?check=1")).status).toBe(429);
    await first.arrayBuffer();
    await vi.waitFor(async () => expect((await zip(sA, t.id, "?check=1")).status).toBe(200));
    const again = await zip(sA, t.id);
    expect(again.status).toBe(200);
    await again.arrayBuffer();
  });
});

describe("확인(check=1)과 옵션", () => {
  it("check=1은 파일을 만들지 않고 JSON으로 답하며 감사도 남기지 않는다. 사진이 없으면 404 no_images, 권한은 같다", async () => {
    const t = await seedTemplate(cid());
    await seedEntry(t.id, world.studentA1.id);
    const ok = await xlsx(sA, t.id, "?check=1");
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
    const none = await zip(sA, t.id, "?check=1");
    expect([none.status, await errorCode(none)]).toEqual([404, "no_images"]);
    expect((await xlsx(sB, t.id, "?check=1")).status).toBe(403);
    expect((await xlsx(undefined, t.id, "?check=1")).status).toBe(401);
    expect(await db.auditLog.count({ where: { action: { startsWith: "sheet.export" } } })).toBe(0);
  });

  it("같은 옵션을 두 번 쓰면 400, zip 감사에는 hidden만 남고 긴 제목이어도 파일 이름에 날짜와 확장자가 남는다", async () => {
    const dup = await xlsx(sA, (await seedTemplate(cid())).id, "?hidden=0&hidden=1");
    expect(dup.status).toBe(400);
    const long = await seedTemplate(cid(), SCHEMA, "긴".repeat(150));
    await seedEntry(long.id, world.studentA1.id);
    const res = await xlsx(sA, long.id);
    const name = decodeURIComponent(res.headers.get("content-disposition")!.split("filename*=UTF-8''")[1]);
    expect(name).toMatch(/_\d{4}-\d{2}-\d{2}\.xlsx$/);
    const photos = await seedTemplate(cid(), { ...SCHEMA });
    const e = await seedEntry(photos.id, world.studentA1.id);
    const a = await attach(e.id, world.studentA1.id, "photo", "r1", "a.png");
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [a.id] } }] } } });
    const sent = await zip(sA, photos.id);
    expect(sent.status).toBe(200);
    await sent.arrayBuffer();
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "sheet.export_images" } });
    expect(log.meta).toEqual({ hidden: false });
  });
});

describe("사진 없음 문구", () => {
  it("셀에 붙은 사진이 없으면 '표에 붙은 사진이 없습니다.', 삭제한 열에만 있으면 hidden 옵션을 안내한다", async () => {
    const t = await seedTemplate(cid(), { ...SCHEMA, columns: [{ key: "photo", label: "사진", type: "image" }, { key: "hp", label: "숨긴 사진", type: "image", hidden: true }] });
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: {} }] } });
    const message = async (query: string) => ((await (await zip(sA, t.id, query)).json()) as { error: { message: string } }).error.message;
    expect(await message("?check=1")).toBe("표에 붙은 사진이 없습니다.");
    const hidden = await attach(e.id, world.studentA1.id, "hp", "r1", "숨김.png");
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { hp: [hidden.id] } }] } } });
    expect(await message("?check=1")).toBe("삭제한 열에만 사진이 있습니다. '삭제한 열 포함'을 켜 주세요.");
    expect(await message("")).toBe("삭제한 열에만 사진이 있습니다. '삭제한 열 포함'을 켜 주세요.");
    expect((await zip(sA, t.id, "?check=1&hidden=1")).status).toBe(200);
  });
});

describe("xlsx: 교사가 지정한 문항(이슈 113, 결정 T)", () => {
  it("엔트리에 값이 없어도 지정 문항이 요약으로 나가고, 비공개 문항은 '[비공개 문항]' 표시(요약 포함, 교사용)다", async () => {
    await db.problem.deleteMany();
    await db.unit.deleteMany();
    const unit = await db.unit.create({ data: { courseId: cid(), chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1 } });
    const open = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "공개 지정 문항", sort: 1, published: true } });
    const hidden = await db.problem.create({ data: { unitId: unit.id, difficulty: "mid", bodyMd: "비공개 지정 문항", sort: 1, published: false } });
    const schema: TemplateSchema = {
      version: 1,
      mode: "assessment",
      layout: "rows",
      rowMode: "fixed",
      rowCount: 2,
      columns: [{ key: "ref", label: "지정문항", type: "problem_ref", presets: { r1: open.id, r2: hidden.id } }, { key: "memo", label: "소견", type: "long_text" }],
    };
    const t = await seedTemplate(cid(), schema, "지정 표");
    await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const sheet = (await workbookOf(await xlsx(sA, t.id))).worksheets[0];
    const col = (header(sheet) as string[]).indexOf("지정문항") + 1;
    const cells: unknown[] = [];
    sheet.eachRow((r, i) => i > 1 && cells.push(r.getCell(col).value));
    expect(cells[0]).toBe("1-1 다항식 · 하 · 공개 지정 문항");
    expect(cells[1]).toBe("1-1 다항식 · 중 · 비공개 지정 문항 [비공개 문항]");
  });
});
