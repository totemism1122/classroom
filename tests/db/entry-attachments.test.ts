import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminAttachmentGet } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
import { POST as reopenPost } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/reopen/route";
import { POST as firstAttachmentPost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/attachments/route";
import { POST as attachmentPost } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/route";
import { DELETE as attachmentDelete, GET as attachmentGet } from "@/app/api/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
import { PATCH as entryPatch } from "@/app/api/courses/[courseId]/entries/[entryId]/route";
import { POST as submitPost } from "@/app/api/courses/[courseId]/entries/[entryId]/submit/route";
import { POST as firstSavePost } from "@/app/api/courses/[courseId]/templates/[templateId]/entry/route";
import { API_CSP } from "@/lib/csp";
import { db } from "@/lib/db";
import { createSession } from "@/modules/auth/session";
import type { EntryView } from "@/modules/sheets/entries";
import type { AttachmentView } from "@/modules/sheets/attachments";
import { FILE_CSP } from "@/modules/files/serve";
import { isEntryStorageKey, newEntryStorageKey, pathForKey } from "@/modules/files/storage";
import type { TemplateSchema } from "@/modules/sheets/types";
import { ORPHAN_AGE_MS, deleteOrphanAttachments, removeStaleEntryFiles, removeStaleFiles, runMaintenance } from "../../worker/src/maintenance";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { SITE, authHeaders, errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";
import { PHOTO_RECEIVE_TIMEOUT_MS } from "@/modules/files/upload";
import { exifTags, leaked, photoJpeg, photoPng, photoWebp } from "../support/photo";

// 학생 첨부(이슈 109, ADR 0022 2·4절): 업로드·조회·삭제 권한, 형식·용량, 셀 값 검증, 삭제·정리. 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});
const access = vi.hoisted(() => ({ open: true, calls: [] as unknown[][] }));
vi.mock("@/modules/access", () => ({
  isOpen: async (...args: unknown[]) => {
    access.calls.push(args);
    return access.open;
  },
}));

const rawCall = routeCaller((token) => (cookie.token = token));
// 학생 요청에는 화면처럼 X-Student-Id를 싣는다(ADR 0022 2절 M1). 헤더 없는 요청은 rawCall로 직접 부른다.
const studentOf = new Map<string, string>();
const call: typeof rawCall = (handler, method, path, opts = {}) => {
  const id = opts.as ? studentOf.get(opts.as) : undefined;
  return rawCall(handler, method, path, id ? { ...opts, headers: { "x-student-id": id, ...opts.headers } } : opts);
};

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const MiB = 1024 * 1024;

let world: World;
let courseRO: { id: string };
let studentRO: { id: string };
let filesDir: string;
let sA: string;
let sB: string;
let st1: string;
let st2: string;
let stB: string;
let stRO: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-attach-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET); // 분당 업로드 한도의 키(rate-limit)가 쓴다
  await resetDb();
  world = await makeWorld();
  courseRO = await makeCourse({ teacher: world.teacherA, year: await makeSchoolYear({ year: 2092, readOnly: true }), classNo: 7 });
  studentRO = await makeStudent({ course: courseRO, number: 1 });
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  cookie.token = undefined;
  access.open = true;
  access.calls = [];
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  st1 = (await createSession({ studentId: world.studentA1.id })).token;
  st2 = (await createSession({ studentId: world.studentA2.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
  stRO = (await createSession({ studentId: studentRO.id })).token;
  studentOf.clear();
  for (const [token, id] of [[st1, world.studentA1.id], [st2, world.studentA2.id], [stB, world.studentB1.id], [stRO, studentRO.id]]) studentOf.set(token, id);
});

// 고정 행 2개, 사진 열(필수, 최대 2장)·메모·사진 한 장짜리 열
const FIXED: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "photo", label: "사진", type: "image", required: true, maxCount: 2 },
    { key: "memo", label: "메모", type: "text" },
    { key: "single", label: "한 장", type: "image" },
    { key: "score", label: "점수", type: "number", teacherOnly: true },
  ],
};
const GROW: TemplateSchema = { ...FIXED, rowMode: "growable", rowCount: undefined, columns: FIXED.columns.map((c) => (c.key === "photo" ? { ...c, required: false } : c)) };

const seedTemplate = (courseId: string, schema: TemplateSchema = FIXED, over: { published?: boolean } = {}) =>
  db.sheetTemplate.create({ data: { courseId, title: "표", mode: schema.mode, schemaJson: schema as never, version: schema.version, published: over.published ?? true } });
const seedEntry = (templateId: string, studentId: string, over: { status?: "draft" | "submitted" | "graded"; data?: unknown } = {}) => {
  const status = over.status ?? "draft";
  const at = new Date();
  return db.sheetEntry.create({
    data: {
      templateId,
      studentId,
      status,
      dataJson: (over.data ?? { rows: [{ id: "r1", cells: { memo: "안녕" } }] }) as never,
      lastSavedAt: at,
      submittedAt: status === "draft" ? null : at,
      gradedAt: status === "graded" ? at : null,
    },
  });
};

const cid = (c: { id: string } = world.courseA) => c.id;
const upload = (as: string | undefined, entryId: string, bytes: Buffer | Uint8Array, name: string | null, slot: { column?: string; row?: string } = {}, opts: { courseId?: string; headers?: Record<string, string> } = {}) => {
  const courseId = opts.courseId ?? cid();
  const params = new URLSearchParams();
  params.set("column", slot.column ?? "photo");
  params.set("row", slot.row ?? "r1");
  if (name !== null) params.set("name", name);
  return rawCall(attachmentPost, "POST", `/api/courses/${courseId}/entries/${entryId}/attachments`, {
    as,
    params: { courseId, entryId },
    query: `?${params.toString()}`,
    raw: bytes as BodyInit,
    type: "application/octet-stream",
    headers: { ...(as && studentOf.get(as) ? { "x-student-id": studentOf.get(as)! } : {}), ...opts.headers },
  });
};
/** 엔트리가 없는 학생의 첫 사진(템플릿 경로). */
const uploadFirst = (as: string | undefined, templateId: string, bytes: Buffer | Uint8Array, name: string | null, slot: { column?: string; row?: string } = {}, headers: Record<string, string> = {}, courseId = cid()) => {
  const params = new URLSearchParams({ column: slot.column ?? "photo", row: slot.row ?? "r1" });
  if (name !== null) params.set("name", name);
  return rawCall(firstAttachmentPost, "POST", `/api/courses/${courseId}/templates/${templateId}/entry/attachments`, {
    as,
    params: { courseId, templateId },
    query: `?${params.toString()}`,
    raw: bytes as BodyInit,
    type: "application/octet-stream",
    headers: { ...(as && studentOf.get(as) ? { "x-student-id": studentOf.get(as)! } : {}), ...headers },
  });
};
/** 첨부 행(+디스크 파일)을 직접 만든다. */
async function seedAttachmentRow(entryId: string, studentId: string, over: { column?: string; row?: string; createdAt?: Date; size?: number; file?: boolean } = {}) {
  const storageKey = newEntryStorageKey();
  if (over.file !== false) {
    mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
    writeFileSync(pathForKey(storageKey), fixture("sample.png"));
  }
  return db.entryAttachment.create({
    data: { entryId, studentId, columnKey: over.column ?? "photo", rowId: over.row ?? "r1", storageKey, originalName: "a.png", mime: "image/png", size: over.size ?? 4, sha256: "b".repeat(64), createdAt: over.createdAt ?? new Date() },
  });
}
/** 정확히 size바이트인 올바른 JPEG: 압축 데이터 자리를 채운다. */
const pad = (size: number) => {
  const jpg = fixture("sample.jpg");
  return Buffer.concat([jpg.subarray(0, -2), Buffer.alloc(size - jpg.length, 1), jpg.subarray(-2)]);
};
const uploadOk = async (as: string, entryId: string, name = "sample.png", slot: { column?: string; row?: string } = {}, bytes: Buffer = fixture(name.replace(/\.jpeg$/, ".jpg"))) => {
  const res = await upload(as, entryId, bytes, name, slot);
  expect(res.status, `${name} ${JSON.stringify(slot)}`).toBe(201);
  return (await json<{ attachment: AttachmentView }>(res)).attachment;
};
const read = (as: string | undefined, entryId: string, attachmentId: string, courseId = cid(), headers?: Record<string, string>) =>
  rawCall(attachmentGet, "GET", `/api/courses/${courseId}/entries/${entryId}/attachments/${attachmentId}`, { as, params: { courseId, entryId, attachmentId }, headers });
const remove = (as: string | undefined, entryId: string, attachmentId: string, courseId = cid()) =>
  call(attachmentDelete, "DELETE", `/api/courses/${courseId}/entries/${entryId}/attachments/${attachmentId}`, { as, params: { courseId, entryId, attachmentId } });
const teacherRead = (as: string | undefined, entryId: string, attachmentId: string, courseId = cid()) =>
  rawCall(adminAttachmentGet, "GET", `/api/admin/courses/${courseId}/entries/${entryId}/attachments/${attachmentId}`, { as, params: { courseId, entryId, attachmentId } });
const patch = (as: string | undefined, entryId: string, body: unknown, ifMatch: string) =>
  call(entryPatch, "PATCH", `/api/courses/${cid()}/entries/${entryId}`, { as, params: { courseId: cid(), entryId }, body, headers: { "if-match": ifMatch } });
const submit = (as: string | undefined, entryId: string) =>
  call(submitPost, "POST", `/api/courses/${cid()}/entries/${entryId}/submit`, { as, params: { courseId: cid(), entryId }, empty: true });
