import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminAttachmentGet } from "@/app/api/admin/courses/[courseId]/entries/[entryId]/attachments/[attachmentId]/route";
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
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { dbSnapshot, expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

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
    expect(res.headers.get("cache-control")).toBe("private");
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
    const pad = (size: number) => Buffer.concat([fixture("sample.jpg").subarray(0, 3), Buffer.alloc(size - 3, 1)]);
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
    const e = await seedEntry(t.id, world.studentA1.id, { data: { rows: [] } });
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row: crypto.randomUUID() })).status).toBe(201);
    for (const row of ["__proto__", "a b", "x".repeat(41)]) expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row })).status, row).toBe(400);
  });
});

describe("상태·시간대·헤더", () => {
  it("칸마다 maxCount까지만 올릴 수 있다(셀에 안 붙은 업로드도 센다). 초과는 409이고 파일을 남기지 않는다", async () => {
    const t = await seedTemplate(cid());
    const e = await seedEntry(t.id, world.studentA1.id);
    await uploadOk(st1, e.id, "sample.png");
    await uploadOk(st1, e.id, "sample.jpg");
    const over = await upload(st1, e.id, fixture("sample.png"), "x.png");
    expect(over.status).toBe(409);
    expect(await errorCode(over)).toBe("attachment_limit");
    expect(storedFiles()).toHaveLength(2);
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { row: "r2" })).status).toBe(201); // 다른 행
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" })).status).toBe(201); // 다른 열(최대 1장)
    expect((await upload(st1, e.id, fixture("sample.png"), "x.png", { column: "single" })).status).toBe(409);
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

  it("isOpen: 템플릿 mode를 tab으로 부르고 닫혀 있으면 423(업로드·삭제), 읽기는 시간과 무관하다", async () => {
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
    expect((await read(st1, e.id, a.id)).status).toBe(200);
    expect(access.calls).toEqual([]);
    expect(await db.entryAttachment.count()).toBe(1);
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

  it("엔트리가 없던 학생: 첫 저장 ensure로 빈 엔트리를 만들면 올릴 수 있다. ensure가 불리언이 아니면 400, 이미 있으면 409 current", async () => {
    const t = await seedTemplate(cid(), FIXED);
    expect((await first(st1, t.id, { cells: [], ensure: "yes" })).status).toBe(400);
    expect((await first(st1, t.id, { cells: [], ensure: false })).status).toBe(200); // ensure가 아니면 내용이 없으니 만들지 않는다
    expect(await db.sheetEntry.count()).toBe(0);
    const made = await first(st1, t.id, { cells: [], ensure: true });
    expect(made.status).toBe(201);
    const entry = await entryOf(made);
    expect(entry).toMatchObject({ version: 1, status: "draft", data: { rows: [] } });
    const stored = await db.sheetEntry.findUniqueOrThrow({ where: { id: entry.id! } });
    expect(stored).toMatchObject({ studentId: world.studentA1.id, status: "draft", version: 1 });
    expect(stored.dataJson).toEqual({ rows: [] });
    const a = await uploadOk(st1, entry.id!, "sample.png");
    expect((await patch(st1, entry.id!, { cells: [cell("r1", "photo", [a.id])] }, '"1"')).status).toBe(200);
    const again = await first(st1, t.id, { cells: [], ensure: true });
    expect(again.status).toBe(409);
    expect(await errorCode(again.clone())).toBe("version_conflict");
    expect((await json<{ current: EntryView }>(again)).current).toMatchObject({ id: entry.id, version: 2 });
  });

  it("ensure도 isOpen·소유자 조건 조회·읽기 전용 검사를 같은 순서로 지난다", async () => {
    const t = await seedTemplate(cid());
    access.open = false;
    expect((await first(st1, t.id, { cells: [], ensure: true })).status).toBe(423);
    expect(await db.sheetEntry.count()).toBe(0);
    const hidden = await seedTemplate(cid(), FIXED, { published: false });
    expect((await first(st1, hidden.id, { cells: [], ensure: true })).status).toBe(403);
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

  it("기준 시각을 넘겨 24시간 경계를 확인한다", async () => {
    const e = await entryWith({});
    const a = await seedAttachment(e.id, world.studentA1.id, { createdAt: new Date() });
    expect(await deleteOrphanAttachments(new Date(Date.now() + ORPHAN_AGE_MS - 60_000))).toEqual([]);
    expect(await deleteOrphanAttachments(new Date(Date.now() + ORPHAN_AGE_MS + 60_000))).toEqual([a.storageKey]);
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
