import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listGet } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/entries/route";
import { GET as xlsxGet } from "@/app/api/admin/courses/[courseId]/templates/[templateId]/export.xlsx/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as submitPost } from "@/app/api/courses/[courseId]/entries/[entryId]/submit/route";
import { GET as mineGet } from "@/app/api/courses/[courseId]/entries/mine/route";
import { db } from "@/lib/db";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { newEntryStorageKey, pathForKey } from "@/modules/files/storage";
import type { EntryListItem } from "@/modules/sheets/teacher-entries";
import type { TemplateSchema } from "@/modules/sheets/types";
import { runMaintenance } from "../../worker/src/maintenance";
import { json, routeCaller } from "./support/auth-http";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 자동 제출 없음·임시저장/제출 구분(3단계 관문, ADR 0022 6절): 마감(isOpen 닫힘)·세션 만료·worker 정리가 지나도 draft는 draft로 남고,
// 교사 화면과 xlsx에는 '미제출(임시저장)'로 나온다. 3단계의 isOpen은 항상 열려 있어 시험이 닫는다. 코드 경로가 없음은 tests/unit/sheets-no-auto-submit-static.test.ts가 고정한다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ open: true }));
vi.mock("@/modules/access", () => ({ isOpen: async () => access.open }));

const rawCall = routeCaller((token) => (cookie.token = token));
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

let world: World;
let sA: string;
let st1: string;

beforeAll(async () => {
  vi.stubEnv("FILES_DIR", mkdtempSync(join(tmpdir(), "classroom-no-auto-submit-")));
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  cookie.token = undefined;
  access.open = true;
  await resetRuntime();
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  studentOf.clear();
  studentOf.set(st1, world.studentA1.id);
});

const SCHEMA: TemplateSchema = { version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 1, columns: [{ key: "memo", label: "소감", type: "text", required: true }] };
const cid = () => world.courseA.id;
const seedDraft = async () => {
  const template = await db.sheetTemplate.create({ data: { courseId: cid(), title: "수행평가", mode: "assessment", schemaJson: SCHEMA as never, version: 1, published: true } });
  const at = new Date("2026-12-01T00:30:00Z"); // 서울 09:30
  const entry = await db.sheetEntry.create({
    data: { templateId: template.id, studentId: world.studentA1.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { memo: "쓰던 중" } }] }, lastSavedAt: at },
  });
  return { template, entry };
};
const statusOf = async (id: string) => (await db.sheetEntry.findUniqueOrThrow({ where: { id }, select: { status: true, version: true, submittedAt: true } }));

const teacherLabel = async (templateId: string) => {
  const res = await call(listGet, "GET", `/api/admin/courses/${cid()}/templates/${templateId}/entries`, { as: sA, params: { courseId: cid(), templateId } });
  expect(res.status).toBe(200);
  return (await json<{ entries: EntryListItem[] }>(res)).entries.find((e) => e.studentId === world.studentA1.id)!.label;
};
const xlsxStatus = async (templateId: string) => {
  const res = await call(xlsxGet, "GET", `/api/admin/courses/${cid()}/templates/${templateId}/export.xlsx`, { as: sA, params: { courseId: cid(), templateId } });
  expect(res.status).toBe(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never);
  const sheet = wb.worksheets[0];
  const rows: Record<string, unknown>[] = [];
  sheet.eachRow((row, i) => i > 1 && rows.push({ number: row.getCell("A").value, status: row.getCell("C").value, submittedAt: row.getCell("E").value }));
  return rows.find((r) => r.number === world.studentA1.number)!;
};