const first = (as: string | undefined, templateId: string, body: unknown) =>
  call(firstSavePost, "POST", `/api/courses/${cid()}/templates/${templateId}/entry`, { as, params: { courseId: cid(), templateId }, body });

const entryOf = async (res: Response) => (await json<{ entry: EntryView }>(res)).entry;
const cell = (rowId: string, key: string, value: unknown) => ({ rowId, key, value });
const storedFiles = () => readdirSync(filesDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
const attachmentRows = (entryId: string) => db.entryAttachment.findMany({ where: { entryId }, orderBy: { createdAt: "asc" } });
const dataOf = async (entryId: string) => (await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } })).dataJson;

describe("업로드: 저장·응답", () => {
  it("png·jpeg·webp를 받아 서버가 만든 키(entry/<ab>/<uuid>)로 저장하고 서버가 판정한 mime·sha256·크기를 기록한다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    for (const [name, mime, slot] of [
      ["sample.png", "image/png", { column: "photo", row: "r1" }],
      ["sample.jpg", "image/jpeg", { column: "photo", row: "r1" }],
      ["sample.webp", "image/webp", { column: "single", row: "r2" }],
    ] as const) {
      const bytes = fixture(name);
      const attachment = await uploadOk(st1, e.id, name, slot);
      expect(attachment).toMatchObject({ columnKey: slot.column, rowId: slot.row, name, mime, size: bytes.length });
      const saved = await db.entryAttachment.findUniqueOrThrow({ where: { id: attachment.id } });
      expect(isEntryStorageKey(saved.storageKey), saved.storageKey).toBe(true);
      expect(saved).toMatchObject({ entryId: e.id, studentId: world.studentA1.id, mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      expect(readFileSync(pathForKey(saved.storageKey)).equals(bytes)).toBe(true);
    }
    expect(storedFiles().every((f) => f.startsWith(join(filesDir, "entry")))).toBe(true);
    expect(existsSync(join(filesDir, ".tmp")) ? readdirSync(join(filesDir, ".tmp")) : []).toEqual([]);
  });

  it("셀 값은 바꾸지 않는다(엔트리 version·data_json 그대로)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    await uploadOk(st1, e.id);
    const after = await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } });
    expect(after.version).toBe(e.version);
    expect(after.dataJson).toEqual(e.dataJson);
  });

  it("파일 응답: 서버 판정 mime, nosniff, inline, private, sandbox CSP, Range", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const bytes = fixture("sample.jpg");
    const a = await uploadOk(st1, e.id, "내 사진.jpeg", {}, bytes);
    expect(a.name).toBe("내 사진.jpeg");
    const res = await read(st1, e.id, a.id, cid(), { "x-student-id": "whatever" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="/);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    const part = await rawCall(attachmentGet, "GET", `/api/courses/${cid()}/entries/${e.id}/attachments/${a.id}`, { as: st1, params: { courseId: cid(), entryId: e.id, attachmentId: a.id }, headers: { range: "bytes=0-3" } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(0, 4))).toBe(true);
  });

  it("업로드 성공·오류 응답에는 API_CSP가 하나 붙는다(proxy를 거치지 않는 경로)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const ok = await upload(st1, e.id, fixture("sample.png"), "a.png");
    expect(ok.headers.get("content-security-policy")).toBe(API_CSP);
    const bad = await upload(st1, e.id, Buffer.from("hello"), "a.png");
    expect(bad.headers.get("content-security-policy")).toBe(API_CSP);
  });
});

describe("촬영 정보 지우기 (ADR 0031)", () => {
  const PHOTOS = [
    ["a.jpg", photoJpeg(6), { column: "photo", row: "r1" }],
    ["a.png", photoPng(3), { column: "photo", row: "r2" }],
    ["a.webp", photoWebp(8), { column: "single", row: "r1" }],
  ] as const;

  it("저장한 파일에는 위치·시각·기기 정보가 없고 방향만 남으며, 크기·sha256은 저장한 결과의 것이다(두 업로드 경로)", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const first = await uploadFirst(st1, t.id, PHOTOS[0][1], PHOTOS[0][0], PHOTOS[0][2]);
    expect(first.status).toBe(201);
    const entryId = (await json<{ entry: EntryView }>(first)).entry.id!;
    for (const [name, bytes, slot] of PHOTOS.slice(1)) await uploadOk(st1, entryId, name, slot, bytes);

    const rows = await attachmentRows(entryId);
    expect(rows).toHaveLength(3);
    expect(storedFiles()).toHaveLength(3);
    for (const row of rows) {
      const saved = readFileSync(pathForKey(row.storageKey));
      expect(leaked(saved), row.originalName).toEqual([]);
      expect(exifTags(saved), row.originalName).toEqual([[0x0112, { "a.jpg": 6, "a.png": 3, "a.webp": 8 }[row.originalName]]]);
      expect(row.size).toBe(saved.length);
      expect(row.sha256).toBe(createHash("sha256").update(saved).digest("hex"));
      expect(Buffer.from(await (await read(st1, entryId, row.id)).arrayBuffer()).equals(saved)).toBe(true);
    }
  });

  it("지우지 못하는 깨진 사진은 415로 이유를 알리고 아무것도 남기지 않는다", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const e = await seedEntry(t.id, world.studentA1.id);
    for (const [name, bytes] of [["a.jpg", photoJpeg(6).subarray(0, 300)], ["a.png", photoPng(6).subarray(0, 100)], ["a.webp", photoWebp(6).subarray(0, 60)]] as const) {
      const res = await upload(st1, e.id, bytes, name);
      expect(res.status, name).toBe(415);
      expect((await json<{ error: { message: string } }>(res)).error.message, name).toContain("촬영 정보를 지울 수 없어 저장하지 않았습니다");
    }
    expect(storedFiles()).toEqual([]);
    expect(await db.entryAttachment.count()).toBe(0);
  });

  /** 앞부분만 보내고 멈춘 업로드. finish()로 나머지를 보낸다. */
  function stalled(token: string, entryId: string, slot: { column: string; row: string }, bytes = photoJpeg(6)) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let pulls = 0;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => (started = resolve));
    const body = new ReadableStream<Uint8Array>(
      {
        start(c) {
          controller = c;
          c.enqueue(bytes.subarray(0, bytes.length - 10));
        },
        pull() {
          if (++pulls === 1) started(); // 첫 조각을 서버가 가져갔다
        },
      },
      { highWaterMark: 1 },
    );
    cookie.token = token;
    const query = new URLSearchParams({ ...slot, name: "a.jpg" });
    const path = `/api/courses/${cid()}/entries/${entryId}/attachments`;
    const req = new Request(`${SITE}${path}?${query}`, {
      method: "POST",
      headers: authHeaders({ session: token, contentType: "application/octet-stream", headers: { "x-student-id": studentOf.get(token)! } }),
      body,
      duplex: "half",
    } as RequestInit);
    const response = attachmentPost(req, { params: Promise.resolve({ courseId: cid(), entryId }) } as never);
    const finish = () => {
      controller.enqueue(bytes.subarray(bytes.length - 10));
      controller.close();
    };
    return { reading, response, finish, abort: () => controller.error(new Error("연결 끊김")) };
  }

  it("받는 동안 원본은 디스크에 없고, 한 학생이 동시에 받는 사진은 4장까지다(다른 학생은 상관없다)", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const e = await seedEntry(t.id, world.studentA1.id);
    const other = await seedEntry(t.id, world.studentA2.id);
    const open = [];
    for (const row of ["r1", "r1", "r2", "r2"]) {
      const one = stalled(st1, e.id, { column: "photo", row });
      await one.reading;
      open.push(one);
    }
    expect(storedFiles()).toEqual([]);

    const fifth = await upload(st1, e.id, photoJpeg(1), "a.jpg", { column: "single" });
    expect(fifth.status).toBe(429);
    expect(await errorCode(fifth.clone())).toBe("too_many_uploads");
    expect(fifth.headers.get("retry-after")).not.toBeNull();
    expect((await upload(st2, other.id, photoJpeg(1), "a.jpg")).status).toBe(201);

    for (const one of open) one.finish();
    expect((await Promise.all(open.map((one) => one.response))).map((r) => r.status)).toEqual([201, 201, 201, 201]);
    await uploadOk(st1, e.id, "a.jpg", { column: "single" }, photoJpeg(1)); // 끝난 뒤에는 다시 받는다
    for (const file of storedFiles()) expect(leaked(readFileSync(file))).toEqual([]);
  });

  it("한 학생이 100개를 동시에 두드려도 전체 자리를 차지하지 못한다(다른 학생은 upload_busy를 받지 않고, 거절은 분당 횟수에 세지 않는다)", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const e = await seedEntry(t.id, world.studentA1.id);
    const other = await seedEntry(t.id, world.studentA2.id);
    // 본문을 다 보내지 않은 요청 100개: 받아들여진 것은 자리를 잡은 채 남고 나머지는 바로 거절된다
    const settled: Response[] = [];
    const flood = Array.from({ length: 100 }, () => stalled(st1, e.id, { column: "single", row: "r1" }));
    for (const one of flood) void one.response.then((res) => settled.push(res.clone()));
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(96), { timeout: 10_000 });
    expect(await Promise.all(settled.map(errorCode))).toEqual(Array(96).fill("too_many_uploads"));
    expect((await upload(st2, other.id, photoJpeg(1), "a.jpg")).status).toBe(201);
    for (const one of flood) one.finish();
    expect((await Promise.all(flood.map((one) => one.response))).filter((r) => r.status === 201)).toHaveLength(4);
    await uploadOk(st1, e.id, "a.jpg", { column: "single" }, photoJpeg(1)); // 96번의 거절이 분당 20장에 들지 않았다
  });

  it("보내다 멈춘 요청은 시간 제한 뒤 408로 끝나고 자리가 돌아온다", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => real(ms === PHOTO_RECEIVE_TIMEOUT_MS ? 300 : ms));
    try {
      const t = await seedTemplate(cid(), FIXED);
      const e = await seedEntry(t.id, world.studentA1.id);
      const open = [];
      for (const row of ["r1", "r1", "r2", "r2"]) {
        const one = stalled(st1, e.id, { column: "photo", row });
        await one.reading;
        open.push(one);
      }
      const responses = await Promise.all(open.map((one) => one.response));
      expect(responses.map((r) => r.status)).toEqual([408, 408, 408, 408]);
      expect((await json<{ error: { message: string } }>(responses[0])).error.message).toContain("시간이 너무 오래 걸려");
      expect(storedFiles()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    const e = await db.sheetEntry.findFirstOrThrow({ where: { studentId: world.studentA1.id } });
    await uploadOk(st1, e.id, "a.jpg", { column: "single" }, photoJpeg(1));
  });

  it("모든 학생을 합쳐 동시에 받는 사진은 40장까지다(30명이 한 장씩은 걸리지 않고, 끊기거나 거절되면 자리가 빈다)", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const students: { token: string; entry: { id: string } }[] = [];
    for (let number = 40; number < 51; number++) {
      const student = await makeStudent({ course: world.courseA, number });
      const token = (await createSession({ studentId: student.id })).token;
      studentOf.set(token, student.id);
      students.push({ token, entry: await seedEntry(t.id, student.id) });
    }
    const hold = async (index: number, bytes?: Buffer) => {
      const { token, entry } = students[Math.floor(index / 4)];
      const one = stalled(token, entry.id, { column: "photo", row: index % 4 < 2 ? "r1" : "r2" }, bytes);
      await one.reading;
      return one;
    };
    const open = [];
    for (let i = 0; i < 40; i++) open.push(await hold(i, i < 20 ? undefined : photoJpeg(6).subarray(0, 300))); // 뒤 20장은 잘린 사진

    const last = students[10];
    const over = await upload(last.token, last.entry.id, photoJpeg(1), "a.jpg");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect(await errorCode(over)).toBe("upload_busy");
    // 전체 상한의 거절은 분당 횟수(20)에 세지 않는다: 많이 거절돼도 자리가 나면 올라간다
    for (let i = 0; i < 20; i++) expect((await upload(last.token, last.entry.id, photoJpeg(1), "a.jpg")).status).toBe(429);

    // 끊긴 연결(본문 오류)과 깨진 사진(415)도 자리를 돌려준다
    for (const one of open.slice(0, 20)) one.abort();
    for (const one of open.slice(20)) one.finish();
    expect((await Promise.all(open.map((one) => one.response))).map((r) => r.status)).toEqual([...Array(20).fill(500), ...Array(20).fill(415)]);
    const again = [];
    for (let i = 0; i < 40; i++) again.push(await hold(i));
    for (const one of again) one.finish();
    expect((await Promise.all(again.map((one) => one.response))).map((r) => r.status)).toEqual(Array(40).fill(201));
    expect((await upload(last.token, last.entry.id, photoJpeg(1), "a.jpg")).status).toBe(201);
  });
});

describe("권한 표", () => {
  it("업로드·삭제·읽기: 본인 외에는 모두 거부되고 DB·디스크가 바뀌지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const mineAtt = await uploadOk(st1, e.id);
    const before = await dbSnapshot();
    const files = storedFiles();
    const rows: [string, (as: string | undefined) => Promise<Response>, number | null][] = [
      ["업로드", (as) => upload(as, e.id, fixture("sample.png"), "x.png"), null],
      ["삭제", (as) => remove(as, e.id, mineAtt.id), null],
      ["읽기", (as) => read(as, e.id, mineAtt.id), null],
    ];
    for (const [name, run] of rows) {
      expect((await run(undefined)).status, `무세션 ${name}`).toBe(401);
      expect((await run(sA)).status, `교사 ${name}`).toBe(403);
      expect((await run(st2)).status, `같은 강좌 다른 학생 ${name}`).toBe(403);
      expect((await run(stB)).status, `다른 강좌 학생 ${name}`).toBe(403);
    }
    expect(await dbSnapshot()).toBe(before);
    expect(storedFiles()).toEqual(files);
    // 다른 강좌 경로에 내 엔트리·첨부 id를 넣어도 403
    expect((await read(stB, e.id, mineAtt.id, world.courseB.id)).status).toBe(403);
    expect((await read(st1, e.id, mineAtt.id)).status).toBe(200);
  });

  it("같은 강좌 다른 학생의 첨부 id로 내 엔트리 경로를 불러도 403이다(엔트리·첨부는 모두 내 것이어야 한다)", async () => {
    const t = await seedTemplate(cid());
    const e1 = await seedEntry(t.id, world.studentA1.id);
    const e2 = await seedEntry(t.id, world.studentA2.id);
    const theirs = await uploadOk(st2, e2.id);
    expect((await read(st1, e1.id, theirs.id)).status).toBe(403);
    expect((await read(st1, e2.id, theirs.id)).status).toBe(403);
    expect((await remove(st1, e1.id, theirs.id)).status).toBe(403);
    expect((await db.entryAttachment.count({ where: { id: theirs.id } }))).toBe(1);
  });

  it("교사: 담당 강좌 엔트리의 첨부는 읽고, 다른 교사·학생·무세션은 거부한다. 같은 403은 존재 여부를 알리지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    const res = await teacherRead(sA, e.id, a.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).equals(fixture("sample.png"))).toBe(true);
    const before = await dbSnapshot();
    await expectOtherTeacherForbidden(
      [{ name: "교사 첨부 읽기", handler: adminAttachmentGet, method: "GET", path: `/api/admin/courses/${cid()}/entries/${e.id}/attachments/${a.id}`, params: { courseId: cid(), entryId: e.id, attachmentId: a.id } }],
      { call: rawCall, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    expect((await teacherRead(st1, e.id, a.id)).status).toBe(403);
    expect((await teacherRead(undefined, e.id, a.id)).status).toBe(401);
    // 교사 B가 자기 강좌 경로에 A 강좌의 엔트리·첨부 id를 넣어도 403
    expect((await teacherRead(sB, e.id, a.id, world.courseB.id)).status).toBe(403);
    // 없는 id·형식 오류도 같은 403
    for (const id of [crypto.randomUUID(), "not-a-uuid", "../x"]) expect((await teacherRead(sA, e.id, id)).status, id).toBe(403);
    expect((await teacherRead(sA, crypto.randomUUID(), a.id)).status).toBe(403);
    expect(await dbSnapshot()).toBe(before);
  });

  it("교사는 쓸 수 없다: 학생 경로(업로드·삭제)는 교사 세션 403이고, 교사용 첨부 라우트에는 읽기 외 메서드가 없다", async () => {
    const mod = await import("@/app/api/admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route");
    expect(Object.keys(mod).sort()).toEqual(["GET"]);
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    expect((await upload(sA, e.id, fixture("sample.png"), "x.png")).status).toBe(403);
    expect((await remove(sA, e.id, a.id)).status).toBe(403);
  });

  it("미게시·보관·다른 강좌 템플릿의 엔트리, 없는 엔트리, 형식이 틀린 id는 같은 403이다(닫힌 시간에도 423이 아니다)", async () => {
    const hidden = await seedTemplate(cid(), FIXED, { published: false });
    const foreign = await seedTemplate(world.courseB.id);
    const eh = await seedEntry(hidden.id, world.studentA1.id);
    const ef = await seedEntry(foreign.id, world.studentB1.id);
    access.open = false;
    for (const id of [eh.id, ef.id, crypto.randomUUID(), "not-a-uuid"]) {
      const res = await upload(st1, id, fixture("sample.png"), "x.png");
      expect(res.status, id).toBe(403);
      expect(await errorCode(res), id).toBe("forbidden");
    }
    expect(access.calls).toEqual([]);
    expect(storedFiles()).toEqual([]);
  });
});