describe("자동 제출 없음", () => {
  it("마감(isOpen 닫힘) 뒤에도 draft로 남고, 학생의 쓰기·제출은 423이며, 교사 화면과 xlsx에는 '미제출(임시저장)'이다", async () => {
    const { template, entry } = await seedDraft();
    access.open = false;
    const patched = await call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${entry.id}`, { as: st1, params: { courseId: cid(), entryId: entry.id }, body: { cells: [] }, headers: { "if-match": '"1"' } });
    const submitted = await call(submitPost, "POST", `/api/courses/${cid()}/entries/${entry.id}/submit`, { as: st1, params: { courseId: cid(), entryId: entry.id }, empty: true });
    expect([patched.status, submitted.status]).toEqual([423, 423]);
    expect((await call(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } })).status).toBe(200); // 읽기는 된다
    expect(await statusOf(entry.id)).toMatchObject({ status: "draft", submittedAt: null });

    expect(await teacherLabel(template.id)).toBe("미제출(임시저장)");
    expect(await xlsxStatus(template.id)).toMatchObject({ status: "미제출(임시저장)", submittedAt: null });
    expect(await statusOf(entry.id)).toMatchObject({ status: "draft", submittedAt: null }); // 교사가 보기만 해도 바뀌지 않는다
  });

  it("세션이 만료·폐기돼도 draft는 그대로이고, 먼 미래 시각의 worker 정리도 엔트리 상태를 바꾸지 않는다", async () => {
    const { template, entry } = await seedDraft();
    // worker 첨부 정리가 실제로 도는 경로: 셀이 가리키는 사진(남는다)과 오래된 고아 사진(지워진다)을 둔다
    const photo = async (name: string) => {
      const storageKey = newEntryStorageKey();
      mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
      writeFileSync(pathForKey(storageKey), "png");
      return db.entryAttachment.create({ data: { entryId: entry.id, studentId: world.studentA1.id, columnKey: "photo", rowId: "r1", storageKey, originalName: name, mime: "image/png", size: 3, sha256: "b".repeat(64), createdAt: new Date("2026-01-01T00:00:00Z") } });
    };
    const kept = await photo("붙은 사진.png");
    const orphan = await photo("고아 사진.png");
    await db.sheetEntry.update({ where: { id: entry.id }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "쓰던 중", photo: [kept.id] } }] } } });
    const before = await db.sheetEntry.findUniqueOrThrow({ where: { id: entry.id } });

    // 세션 만료: 만료 시각 이후의 요청은 세션을 찾지 못하고(401), 엔트리는 그대로
    const expired = await createSession({ studentId: world.studentA1.id });
    const farFuture = new Date(expired.expiresAt.getTime() + 24 * 3600_000);
    expect(await findActiveSession(expired.token, farFuture)).toBeNull();
    await db.session.updateMany({ where: { studentId: world.studentA1.id }, data: { expiresAt: new Date("2026-01-01T00:00:00Z") } });
    const stale = await call(mineGet, "GET", `/api/courses/${cid()}/entries/mine`, { as: st1, params: { courseId: cid() } });
    expect(stale.status).toBe(401);

    // worker 정리(고아 파일·변환 대기·학생 첨부)가 먼 미래 시각으로 돌아도
    await runMaintenance({ send: async () => null }, new Date("2031-01-01T00:00:00Z"));

    expect(await db.entryAttachment.findUnique({ where: { id: orphan.id } })).toBeNull(); // 정리가 실제로 돌았다
    expect(existsSync(pathForKey(orphan.storageKey))).toBe(false);
    expect(await db.entryAttachment.findUnique({ where: { id: kept.id } })).not.toBeNull();
    expect(await db.sheetEntry.findUniqueOrThrow({ where: { id: entry.id } })).toEqual(before);
    expect(await teacherLabel(template.id)).toBe("미제출(임시저장)");
  });

  it("제출은 학생이 제출 요청을 보낼 때만 생기고, 그 뒤에야 교사 화면과 xlsx가 '제출'이다", async () => {
    const { template, entry } = await seedDraft();
    expect(await teacherLabel(template.id)).toBe("미제출(임시저장)");
    const res = await call(submitPost, "POST", `/api/courses/${cid()}/entries/${entry.id}/submit`, { as: st1, params: { courseId: cid(), entryId: entry.id }, empty: true });
    expect(res.status).toBe(200);
    expect(await statusOf(entry.id)).toMatchObject({ status: "submitted" });
    expect(await teacherLabel(template.id)).toBe("제출");
    expect(await xlsxStatus(template.id)).toMatchObject({ status: "제출" });
  });
});