describe("형식·용량·이름", () => {
  const setup = async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    return e;
  };
  const rejected = async (e: { id: string }, name: string | null, bytes: Buffer, status: number, code?: string) => {
    const res = await upload(st1, e.id, bytes, name);
    expect(res.status, name ?? "(이름 없음)").toBe(status);
    if (code) expect(await errorCode(res.clone()), name ?? "").toBe(code);
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
    return res;
  };

  it("확장자 위조·매직바이트 불일치·허용 밖 형식은 415이고 파일·행을 남기지 않는다", async () => {
    const e = await setup();
    await rejected(e, "text-as.png", fixture("text-as.png"), 415, "unsupported_media_type"); // 글자 파일이 png 이름
    await rejected(e, "fake.jpg", fixture("sample.png"), 415, "unsupported_media_type"); // png 내용이 jpg 이름
    await rejected(e, "fake.png", fixture("sample.pdf"), 415);
    await rejected(e, "sample.pdf", fixture("sample.pdf"), 415); // 사진이 아닌 허용 형식
    await rejected(e, "sample.docx", fixture("sample.docx"), 415);
    await rejected(e, "anim.gif", Buffer.from("GIF89a....."), 415);
    await rejected(e, "noext", fixture("sample.png"), 415);
  });

  it("HEIC는 415이고 JPEG로 바꿔 올리라고 안내한다(확장자 heic·heif, 내용이 맞지 않는 jpg)", async () => {
    const e = await setup();
    const heicHead = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(32)]);
    for (const [name, bytes] of [["IMG_0001.HEIC", heicHead], ["a.heif", heicHead], ["IMG_0002.jpg", heicHead]] as const) {
      const res = await rejected(e, name, bytes, 415, "unsupported_media_type");
      expect((await json<{ error: { message: string } }>(res)).error.message, name).toContain("JPEG로 바꿔 올려 주세요");
    }
  });

  it("5MiB는 받고 5MiB를 넘으면 413이다(본문 크기로 판정, Content-Length 헤더가 있어도 같다). 빈 파일·이름 없음은 400", async () => {
    const e = await setup();
    await rejected(e, "big.jpg", pad(5 * MiB + 1), 413, "payload_too_large");
    const fits = await upload(st1, e.id, pad(5 * MiB), "fits.jpg");
    expect(fits.status).toBe(201);
    await db.entryAttachment.deleteMany();
    for (const f of storedFiles()) rmSync(f);
    const declared = await upload(st1, e.id, Buffer.from("x"), "tiny.jpg", {}, { headers: { "content-length": String(6 * MiB) } });
    expect(declared.status).toBe(413);
    await rejected(e, "empty.png", Buffer.alloc(0), 400);
    await rejected(e, null, fixture("sample.png"), 400);
  });

  it("원본 이름은 표시용으로만 쓰고 경로에 들어가지 못한다(../·절대경로·제어 문자)", async () => {
    const e = await setup();
    const a = await uploadOk(st1, e.id, "../../etc/passwd.png", {}, fixture("sample.png"));
    expect(a.name).not.toMatch(/[/\\]/);
    const saved = await db.entryAttachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(saved.storageKey).toMatch(/^entry\/[0-9a-f]{2}\/[0-9a-f-]{36}$/);
    expect(storedFiles()).toEqual([pathForKey(saved.storageKey)]);
    expect(dirname(dirname(storedFiles()[0]))).toBe(join(filesDir, "entry"));
    const long = await uploadOk(st1, e.id, `${"가".repeat(300)}.png`, { row: "r2" }, fixture("sample.png"));
    expect([...long.name].length).toBeLessThanOrEqual(200);
    expect(long.name.endsWith(".png")).toBe(true);
    const res = await read(st1, e.id, a.id);
    expect(res.headers.get("content-disposition")).not.toMatch(/\.\.\//);
  });

  it("경로 조작: attachmentId·열·행에 ../ 등을 넣으면 거부한다", async () => {
    const e = await setup();
    const a = await uploadOk(st1, e.id);
    for (const id of ["../x", "..%2F..%2Fetc", `${a.id}/../${a.id}`, "entry/ab/x", "a".repeat(200)]) {
      expect((await read(st1, e.id, id)).status, id).toBe(403);
      expect((await remove(st1, e.id, id)).status, id).toBe(403);
    }
    for (const slot of [{ column: "../photo" }, { column: "photo/../photo" }, { row: "../r1" }, { row: "r1/../r2" }, { row: "r9" }, { row: "" }]) {
      const res = await upload(st1, e.id, fixture("sample.png"), "x.png", slot);
      expect(res.status, JSON.stringify(slot)).toBe(400);
    }
    expect(await db.entryAttachment.count()).toBe(1);
  });

  it("사진 열이 아니거나 없는·숨긴 열, teacherOnly 열은 거부한다(400·403)", async () => {
    const hiddenSchema: TemplateSchema = { ...FIXED, columns: [...FIXED.columns, { key: "old", label: "옛 사진", type: "image", hidden: true }] };
    const t = await seedTemplate(cid(), hiddenSchema);
    const e = await seedEntry(t.id, world.studentA1.id);
    for (const column of ["memo", "zzz", "old"]) expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { column })).status, column).toBe(400);
    const teacherOnly = await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "score" });
    expect(teacherOnly.status).toBe(403);
    expect(await errorCode(teacherOnly)).toBe("teacher_only_column");
    expect((await rawCall(attachmentPost, "POST", `/api/courses/${cid()}/entries/${e.id}/attachments`, { as: st1, params: { courseId: cid(), entryId: e.id }, query: "?name=x.png", raw: fixture("sample.png") as BodyInit, type: "application/octet-stream", headers: { "x-student-id": world.studentA1.id } })).status).toBe(400);
    expect(await db.entryAttachment.count()).toBe(0);
  });

  it("가변 행 표의 행 id는 클라이언트가 만든 id를 받는다(형식 검사)", async () => {
    const t = await seedTemplate(cid(), GROW);
    const row = crypto.randomUUID();
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: row, cells: { memo: "x" } }] } });
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row })).status).toBe(201);
    for (const row of ["__proto__", "a b", "x".repeat(41)]) expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row })).status, row).toBe(400);
  });
});

describe("상태·시간대·헤더", () => {
  it("칸마다 maxCount(셀이 가리키는 수)까지만 올릴 수 있다. 초과는 409이고 파일을 남기지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const one = await uploadOk(st1, e.id, "sample.png");
    const two = await uploadOk(st1, e.id, "sample.jpg");
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [one.id, two.id])] }, '"1"')).status).toBe(200);
    const over = await upload(st1, e.id, fixture("sample.png"), "x.png");
    expect(over.status).toBe(409);
    expect(await errorCode(over)).toBe("attachment_limit");
    expect(storedFiles()).toHaveLength(2);
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r2" })).status).toBe(201); // 다른 행
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" })).status).toBe(201); // 다른 열(최대 1장)
  });

  it("제출·채점 뒤 업로드·삭제는 403 entry_locked이고 읽기는 된다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    for (const status of ["submitted", "graded"] as const) {
      await db.sheetEntry.update({ where: { id: e.id }, data: { status, submittedAt: new Date(), gradedAt: status === "graded" ? new Date() : null } });
      const up = await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r2" });
      expect(up.status, status).toBe(403);
      expect(await errorCode(up)).toBe("entry_locked");
      const del = await remove(st1, e.id, a.id);
      expect(del.status, status).toBe(403);
      expect(await errorCode(del)).toBe("entry_locked");
      expect((await read(st1, e.id, a.id)).status).toBe(200);
    }
    expect(await db.entryAttachment.count()).toBe(1);
  });

  it("읽기 전용 학년도: 업로드·삭제 409 read_only, 읽기·교사 읽기는 허용", async () => {
    const t = await seedTemplate(courseRO.id);
    const e = await seedEntry(t.id, studentRO.id);
    const a = await db.entryAttachment.create({
      data: { entryId: e.id, studentId: studentRO.id, columnKey: "photo", rowId: "r1", storageKey: newEntryStorageKey(), originalName: "a.png", mime: "image/png", size: 4, sha256: "a".repeat(64) },
    });
    mkdirSync(dirname(pathForKey(a.storageKey)), { recursive: true });
    writeFileSync(pathForKey(a.storageKey), fixture("sample.png"));
    const up = await upload(stRO, e.id, fixture("sample.png"), "x.png", {}, { courseId: courseRO.id });
    expect(up.status).toBe(409);
    expect(await errorCode(up)).toBe("read_only");
    const del = await remove(stRO, e.id, a.id, courseRO.id);
    expect(del.status).toBe(409);
    expect(await errorCode(del)).toBe("read_only");
    expect((await read(stRO, e.id, a.id, courseRO.id)).status).toBe(200);
    expect((await teacherRead(sA, e.id, a.id, courseRO.id)).status).toBe(200);
    expect(await db.entryAttachment.count()).toBe(1);
    expect(storedFiles()).toEqual([pathForKey(a.storageKey)]);
  });

  it("isOpen: 템플릿 mode를 tab으로 부르고 닫혀 있으면 423(업로드·삭제). 읽기는 수행평가만 423, 포트폴리오는 시간과 무관하다 (ADR 0024 2절)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    access.calls = [];
    access.open = false;
    const up = await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r2" });
    expect(up.status).toBe(423);
    expect(await errorCode(up)).toBe("closed");
    expect((await remove(st1, e.id, a.id)).status).toBe(423);
    expect(access.calls.map(([courseId, tab]) => [courseId, tab])).toEqual([[cid(), "assessment"], [cid(), "assessment"]]);
    access.calls = [];
    const closedRead = await read(st1, e.id, a.id); // 수행평가 엔트리의 첨부 읽기는 닫힌 시간에 423(ADR 0022 2절의 "시간과 무관"을 ADR 0024가 대체)
    expect(closedRead.status).toBe(423);
    expect(await errorCode(closedRead)).toBe("closed");
    expect(access.calls.map(([courseId, tab]) => [courseId, tab])).toEqual([[cid(), "assessment"]]);
    expect(await db.entryAttachment.count()).toBe(1);
    const p = await seedTemplate(cid(), { ...FIXED, mode: "portfolio" });
    const pe = await seedEntry(p.id, world.studentA1.id);
    const pa = await seedAttachmentRow(pe.id, world.studentA1.id);
    expect((await read(st1, pe.id, pa.id)).status).toBe(200); // 포트폴리오 읽기는 시간 밖에도 허용
    access.open = true;
    expect((await read(st1, e.id, a.id)).status).toBe(200);
  });

  it("X-Student-Id: 없으면 400, 다른 학생이면 409 session_changed이고 아무것도 쓰지 않는다. 읽기는 헤더를 요구하지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    const before = await dbSnapshot();
    const files = storedFiles();
    const plain = (handler: typeof attachmentPost, method: string, path: string, params: Record<string, string>, extra: object) =>
      rawCall(handler as never, method, path, { as: st1, params, ...extra });
    const upPath = `/api/courses/${cid()}/entries/${e.id}/attachments`;
    const query = "?column=photo&row=r2&name=x.png";
    const noHeader = await plain(attachmentPost, "POST", upPath, { courseId: cid(), entryId: e.id }, { query, raw: fixture("sample.png"), type: "application/octet-stream" });
    expect(noHeader.status).toBe(400);
    expect(await errorCode(noHeader)).toBe("student_id_required");
    const wrong = await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r2" }, { headers: { "x-student-id": world.studentA2.id } });
    expect(wrong.status).toBe(409);
    expect(await errorCode(wrong)).toBe("session_changed");
    expect((await plain(attachmentDelete as never, "DELETE", `${upPath}/${a.id}`, { courseId: cid(), entryId: e.id, attachmentId: a.id }, {})).status).toBe(400);
    expect((await rawCall(attachmentDelete, "DELETE", `${upPath}/${a.id}`, { as: st1, params: { courseId: cid(), entryId: e.id, attachmentId: a.id }, headers: { "x-student-id": world.studentA2.id } })).status).toBe(409);
    expect(await dbSnapshot()).toBe(before);
    expect(storedFiles()).toEqual(files);
    expect((await read(st1, e.id, a.id)).status).toBe(200);
  });

  it("본문을 받는 동안 제출이 끼어들면 잠금 뒤 다시 검사해 403이고 확정한 파일도 남지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    let uploading!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${e.id}::uuid FOR UPDATE`;
      uploading = upload(st1, e.id, fixture("sample.png"), "x.png");
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_entries e JOIN sheet_templates t%FOR UPDATE OF e%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("업로드가 엔트리 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(storedFiles()).toHaveLength(1); // 본문은 이미 받아 확정했다
      await tx.sheetEntry.update({ where: { id: e.id }, data: { status: "submitted", submittedAt: new Date() } });
    });
    const res = await uploading;
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("entry_locked");
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
  });
});

describe("셀 값 검증 (PATCH·첫 저장)", () => {
  it("이 엔트리·열·행의 내 첨부 id만 셀에 넣을 수 있다. 아니면 400 invalid_attachment", async () => {
    const t = await seedTemplate(cid());
    const e1 = await seedEntry(t.id, world.studentA1.id);
    const e2 = await seedEntry(t.id, world.studentA2.id);
    const mine = await uploadOk(st1, e1.id, "sample.png", { column: "photo", row: "r1" });
    const theirs = await uploadOk(st2, e2.id, "sample.png", { column: "photo", row: "r1" });
    const other = await uploadOk(st1, e1.id, "sample.png", { column: "photo", row: "r2" });
    const otherCol = await uploadOk(st1, e1.id, "sample.png", { column: "single", row: "r1" });
    const before = await dbSnapshot();
    const cases: [string, string[]][] = [
      ["다른 학생의 엔트리 첨부", [theirs.id]],
      ["같은 엔트리의 다른 행 첨부", [other.id]],
      ["같은 엔트리의 다른 열 첨부", [otherCol.id]],
      ["없는 uuid", [crypto.randomUUID()]],
      ["하나만 틀림", [mine.id, theirs.id]],
    ];
    for (const [name, ids] of cases) {
      const res = await patch(st1, e1.id, { cells: [cell("r1", "photo", ids)] }, '"1"');
      expect(res.status, name).toBe(400);
      expect(await errorCode(res), name).toBe("invalid_attachment");
    }
    expect(await dbSnapshot()).toBe(before);
    const ok = await patch(st1, e1.id, { cells: [cell("r1", "photo", [mine.id.toUpperCase()])] }, '"1"'); // 대문자 id도 정규화된다
    expect(ok.status).toBe(200);
    expect((await entryOf(ok)).data.rows.find((r) => r.id === "r1")!.cells.photo).toEqual([mine.id]);
  });

  it("첫 저장에는 올린 사진이 있을 수 없으므로 비어 있지 않은 image 값은 400이다", async () => {
    const t = await seedTemplate(cid());
    const res = await first(st1, t.id, { cells: [cell("r1", "photo", [crypto.randomUUID()])] });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_attachment");
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("제출 뒤에는 첨부 id가 맞는지보다 잠겨 있음(403)이 먼저 알려진다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { status: "submitted" });
    const res = await patch(st1, e.id, { cells: [cell("r1", "photo", [crypto.randomUUID()])] }, '"1"');
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("entry_locked");
  });

  it("필수 사진 열은 실제 첨부로만 통과한다: 아무 uuid로는 셀에 넣지도 못하고, 올리기만 하고 셀에 안 붙이면 제출은 required_missing", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "a" } }, { id: "r2", cells: { memo: "b" } }] } });
    const fake = await patch(st1, e.id, { cells: [cell("r1", "photo", [crypto.randomUUID()]), cell("r2", "photo", [crypto.randomUUID()])] }, '"1"');
    expect(fake.status).toBe(400);
    const unattached = await uploadOk(st1, e.id, "sample.png", { row: "r1" });
    await uploadOk(st1, e.id, "sample.png", { row: "r2" });
    const missing = await submit(st1, e.id);
    expect(missing.status).toBe(400);
    expect(await errorCode(missing.clone())).toBe("required_missing");
    expect((await json<{ missing: { rowId: string; key: string }[] }>(missing)).missing.map((m) => `${m.rowId}.${m.key}`)).toEqual(["r1.photo", "r2.photo"]);
    const ids = [unattached.id, (await attachmentRows(e.id)).find((a) => a.rowId === "r2")!.id];
    const saved = await patch(st1, e.id, { cells: [cell("r1", "photo", [ids[0]]), cell("r2", "photo", [ids[1]])] }, '"1"');
    expect(saved.status).toBe(200);
    expect((await submit(st1, e.id)).status).toBe(200);
  });
});

describe("삭제: 셀에서 빼거나 행을 지울 때, DELETE", () => {
  it("셀에서 id를 빼는 PATCH는 그 첨부 행을 같은 트랜잭션에서 지우고 파일도 지운다. 남은 id의 첨부는 그대로", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id, "sample.png");
    const b = await uploadOk(st1, e.id, "sample.jpg");
    const keyOf = async (id: string) => (await db.entryAttachment.findUniqueOrThrow({ where: { id } })).storageKey;
    const [keyA, keyB] = [await keyOf(a.id), await keyOf(b.id)];
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id, b.id])] }, '"1"')).status).toBe(200);
    const removed = await patch(st1, e.id, { cells: [cell("r1", "photo", [b.id])] }, '"2"');
    expect(removed.status).toBe(200);
    expect(await db.entryAttachment.findUnique({ where: { id: a.id } })).toBeNull();
    expect(existsSync(pathForKey(keyA))).toBe(false);
    expect(existsSync(pathForKey(keyB))).toBe(true);
    const cleared = await patch(st1, e.id, { cells: [cell("r1", "photo", null)] }, '"3"');
    expect(cleared.status).toBe(200);
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
    expect(await dataOf(e.id)).toEqual({ rows: [{ id: "r1", cells: { memo: "안녕" } }] });
  });

  it("같은 값을 다시 보내거나 충돌(409)·검사 실패로 쓰지 않은 요청은 첨부를 지우지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id])] }, '"1"')).status).toBe(200);
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id])] }, '"2"')).status).toBe(200); // 같은 값
    const stale = await patch(st1, e.id, { cells: [cell("r1", "photo", null)] }, '"1"'); // 옛 버전
    expect(stale.status).toBe(409);
    const bad = await patch(st1, e.id, { cells: [cell("r1", "photo", null), cell("r1", "memo", 5)] }, '"2"');
    expect(bad.status).toBe(400);
    expect(await db.entryAttachment.count()).toBe(1);
    expect(storedFiles()).toHaveLength(1);
  });

  it("고정 행의 값이 모두 지워져 행이 data_json에서 빠져도 첨부를 지운다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r2", cells: { memo: "x" } }] } });
    const a = await uploadOk(st1, e.id, "sample.png", { row: "r1" });
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id])] }, '"1"')).status).toBe(200);
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", null)] }, '"2"')).status).toBe(200);
    expect((await dataOf(e.id) as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual(["r2"]);
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
  });

  it("가변 행을 지우면 그 행의 첨부를 모두 지운다(셀에 안 붙은 것 포함). 다른 행의 첨부는 그대로", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "1" } }, { id: "g2", cells: { memo: "2" } }] } });
    const attached = await uploadOk(st1, e.id, "sample.png", { row: "g1" });
    await uploadOk(st1, e.id, "sample.jpg", { row: "g1" }); // 셀에 안 붙임
    const keep = await uploadOk(st1, e.id, "sample.webp", { row: "g2" });
    expect((await patch(st1, e.id, { cells: [cell("g1", "photo", [attached.id])] }, '"1"')).status).toBe(200);
    const res = await patch(st1, e.id, { cells: [], rows: { remove: ["g1"] } }, '"2"');
    expect(res.status).toBe(200);
    expect((await attachmentRows(e.id)).map((a) => a.id)).toEqual([keep.id]);
    expect(storedFiles()).toEqual([pathForKey((await attachmentRows(e.id))[0].storageKey)]);
  });

  it("DELETE: 셀이 가리키는 첨부는 셀에서도 빼고 version을 올린다(응답은 현재 엔트리와 ETag)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id, "sample.png");
    const b = await uploadOk(st1, e.id, "sample.jpg");
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id, b.id])] }, '"1"')).status).toBe(200);
    const res = await remove(st1, e.id, a.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"3"');
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    const entry = await entryOf(res);
    expect(entry.version).toBe(3);
    expect(entry.data.rows.find((r) => r.id === "r1")!.cells.photo).toEqual([b.id]);
    expect(await db.entryAttachment.findUnique({ where: { id: a.id } })).toBeNull();
    expect(storedFiles()).toHaveLength(1);
    const last = await remove(st1, e.id, b.id);
    expect((await entryOf(last)).data.rows.find((r) => r.id === "r1")!.cells).toEqual({ memo: "안녕" });
    expect(storedFiles()).toEqual([]);
  });

  it("DELETE: 셀에 안 붙은 첨부는 행·파일만 지우고 version은 그대로다. 이미 지운 첨부는 403", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id);
    const res = await remove(st1, e.id, a.id);
    expect(res.status).toBe(200);
    expect((await entryOf(res)).version).toBe(1);
    expect(storedFiles()).toEqual([]);
    expect((await remove(st1, e.id, a.id)).status).toBe(403);
    expect((await read(st1, e.id, a.id)).status).toBe(403);
  });
});

describe("엔트리가 없을 때의 업로드 (POST templates/:templateId/entry/attachments)", () => {
  it("형식 검사를 통과한 뒤에만 같은 트랜잭션에서 빈 엔트리(draft, version 1)를 만들고 첨부를 붙인다. 응답에 엔트리가 실린다", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const res = await uploadFirst(st1, t.id, fixture("sample.png"), "p.png", { row: "r2" });
    expect(res.status).toBe(201);
    expect(res.headers.get("content-security-policy")).toBe(API_CSP);
    const { attachment, entry } = await json<{ attachment: AttachmentView; entry: EntryView }>(res);
    expect(entry).toMatchObject({ version: 1, status: "draft", data: { rows: [] } });
    expect(res.headers.get("etag")).toBe('"1"');
    const stored = await db.sheetEntry.findUniqueOrThrow({ where: { id: entry.id! } });
    expect(stored).toMatchObject({ studentId: world.studentA1.id, templateId: t.id, status: "draft", version: 1 });
    expect(stored.dataJson).toEqual({ rows: [] });
    expect(await db.entryAttachment.findUniqueOrThrow({ where: { id: attachment.id } })).toMatchObject({ entryId: entry.id, rowId: "r2", columnKey: "photo" });
    // 이어서 셀에 붙이면 저장된다
    expect((await patch(st1, entry.id!, { cells: [cell("r2", "photo", [attachment.id])] }, '"1"')).status).toBe(200);
    // 이제 엔트리가 있으므로 이 경로로 또 올려도 그 엔트리에 붙는다(동시 첫 저장 뒤의 재시도)
    const again = await uploadFirst(st1, t.id, fixture("sample.jpg"), "q.jpg", { row: "r1" });
    expect(again.status).toBe(201);
    expect(await db.sheetEntry.count()).toBe(1);
    expect((await json<{ entry: EntryView }>(again)).entry.id).toBe(entry.id);
  });

  it("업로드가 실패하면(415·413·400·한도) 빈 엔트리가 남지 않는다", async () => {
    const t = await seedTemplate(cid(), FIXED);
    for (const [bytes, name, status] of [
      [fixture("text-as.png"), "fake.png", 415],
      [fixture("sample.pdf"), "a.pdf", 415],
      [Buffer.from("x"), "heic.heic", 415],
      [pad(5 * MiB + 3), "big.jpg", 413],
      [Buffer.alloc(0), "empty.png", 400],
    ] as const) {
      expect((await uploadFirst(st1, t.id, bytes, name)).status, name).toBe(status);
    }
    expect((await uploadFirst(st1, t.id, fixture("sample.png"), "x.png", { column: "memo" })).status).toBe(400); // 사진 열이 아님
    expect(await db.sheetEntry.count()).toBe(0);
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
  });

  it("가변 행 표는 엔트리가 없으면 행도 없으므로 400 row_not_saved(엔트리를 만들지 않는다)", async () => {
    const t = await seedTemplate(cid(), GROW);
    const res = await uploadFirst(st1, t.id, fixture("sample.png"), "x.png", { row: "g1" });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("row_not_saved");
    expect(await db.sheetEntry.count()).toBe(0);
  });

  it("미게시·다른 강좌 템플릿·관찰기록 표는 같은 403, 닫힌 시간 423, 읽기 전용 409, X-Student-Id 검사, 교사·다른 학생 거부", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const hidden = await seedTemplate(cid(), FIXED, { published: false });
    const foreign = await seedTemplate(world.courseB.id);
    const before = await dbSnapshot();
    for (const id of [hidden.id, foreign.id, crypto.randomUUID(), "not-a-uuid"]) expect((await uploadFirst(st1, id, fixture("sample.png"), "x.png")).status, id).toBe(403);
    expect((await uploadFirst(sA, t.id, fixture("sample.png"), "x.png")).status).toBe(403);
    expect((await uploadFirst(undefined, t.id, fixture("sample.png"), "x.png")).status).toBe(401);
    expect((await uploadFirst(stB, t.id, fixture("sample.png"), "x.png")).status).toBe(403);
    const wrong = await uploadFirst(st1, t.id, fixture("sample.png"), "x.png", {}, { "x-student-id": world.studentA2.id });
    expect(wrong.status).toBe(409);
    expect(await errorCode(wrong)).toBe("session_changed");
    expect(await dbSnapshot()).toBe(before);
    access.open = false;
    expect((await uploadFirst(st1, t.id, fixture("sample.png"), "x.png")).status).toBe(423);
    expect(access.calls.at(-1)?.slice(0, 2)).toEqual([cid(), "assessment"]);
    access.open = true;
    const ro = await seedTemplate(courseRO.id);
    const readOnly = await uploadFirst(stRO, ro.id, fixture("sample.png"), "x.png", {}, {}, courseRO.id);
    expect(readOnly.status).toBe(409);
    expect(await errorCode(readOnly)).toBe("read_only");
    expect(await db.sheetEntry.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
  });

  it("템플릿 행을 FOR UPDATE로 잡은 수정이 끝나기를 기다렸다가 새 상태로 검사한다(게시 취소 뒤라 403, 엔트리·파일 없음)", async () => {
    const t = await seedTemplate(cid(), FIXED);
    let uploading!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_templates WHERE id = ${t.id}::uuid FOR UPDATE`;
      uploading = uploadFirst(st1, t.id, fixture("sample.png"), "x.png");
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_templates%FOR KEY SHARE%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("업로드가 템플릿 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.sheetTemplate.update({ where: { id: t.id }, data: { published: false } });
    });
    expect((await uploading).status).toBe(403);
    expect(await db.sheetEntry.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
  });

  it("같은 학생의 동시 첫 업로드 둘은 엔트리 하나에 붙는다", async () => {
    const t = await seedTemplate(cid(), FIXED);
    const results = await Promise.all([uploadFirst(st1, t.id, fixture("sample.png"), "a.png", { row: "r1" }), uploadFirst(st1, t.id, fixture("sample.jpg"), "b.jpg", { row: "r2" })]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(await db.sheetEntry.count()).toBe(1);
    expect(await db.entryAttachment.count()).toBe(2);
  });
});

describe("가변 행·칸 한도·셀에 안 붙은 업로드", () => {
  it("가변 행은 그 행이 엔트리에 있어야 올릴 수 있다: 없는 행 400개는 모두 400 row_not_saved이고 아무것도 남기지 않는다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "a" } }] } });
    for (let i = 0; i < 400; i++) {
      const res = await upload(st1, e.id, Buffer.alloc(0), "x.png", { row: `ghost${i}` });
      if (res.status !== 400 || i === 0) expect(await errorCode(res)).toBe("row_not_saved");
    }
    expect(await db.entryAttachment.count()).toBe(0);
    expect(storedFiles()).toEqual([]);
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "g1" })).status).toBe(201); // 있는 행은 된다
  });

  it("본문을 받는 동안 그 행이 지워졌으면 잠금 뒤 재검사로 400 row_not_saved이고 파일도 남지 않는다", async () => {
    const t = await seedTemplate(cid(), GROW);
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "a" } }] } });
    let uploading!: Promise<Response>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${e.id}::uuid FOR UPDATE`;
      uploading = upload(st1, e.id, fixture("sample.png"), "x.png", { row: "g1" });
      for (let i = 0; ; i++) {
        const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%FROM sheet_entries e JOIN sheet_templates t%FOR UPDATE OF e%'`;
        if (waiting[0].n > 0n) break;
        if (i > 200) throw new Error("업로드가 엔트리 잠금을 기다리지 않는다");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await tx.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [] } } });
    });
    const res = await uploading;
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("row_not_saved");
    expect(storedFiles()).toEqual([]);
  });

  it("칸 한도는 셀이 가리키는 수로 센다: 응답이 유실돼 셀에 못 붙은 업로드가 있어도 다시 올릴 수 있다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    await uploadOk(st1, e.id, "sample.png", { column: "single" }); // 응답이 유실됐다고 보자: 셀에 못 붙은 채 서버에 있다
    const retry = await uploadOk(st1, e.id, "sample.jpg", { column: "single" }); // 최대 1장인 칸이 막히지 않는다
    expect((await patch(st1, e.id, { cells: [cell("r1", "single", [retry.id])] }, '"1"')).status).toBe(200);
    const full = await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" });
    expect(full.status).toBe(409); // 이제 셀이 한 장을 가리킨다
    expect(await errorCode(full)).toBe("attachment_limit");
    expect(await db.entryAttachment.count({ where: { entryId: e.id } })).toBe(2); // 유실된 업로드는 worker가 24시간 뒤 정리한다
  });

  it("업로드는 성공했는데 셀 저장(PATCH)이 실패해도(옛 버전 409) 첨부는 남고, 다시 보내면 붙는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const a = await uploadOk(st1, e.id, "sample.png");
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id])] }, '"7"')).status).toBe(409);
    expect(await db.entryAttachment.count()).toBe(1);
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a.id])] }, '"1"')).status).toBe(200);
    expect(storedFiles()).toHaveLength(1);
  });

  it("셀에 안 붙은 첨부는 엔트리당 20개까지다. 닿으면 10분 지난 것을 지워 자리를 비우고, 모두 새것이면 409 attachment_pending_limit", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const seeded = [];
    for (let i = 0; i < 20; i++) seeded.push(await seedAttachmentRow(e.id, world.studentA1.id, { column: "photo", row: i % 2 ? "r2" : "r1", createdAt: new Date() }));
    const blocked = await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" });
    expect(blocked.status).toBe(409);
    expect(await errorCode(blocked)).toBe("attachment_pending_limit");
    expect(await db.entryAttachment.count()).toBe(20);
    // 3개를 11분 전 것으로 만들면 그것들이 지워지고 올라간다
    const old = seeded.slice(0, 3);
    await db.entryAttachment.updateMany({ where: { id: { in: old.map((a) => a.id) } }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" })).status).toBe(201);
    expect(await db.entryAttachment.count()).toBe(18);
    for (const a of old) expect(existsSync(pathForKey(a.storageKey)), a.storageKey).toBe(false);
    expect(existsSync(pathForKey(seeded[10].storageKey))).toBe(true);
  });
});

describe("학생당 업로드 상한 (사용자 결정 R)", () => {
  it("분당 20장: 21번째 요청은 429 too_many_uploads(Retry-After)이고 본문을 받지 않는다. 형식 오류도 센다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    for (let i = 0; i < 20; i++) expect((await upload(st1, e.id, Buffer.alloc(0), "x.png")).status).toBe(400);
    const res = await upload(st1, e.id, fixture("sample.png"), "x.png");
    expect(res.status).toBe(429);
    expect(await errorCode(res.clone())).toBe("too_many_uploads");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await json<{ error: { message: string } }>(res)).error.message).toBe("잠시 뒤에 다시 올려 주세요.");
    expect(await db.entryAttachment.count()).toBe(0);
    // 다른 학생은 영향이 없다
    const other = await seedEntry(t.id, world.studentA2.id);
    expect((await upload(st2, other.id, fixture("sample.png"), "x.png")).status).toBe(201);
  });

  it("학생 총량 100MB: 선언한 크기가 넘으면 본문을 받기 전에, 받은 뒤 합이 넘으면 트랜잭션에서 409 storage_quota(보존된 것도 센다)", async () => {
    const t = await seedTemplate(cid());
    const other = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const holder = await seedEntry(other.id, world.studentA1.id);
    for (let i = 0; i < 19; i++) await seedAttachmentRow(holder.id, world.studentA1.id, { size: 5 * MiB, file: false });
    await seedAttachmentRow(holder.id, world.studentA1.id, { size: 5 * MiB - 30, file: false }); // 합계: 100MiB - 30바이트(sample.png는 70바이트)
    const png = fixture("sample.png");
    expect(png.length).toBeGreaterThan(30);
    const message = "사진을 더 올릴 공간이 없습니다. 선생님께 알려 주세요.";
    const declared = await upload(st1, e.id, png, "x.png", {}, { headers: { "content-length": "200" } });
    expect(declared.status).toBe(409);
    expect(await errorCode(declared.clone())).toBe("storage_quota");
    expect((await json<{ error: { message: string } }>(declared)).error.message).toBe(message);
    const received = await upload(st1, e.id, png, "x.png"); // 선언 없음: 받은 뒤 트랜잭션에서
    expect(received.status).toBe(409);
    expect(await errorCode(received)).toBe("storage_quota");
    expect(await db.entryAttachment.count({ where: { entryId: e.id } })).toBe(0);
    expect(storedFiles()).toEqual([]);
    const first = await uploadFirst(st1, t.id, png, "x.png"); // 엔트리 있는 템플릿이어도 같다
    expect(first.status).toBe(409);
    // 다른 학생의 총량은 세지 않는다
    const mate = await seedEntry(t.id, world.studentA2.id);
    expect((await upload(st2, mate.id, png, "x.png")).status).toBe(201);
  });
});

describe("총량 동시성", () => {
  it("서로 다른 두 엔트리에 동시에 올려 합이 100MB를 넘으면 한 건만 통과한다(학생 단위 잠금)", async () => {
    const t1 = await seedTemplate(cid());
    const t2 = await seedTemplate(cid());
    const holderTemplate = await seedTemplate(cid());
    const e1 = await seedEntry(t1.id, world.studentA1.id);
    const e2 = await seedEntry(t2.id, world.studentA1.id);
    const holder = await seedEntry(holderTemplate.id, world.studentA1.id);
    for (let i = 0; i < 19; i++) await seedAttachmentRow(holder.id, world.studentA1.id, { size: 5 * MiB, file: false });
    await seedAttachmentRow(holder.id, world.studentA1.id, { size: 5 * MiB - 100, file: false }); // 남은 100바이트: sample.png(70바이트) 한 장만 들어간다
    const png = fixture("sample.png");
    const results = await Promise.all([upload(st1, e1.id, png, "a.png"), upload(st1, e2.id, png, "b.png")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.entryAttachment.count({ where: { entryId: { in: [e1.id, e2.id] } } })).toBe(1);
    expect(storedFiles()).toHaveLength(1);
  });
});

describe("무효한 첨부 id (invalid_attachment)와 제출본 사진 보존 (사용자 결정 Q)", () => {
  it("worker가 정리한 오래된 첨부의 id를 보관분이 보내면 400 invalid_attachment이고 본문의 invalid에 그 id만 실린다(글자 변경은 쓰이지 않는다)", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    const stale = await seedAttachmentRow(e.id, world.studentA1.id, { createdAt: new Date(Date.now() - 25 * 3_600_000) });
    const fresh = await uploadOk(st1, e.id, "sample.jpg");
    expect((await deleteOrphanAttachments()).length).toBe(1); // worker 정리: stale만 지워진다
    await db.entryAttachment.findUniqueOrThrow({ where: { id: fresh.id } });
    const res = await patch(st1, e.id, { cells: [cell("r1", "memo", "글자"), cell("r1", "photo", [stale.id, fresh.id])] }, '"1"');
    expect(res.status).toBe(400);
    const body = await json<{ error: { code: string }; invalid: string[] }>(res);
    expect(body.error.code).toBe("invalid_attachment");
    expect(body.invalid).toEqual([stale.id]);
    expect((await db.sheetEntry.findUniqueOrThrow({ where: { id: e.id } })).version).toBe(1);
    // 문제 id만 빼고 다시 보내면 글자와 남은 사진이 저장된다
    expect((await patch(st1, e.id, { cells: [cell("r1", "memo", "글자"), cell("r1", "photo", [fresh.id])] }, '"1"')).status).toBe(200);
  });

  it("문제 id는 모두 모아 알려 준다(다른 학생 것·없는 id 포함, 중복 없이)", async () => {
    const t = await seedTemplate(cid());
    const e1 = await seedEntry(t.id, world.studentA1.id);
    const e2 = await seedEntry(t.id, world.studentA2.id);
    const theirs = await uploadOk(st2, e2.id);
    const ghost = crypto.randomUUID();
    const res = await patch(st1, e1.id, { cells: [cell("r1", "photo", [theirs.id, ghost]), cell("r2", "photo", [ghost])] }, '"1"');
    expect((await json<{ invalid: string[] }>(res)).invalid.sort()).toEqual([theirs.id, ghost].sort());
  });

  async function submittedWithPhotos() {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "r1", cells: { memo: "a" } }, { id: "r2", cells: { memo: "b" } }] } });
    const a1 = await uploadOk(st1, e.id, "sample.png", { row: "r1" });
    const a2 = await uploadOk(st1, e.id, "sample.jpg", { row: "r2" });
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", [a1.id]), cell("r2", "photo", [a2.id])] }, '"1"')).status).toBe(200);
    expect((await submit(st1, e.id)).status).toBe(200);
    expect((await call(reopenPost, "POST", `/api/admin/courses/${cid()}/entries/${e.id}/reopen`, { as: sA, params: { courseId: cid(), entryId: e.id }, empty: true })).status).toBe(200);
    return { e, a1, a2 };
  }

  it("제출본이 가리키는 사진은 재작성 뒤 셀에서 빼도·행을 지워도·DELETE로도 행·파일이 남고, 교사가 계속 읽는다", async () => {
    const { e, a1, a2 } = await submittedWithPhotos();
    const keyOf = async (id: string) => (await db.entryAttachment.findUniqueOrThrow({ where: { id } })).storageKey;
    const [k1, k2] = [await keyOf(a1.id), await keyOf(a2.id)];
    const removed = await patch(st1, e.id, { cells: [cell("r1", "photo", null)] }, '"4"');
    expect(removed.status).toBe(200);
    expect((await entryOf(removed)).data.rows.find((r) => r.id === "r1")!.cells).toEqual({ memo: "a" });
    expect(await db.entryAttachment.count({ where: { entryId: e.id } })).toBe(2);
    const del = await remove(st1, e.id, a2.id); // DELETE도 셀에서만 빼고 보존한다
    expect(del.status).toBe(200);
    expect((await entryOf(del)).data.rows.find((r) => r.id === "r2")!.cells).toEqual({ memo: "b" });
    expect(await db.entryAttachment.count({ where: { entryId: e.id } })).toBe(2);
    for (const key of [k1, k2]) expect(existsSync(pathForKey(key)), key).toBe(true);
    expect((await teacherRead(sA, e.id, a1.id)).status).toBe(200);
    expect((await read(st1, e.id, a2.id)).status).toBe(200);
  });

  it("보존된 사진은 worker 고아 정리에서도 제외되고, 셀 밖이므로 칸 한도·셀에 안 붙은 상한에서 빠지지만 총량에는 센다", async () => {
    const { e, a1 } = await submittedWithPhotos();
    expect((await patch(st1, e.id, { cells: [cell("r1", "photo", null)] }, '"4"')).status).toBe(200);
    await db.entryAttachment.updateMany({ where: { entryId: e.id }, data: { createdAt: new Date(Date.now() - 48 * 3_600_000) } });
    expect(await deleteOrphanAttachments()).toEqual([]);
    expect(await db.entryAttachment.count({ where: { entryId: e.id } })).toBe(2);
    // 칸 한도(최대 2장): 셀이 비어 있으니 보존분이 있어도 2장까지 올릴 수 있다
    await uploadOk(st1, e.id, "sample.webp", { row: "r1" });
    await uploadOk(st1, e.id, "sample.png", { row: "r1" });
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r1" })).status).toBe(201); // 셀에 안 붙은 것은 한도에 세지 않는다
    // 총량: 보존분도 합에 든다
    const used = await db.entryAttachment.aggregate({ where: { studentId: world.studentA1.id }, _sum: { size: true } });
    expect(used._sum.size).toBeGreaterThan(a1.size);
  });

  it("가변 행을 지워도 제출본이 가리키는 사진은 남는다", async () => {
    const t = await seedTemplate(cid(), { ...GROW, columns: GROW.columns.map((c) => (c.key === "photo" ? { ...c, required: true } : c)), mode: "assessment" });
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: "g1", cells: { memo: "x" } }] } });
    const a = await uploadOk(st1, e.id, "sample.png", { row: "g1" });
    expect((await patch(st1, e.id, { cells: [cell("g1", "photo", [a.id])] }, '"1"')).status).toBe(200);
    expect((await submit(st1, e.id)).status).toBe(200);
    await call(reopenPost, "POST", `/api/admin/courses/${cid()}/entries/${e.id}/reopen`, { as: sA, params: { courseId: cid(), entryId: e.id }, empty: true });
    expect((await patch(st1, e.id, { cells: [], rows: { remove: ["g1"] } }, '"4"')).status).toBe(200);
    expect(await db.entryAttachment.count({ where: { id: a.id } })).toBe(1);
    expect(existsSync(pathForKey((await db.entryAttachment.findUniqueOrThrow({ where: { id: a.id } })).storageKey))).toBe(true);
  });
});

describe("worker: 고아 첨부 정리 (ADR 0022 2절 이슈 109)", () => {
  const HOUR = 3_600_000;
  const ago = (ms: number) => new Date(Date.now() - ms);

  /** 첨부 행(+디스크 파일)을 만든다. createdAt으로 나이를 정한다. */
  async function seedAttachment(entryId: string, studentId: string, over: { column?: string; row?: string; createdAt?: Date; file?: boolean } = {}) {
    const storageKey = newEntryStorageKey();
    if (over.file !== false) {
      mkdirSync(dirname(pathForKey(storageKey)), { recursive: true });
      writeFileSync(pathForKey(storageKey), fixture("sample.png"));
    }
    return db.entryAttachment.create({
      data: { entryId, studentId, columnKey: over.column ?? "photo", rowId: over.row ?? "r1", storageKey, originalName: "a.png", mime: "image/png", size: 4, sha256: "b".repeat(64), createdAt: over.createdAt ?? ago(25 * HOUR) },
    });
  }
  const entryWith = async (cells: Record<string, unknown>, rowId = "r1") => {
    const t = await seedTemplate(cid());
    return seedEntry(t.id, world.studentA1.id, { data: { rows: [{ id: rowId, cells }] } });
  };

  it("24시간이 지났는데 어떤 셀도 가리키지 않는 첨부 행만 지운다(키를 돌려주고 파일은 호출자가 지운다). 셀이 가리키는 것·24시간 안의 것은 둔다", async () => {
    const e = await entryWith({ memo: "x" });
    const orphan = await seedAttachment(e.id, world.studentA1.id);
    const young = await seedAttachment(e.id, world.studentA1.id, { createdAt: ago(1 * HOUR) });
    const attached = await seedAttachment(e.id, world.studentA1.id);
    const wrongCell = await seedAttachment(e.id, world.studentA1.id, { column: "single" }); // 다른 열에 있는 id로는 참조가 아니다
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [attached.id], single: [attached.id] } }] } } });
    const keys = await deleteOrphanAttachments();
    expect(keys.sort()).toEqual([orphan.storageKey, wrongCell.storageKey].sort());
    expect((await attachmentRows(e.id)).map((a) => a.id).sort()).toEqual([young.id, attached.id].sort());
    for (const key of keys) expect(existsSync(pathForKey(key)), "파일은 이 문장이 지우지 않는다").toBe(true);
  });

  it("행이 다르면 같은 id도 참조가 아니고, 엔트리가 비었거나 data_json에 rows가 없어도 오류 없이 고아로 본다", async () => {
    const e = await entryWith({ photo: [] });
    const rowTwo = await seedAttachment(e.id, world.studentA1.id, { row: "r2" });
    await db.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [rowTwo.id] } }] } } });
    expect(await deleteOrphanAttachments()).toEqual([rowTwo.storageKey]);
    const t = await seedTemplate(cid());
    const empty = await db.sheetEntry.create({ data: { templateId: t.id, studentId: world.studentA2.id, status: "empty", dataJson: {} } });
    const orphan = await seedAttachment(empty.id, world.studentA2.id);
    expect(await deleteOrphanAttachments()).toEqual([orphan.storageKey]);
  });

  it("24시간 경계를 확인한다. 기준 시각을 앞당겨 넘겨도 24시간 안의 첨부는 지우지 않는다(ADR 0030)", async () => {
    const e = await entryWith({});
    const before = await seedAttachment(e.id, world.studentA1.id, { createdAt: ago(ORPHAN_AGE_MS - 60_000) });
    const after = await seedAttachment(e.id, world.studentA1.id, { createdAt: ago(ORPHAN_AGE_MS + 60_000) });
    expect(await deleteOrphanAttachments(new Date(Date.now() + ORPHAN_AGE_MS))).toEqual([after.storageKey]);
    expect((await attachmentRows(e.id)).map((a) => a.id)).toEqual([before.id]);
  });

  it("엔트리 행을 잠근 진행 중인 쓰기(PATCH·업로드·DELETE)가 있으면 그 엔트리의 첨부는 건너뛴다", async () => {
    const e = await entryWith({});
    const other = await db.sheetEntry.create({ data: { templateId: e.templateId, studentId: world.studentA2.id, status: "draft", dataJson: { rows: [] }, lastSavedAt: new Date() } });
    const locked = await seedAttachment(e.id, world.studentA1.id);
    const free = await seedAttachment(other.id, world.studentA2.id);
    const swept = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${e.id}::uuid FOR UPDATE`;
      return deleteOrphanAttachments(new Date(), db);
    });
    expect(swept).toEqual([free.storageKey]);
    expect((await attachmentRows(e.id)).map((a) => a.id)).toEqual([locked.id]);
  });

  it("PATCH가 셀에 붙인 직후의 첨부는(커밋이 문장보다 늦어도) 잠금을 기다리지 않고 건너뛰어 지우지 않는다", async () => {
    const e = await entryWith({});
    const a = await seedAttachment(e.id, world.studentA1.id);
    const swept = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${e.id}::uuid FOR UPDATE`;
      await tx.sheetEntry.update({ where: { id: e.id }, data: { dataJson: { rows: [{ id: "r1", cells: { photo: [a.id] } }] } } });
      return deleteOrphanAttachments(new Date(), db);
    });
    expect(swept).toEqual([]);
    expect(await db.entryAttachment.count()).toBe(1);
  });

  it("entry/ 아래 행 없는 오래된 파일만 지운다(행이 있는 것·24시간 안의 것·키 모양이 아닌 것은 둔다). 교수 자료 정리(removeStaleFiles)는 entry/를 건드리지 않는다", async () => {
    const e = await entryWith({});
    const withRow = await seedAttachment(e.id, world.studentA1.id);
    const stale = ago(25 * HOUR);
    const touch = (path: string, when: Date) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "x");
      utimesSync(path, when, when);
    };
    touch(pathForKey(withRow.storageKey), stale);
    const orphanKey = newEntryStorageKey();
    touch(pathForKey(orphanKey), stale);
    const freshKey = newEntryStorageKey();
    touch(pathForKey(freshKey), ago(1 * HOUR));
    const stray = join(filesDir, "entry", "ab", "notes.txt");
    touch(stray, stale);
    expect((await removeStaleFiles()).unreferenced).toBe(0); // 2자리 폴더만 훑는다
    expect(existsSync(pathForKey(orphanKey))).toBe(true);
    expect(await removeStaleEntryFiles()).toBe(1);
    expect(existsSync(pathForKey(orphanKey))).toBe(false);
    for (const kept of [pathForKey(withRow.storageKey), pathForKey(freshKey), stray]) expect(existsSync(kept), kept).toBe(true);
    expect(await removeStaleEntryFiles()).toBe(0);
  });

  it("entry/ 폴더가 아직 없어도 오류 없이 끝나고, runMaintenance는 두 단계를 모두 돈다", async () => {
    expect(await removeStaleEntryFiles()).toBe(0);
    const e = await entryWith({});
    const orphan = await seedAttachment(e.id, world.studentA1.id);
    const orphanFile = newEntryStorageKey();
    mkdirSync(dirname(pathForKey(orphanFile)), { recursive: true });
    writeFileSync(pathForKey(orphanFile), "x");
    utimesSync(pathForKey(orphanFile), ago(25 * HOUR), ago(25 * HOUR));
    await runMaintenance({ send: vi.fn() });
    expect(await db.entryAttachment.findUnique({ where: { id: orphan.id } })).toBeNull();
    expect(existsSync(pathForKey(orphan.storageKey))).toBe(false);
    expect(existsSync(pathForKey(orphanFile))).toBe(false);
  });
});
