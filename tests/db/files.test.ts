import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminFileGet } from "@/app/api/admin/files/[fileId]/route";
import { POST as uploadPost } from "@/app/api/admin/courses/[courseId]/files/route";
import { GET as studentFileGet } from "@/app/api/courses/[courseId]/files/[fileId]/route";
import { db } from "@/lib/db";
import { enqueueConvert } from "@/modules/files/convert-queue";
import { createSession } from "@/modules/auth/session";
import { findBlobReferenceableBy, releaseBlob } from "@/modules/files/refs";
import { API_CSP } from "@/lib/csp";
import { FILE_CSP } from "@/modules/files/serve";
import { isStorageKey, newStorageKey, pathForKey, removeStored } from "@/modules/files/storage";
import { errorCode, json, routeCaller } from "./support/auth-http";
import { makeCourse, makeSchoolYear, makeWorld, whilePasswordChangePending, type World } from "./support/builders";
import { expectOtherTeacherForbidden } from "./support/isolation";
import { resetDb, resetRuntime } from "./support/reset";

// 파일 저장·업로드·응답(ADR 0018, #47). 라우트 핸들러를 실제 DB·실제 디스크(임시 폴더)로 부른다.
const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("@/modules/auth/request-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/request-session")>();
  return { ...actual, readSessionToken: async () => cookie.token };
});

// 변환 큐 등록은 실제 pg-boss를 쓰지 않고 호출만 확인한다(큐·worker 연결은 convert-worker.test.ts가 실제 pg-boss로 본다).
vi.mock("@/modules/files/convert-queue", () => ({ enqueueConvert: vi.fn(async () => undefined) }));

const call = routeCaller((token) => (cookie.token = token));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const MiB = 1024 * 1024;

let world: World;
let filesDir: string;
let sA: string; // 교사 A(owner) 세션 — courseA 소유
let sB: string; // 교사 B 세션 — courseB 소유
let stA: string; // 학생 A1(courseA) 세션
let stB: string; // 학생 B1(courseB) 세션

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-files-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  vi.mocked(enqueueConvert).mockClear();
  cookie.token = undefined;
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
  sA = (await createSession({ teacherId: world.teacherA.id })).token;
  sB = (await createSession({ teacherId: world.teacherB.id })).token;
  stA = (await createSession({ studentId: world.studentA1.id })).token;
  stB = (await createSession({ studentId: world.studentB1.id })).token;
});

type UploadBody = { blob: { id: string; name: string; kind: string; mime: string; size: number; status: string } };
const upload = (as: string | undefined, courseId: string, name: string | null, bytes: Buffer | Uint8Array, headers?: Record<string, string>) =>
  call(uploadPost, "POST", `/api/admin/courses/${courseId}/files`, {
    as,
    params: { courseId },
    query: name === null ? "" : `?name=${encodeURIComponent(name)}`,
    raw: bytes as BodyInit,
    type: "application/octet-stream",
    headers,
  });

const uploadOk = async (name: string, bytes: Buffer = fixture(name), as = sA, courseId = world.courseA.id) => {
  const res = await upload(as, courseId, name, bytes);
  expect(res.status, name).toBe(201);
  return (await json<UploadBody>(res)).blob;
};

/** 업로드한 blob을 자료에 붙여 학생·교사 읽기 대상(material_files.id)으로 만든다. */
async function attach(blobId: string, opts: { courseId?: string; published?: boolean; kind?: "pdf" | "docx" | "hwp" } = {}) {
  const material = await db.material.create({ data: { courseId: opts.courseId ?? world.courseA.id, category: "document", title: "자료", published: opts.published ?? true } });
  return db.materialFile.create({ data: { materialId: material.id, kind: opts.kind ?? "pdf", title: "첨부", blobId } });
}

const studentGet = (as: string | undefined, courseId: string, fileId: string, extra: { range?: string; query?: string } = {}) =>
  call(studentFileGet, "GET", `/api/courses/${courseId}/files/${fileId}`, {
    as,
    params: { courseId, fileId },
    query: extra.query,
    headers: extra.range ? { range: extra.range } : undefined,
  });
const adminGet = (as: string | undefined, fileId: string, extra: { range?: string; query?: string } = {}) =>
  call(adminFileGet, "GET", `/api/admin/files/${fileId}`, { as, params: { fileId }, query: extra.query, headers: extra.range ? { range: extra.range } : undefined });

const noLeftovers = async () => {
  expect(await db.fileBlob.count()).toBe(0);
  const stored = readdirSync(filesDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  expect(stored.map((e) => join(e.parentPath, e.name)), "디스크에 남은 파일").toEqual([]);
};

describe("업로드: 변환 큐 등록", () => {
  it("docx·xlsx만 만들어진 blob의 id로 큐에 넣는다 (pdf·hwp·그림은 변환 없음)", async () => {
    const docx = await uploadOk("sample.docx");
    const xlsx = await uploadOk("sample.xlsx");
    await uploadOk("sample.pdf");
    await uploadOk("sample.hwp");
    await uploadOk("sample.png");
    expect(vi.mocked(enqueueConvert).mock.calls).toEqual([[docx.id], [xlsx.id]]);
  });

  it("검사에서 거부된 파일은 큐에 넣지 않는다", async () => {
    expect((await upload(sA, world.courseA.id, "xlsx-as.docx", fixture("xlsx-as.docx"))).status).toBe(415);
    expect(enqueueConvert).not.toHaveBeenCalled();
  });

  it("큐 등록이 실패해도 업로드는 201이고 행은 queued로 남는다 (worker가 주기마다 다시 등록한다)", async () => {
    vi.mocked(enqueueConvert).mockRejectedValueOnce(new Error("큐 연결 실패"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const blob = await uploadOk("sample.docx");
      expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "queued" });
      expect(readFileSync(pathForKey((await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).storageKey)).equals(fixture("sample.docx"))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("업로드: 변환 큐 등록 지연", () => {
  it("큐 등록이 끝나지 않아도 3초 안팎에 201로 응답하고 행은 queued로 남는다", async () => {
    vi.mocked(enqueueConvert).mockImplementationOnce(() => new Promise<void>(() => undefined)); // 영원히 끝나지 않는 등록
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const startedAt = Date.now();
      const blob = await uploadOk("sample.docx");
      expect(Date.now() - startedAt).toBeLessThan(8_000);
      expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "queued" });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  }, 15_000);
});

describe("업로드: 정상", () => {
  it.each([
    ["sample.pdf", "pdf", "application/pdf", "none"],
    ["sample.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "queued"],
    ["sample.xlsx", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "queued"],
    ["sample.hwp", "hwp", "application/x-hwp", "none"],
    ["sample.hwpx", "hwp", "application/vnd.hancom.hwpx", "none"],
    ["sample.png", "image", "image/png", "none"],
    ["sample.jpg", "image", "image/jpeg", "none"],
    ["sample.webp", "image", "image/webp", "none"],
  ])("%s: 201, 서버가 판정한 mime·status로 행을 만들고 서버 키로 저장한다", async (name, kind, mime, status) => {
    const bytes = fixture(name);
    const res = await upload(sA, world.courseA.id, name, bytes, { "content-type": "text/html" }); // 헤더의 Content-Type은 믿지 않는다
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { blob } = await json<UploadBody>(res);
    expect(blob).toMatchObject({ name, kind, mime, status, size: bytes.length });

    const row = await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } });
    expect(row).toMatchObject({ mime, status, size: bytes.length, originalName: name, createdByTeacherId: world.teacherA.id, previewKey: null });
    expect(row.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(isStorageKey(row.storageKey)).toBe(true);
    expect(readFileSync(pathForKey(row.storageKey)).equals(bytes)).toBe(true);
    expect(existsSync(join(filesDir, ".tmp")) ? readdirSync(join(filesDir, ".tmp")) : []).toEqual([]);
  });

  it("같은 파일을 두 번 올리면 blob 둘, 키 둘이다 (키는 서버가 매번 새로 만든다)", async () => {
    const a = await uploadOk("sample.pdf");
    const b = await uploadOk("sample.pdf");
    const rows = await db.fileBlob.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(new Set(rows.map((r) => r.storageKey)).size).toBe(2);
  });

  it("경로 조작이 섞인 파일 이름은 저장 경로에 영향이 없다 (키는 서버 생성, 이름은 표시용으로 정리)", async () => {
    for (const name of ["../../evil.pdf", "..\\..\\evil.pdf", "/etc/passwd.pdf", "a\r\nSet-Cookie: x=1.pdf", "C:\\Windows\\x.pdf"]) {
      const blob = await uploadOk(name, fixture("sample.pdf"));
      const row = await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } });
      expect(isStorageKey(row.storageKey), name).toBe(true);
      expect(row.originalName, name).not.toMatch(/[/\\\r\n]/);
      expect(pathForKey(row.storageKey).startsWith(filesDir), name).toBe(true);
    }
    // 저장 폴더에는 서버가 만든 두 글자 폴더(와 .tmp)뿐이고 바깥에는 아무것도 생기지 않는다.
    expect(readdirSync(filesDir).every((d) => /^[0-9a-f]{2}$/.test(d) || d === ".tmp")).toBe(true);
    expect(existsSync(join(filesDir, "..", "evil.pdf"))).toBe(false);
  });
});

describe("업로드: 거부 (행도 파일도 남지 않는다)", () => {
  it.each([
    ["image.svg", Buffer.from("<svg onload=alert(1)/>")],
    ["page.html", Buffer.from("<script>1</script>")],
    ["anim.gif", Buffer.from("GIF89a")],
    ["run.exe", Buffer.from("MZ")],
    ["archive.zip", fixture("sample.docx")],
    ["noext", fixture("sample.pdf")],
  ])("허용 밖 형식 %s는 415", async (name, bytes) => {
    const res = await upload(sA, world.courseA.id, name, bytes);
    expect(res.status).toBe(415);
    expect(await errorCode(res)).toBe("unsupported_media_type");
    await noLeftovers();
  });

  it.each([
    ["html-as.pdf"],
    ["png-as.pdf"],
    ["text-as.png"],
    ["plain.zip.docx"],
    ["xlsx-as.docx"],
    ["truncated.pdf"],
    ["truncated.docx"],
    ["word-as.hwp"], // .doc 모양 OLE
    ["wrong-header.hwp"],
    ["ole-magic-only.hwp"],
    ["loop-chain.hwp"], // 체인이 제자리를 도는 OLE(DoS 시도): 이벤트 루프를 막지 않고 415
    ["epub-as.hwpx"],
    ["odt-as.hwpx"],
  ])("확장자 위장·손상 %s는 415", async (name) => {
    const res = await upload(sA, world.courseA.id, name, fixture(name));
    expect(res.status).toBe(415);
    await noLeftovers();
  });

  it("빈 파일은 400, 이름이 없으면 400", async () => {
    expect((await upload(sA, world.courseA.id, "empty.pdf", fixture("empty.pdf"))).status).toBe(400);
    expect((await upload(sA, world.courseA.id, null, fixture("sample.pdf"))).status).toBe(400);
    expect((await upload(sA, world.courseA.id, "   ", fixture("sample.pdf"))).status).toBe(400);
    await noLeftovers();
  });

  it("문서 50MiB 초과는 413: 한도 안(정확히 50MiB)은 통과하고 1바이트 넘으면 끊는다", async () => {
    const big = Buffer.alloc(50 * MiB + 1);
    fixture("sample.pdf").copy(big);
    const over = await upload(sA, world.courseA.id, "big.pdf", big);
    expect(over.status).toBe(413);
    expect(await errorCode(over)).toBe("payload_too_large");
    await noLeftovers();

    const exact = Buffer.alloc(50 * MiB);
    fixture("sample.pdf").copy(exact);
    expect((await upload(sA, world.courseA.id, "exact.pdf", exact)).status).toBe(201);
  });

  it("그림 5MiB 초과는 413 (문서 한도와 별개)", async () => {
    const png = Buffer.alloc(5 * MiB + 1);
    fixture("sample.png").copy(png);
    expect((await upload(sA, world.courseA.id, "big.png", png)).status).toBe(413);
    await noLeftovers();
  });

  it("Content-Length가 한도를 넘는다고 밝히면 본문을 읽지 않고 413이다", async () => {
    const res = await upload(sA, world.courseA.id, "a.pdf", fixture("sample.pdf"), { "content-length": String(50 * MiB + 1) });
    expect(res.status).toBe(413);
    await noLeftovers();
  });
});

describe("업로드: 권한", () => {
  it("무세션 401, 학생 403, 임시 비밀번호 교체 전 교사 403", async () => {
    expect((await upload(undefined, world.courseA.id, "a.pdf", fixture("sample.pdf"))).status).toBe(401);
    expect((await upload(stA, world.courseA.id, "a.pdf", fixture("sample.pdf"))).status).toBe(403);
    await whilePasswordChangePending(world.teacherA.id, async () => {
      expect((await upload(sA, world.courseA.id, "a.pdf", fixture("sample.pdf"))).status).toBe(403);
    });
    await noLeftovers();
  });

  it("다른 교사의 강좌에는 올릴 수 없다 (expectOtherTeacherForbidden, 소유 교사 양성 대조 포함)", async () => {
    await expectOtherTeacherForbidden(
      [
        {
          name: "POST admin/courses/:courseId/files",
          handler: uploadPost,
          method: "POST",
          path: `/api/admin/courses/${world.courseA.id}/files`,
          params: { courseId: world.courseA.id },
          query: "?name=a.pdf",
          body: {},
        },
      ],
      { call, session: sB, teacherId: world.teacherB.id, ownerSession: sA },
    );
    await noLeftovers();
  });

  it("읽기 전용 학년도의 강좌에는 올릴 수 없다 (409, 본문을 저장하지 않는다)", async () => {
    const readOnlyYear = await makeSchoolYear({ year: 2092, readOnly: true });
    const course = await makeCourse({ teacher: world.teacherA, year: readOnlyYear, classNo: 9 });
    const res = await upload(sA, course.id, "a.pdf", fixture("sample.pdf"));
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("read_only");
    await noLeftovers();
    expect((await upload(sA, world.courseA.id, "a.pdf", fixture("sample.pdf"))).status).toBe(201); // 대조: 쓸 수 있는 학년도는 통과
  });

  it("다른 사이트에서 온 요청(Origin·Sec-Fetch-Site)은 403이다", async () => {
    const bytes = fixture("sample.pdf");
    const post = (extra: { origin?: string; headers?: Record<string, string> }) =>
      call(uploadPost, "POST", `/api/admin/courses/${world.courseA.id}/files`, {
        as: sA,
        params: { courseId: world.courseA.id },
        query: "?name=a.pdf",
        raw: bytes as BodyInit,
        type: "application/octet-stream",
        ...extra,
      });
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(await db.fileBlob.count()).toBe(0);
    expect((await post({})).status).toBe(201); // 대조: 같은 사이트 요청은 통과
  });

  it("올린 blob은 올린 교사의 것으로 기록된다", async () => {
    const blob = await uploadOk("sample.pdf", fixture("sample.pdf"), sB, world.courseB.id);
    expect((await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).createdByTeacherId).toBe(world.teacherB.id);
  });
});

describe("학생 읽기: GET /api/courses/:courseId/files/:fileId", () => {
  it("내 강좌의 공개 자료: 200과 보안 헤더(nosniff·CSP sandbox·서버가 판정한 Content-Type·inline pdf·private)", async () => {
    const bytes = fixture("sample.pdf");
    const file = await attach((await uploadOk("수업 자료 1.pdf", bytes)).id);
    const res = await studentGet(stA, world.courseA.id, file.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(res.headers.get("cache-control")).toBe("private");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-disposition")).toBe(
      `inline; filename="__ __ 1.pdf"; filename*=UTF-8''%EC%88%98%EC%97%85%20%EC%9E%90%EB%A3%8C%201.pdf`,
    );
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("docx·hwp는 attachment, 업로드 때 거짓 Content-Type을 보냈어도 저장된 mime으로 나간다", async () => {
    const docx = await attach((await uploadOk("sample.docx")).id, { kind: "docx" });
    const res = await studentGet(stA, world.courseA.id, docx.id);
    expect(res.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="sample\.docx"/);
    const hwp = await attach((await uploadOk("sample.hwp")).id, { kind: "hwp" });
    expect((await studentGet(stA, world.courseA.id, hwp.id)).headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("Range: 206과 Content-Range, 범위 밖은 416", async () => {
    const bytes = fixture("sample.pdf");
    const file = await attach((await uploadOk("sample.pdf")).id);
    const part = await studentGet(stA, world.courseA.id, file.id, { range: "bytes=2-6" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 2-6/${bytes.length}`);
    expect(part.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(2, 7))).toBe(true);
    const tail = await studentGet(stA, world.courseA.id, file.id, { range: "bytes=-4" });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(bytes.length - 4))).toBe(true);
    const out = await studentGet(stA, world.courseA.id, file.id, { range: `bytes=${bytes.length}-` });
    expect(out.status).toBe(416);
    expect(out.headers.get("content-range")).toBe(`bytes */${bytes.length}`);
  });

  it("미공개 자료는 403 (공개로 바꾸면 200)", async () => {
    const file = await attach((await uploadOk("sample.pdf")).id, { published: false });
    const res = await studentGet(stA, world.courseA.id, file.id);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("forbidden");
    await db.material.update({ where: { id: file.materialId }, data: { published: true } });
    expect((await studentGet(stA, world.courseA.id, file.id)).status).toBe(200);
  });

  it("타 강좌: 다른 강좌 URL은 가드가, 내 강좌 URL로 남의 강좌 파일 id를 넣으면 조회 조건이 403으로 막는다", async () => {
    const bFile = await attach((await uploadOk("sample.pdf", fixture("sample.pdf"), sB, world.courseB.id)).id, { courseId: world.courseB.id });
    const aFile = await attach((await uploadOk("sample.pdf")).id);
    expect((await studentGet(stB, world.courseA.id, aFile.id)).status).toBe(403); // 남의 강좌 URL
    expect((await studentGet(stA, world.courseB.id, bFile.id)).status).toBe(403); // 남의 강좌 URL
    expect((await studentGet(stA, world.courseA.id, bFile.id)).status).toBe(403); // 내 강좌 URL + 남의 파일 id
    expect((await studentGet(stB, world.courseB.id, bFile.id)).status).toBe(200); // 대조: 자기 강좌 파일은 열린다
  });

  it("없는 id·형식 오류·링크 종류(저장 파일 아님)는 같은 403이다", async () => {
    const material = await db.material.create({ data: { courseId: world.courseA.id, category: "document", title: "링크", published: true } });
    const link = await db.materialFile.create({
      data: { materialId: material.id, kind: "video_link", title: "영상", externalUrl: "https://www.youtube.com/watch?v=abcdefghijk" },
    });
    for (const id of [crypto.randomUUID(), "not-a-uuid", "../../x", link.id]) {
      const res = await studentGet(stA, world.courseA.id, id);
      expect(res.status, id).toBe(403);
      expect(await errorCode(res), id).toBe("forbidden");
    }
  });

  it("proxy를 거치지 않는 경로라 오류 응답에도 앱이 API_CSP를 붙인다 (id 자리에 `.json` 같은 접미사가 와도 마찬가지)", async () => {
    for (const id of [`${crypto.randomUUID()}.json`, crypto.randomUUID()]) {
      const student = await studentGet(stA, world.courseA.id, id);
      expect(student.status).toBe(403);
      expect(student.headers.get("content-security-policy")).toBe(API_CSP);
      const teacher = await adminGet(sA, id);
      expect(teacher.status).toBe(404);
      expect(teacher.headers.get("content-security-policy")).toBe(API_CSP);
    }
  });

  it("무세션 401, 교사 세션 403, 비활성 학생 403", async () => {
    const file = await attach((await uploadOk("sample.pdf")).id);
    expect((await studentGet(undefined, world.courseA.id, file.id)).status).toBe(401);
    expect((await studentGet(sA, world.courseA.id, file.id)).status).toBe(403);
    const inactive = (await createSession({ studentId: world.inactiveA.id })).token;
    expect((await studentGet(inactive, world.courseA.id, file.id)).status).toBe(403);
  });

  it("variant=preview: 변환본이 준비되기 전에는 404, 준비되면 pdf(inline)로 나가고 원본은 그대로다", async () => {
    const blob = await uploadOk("sample.docx");
    const file = await attach(blob.id, { kind: "docx" });
    expect((await studentGet(stA, world.courseA.id, file.id, { query: "?variant=preview" })).status).toBe(404);

    const previewKey = newStorageKey();
    mkdirSync(join(filesDir, previewKey.slice(0, 2)), { recursive: true });
    writeFileSync(pathForKey(previewKey), fixture("sample.pdf"));
    await db.fileBlob.update({ where: { id: blob.id }, data: { previewKey, status: "ready" } });
    const preview = await studentGet(stA, world.courseA.id, file.id, { query: "?variant=preview" });
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("application/pdf");
    expect(preview.headers.get("content-disposition")).toMatch(/^inline; filename="sample\.pdf"/);
    expect(preview.headers.get("content-security-policy")).toBe(FILE_CSP);
    const original = await studentGet(stA, world.courseA.id, file.id);
    expect(original.headers.get("content-type")).toMatch(/wordprocessingml/);
    expect((await studentGet(stA, world.courseA.id, file.id, { query: "?variant=evil" })).status).toBe(400);
  });

  it("DB 행은 있는데 디스크 파일이 없으면 404 (500이 아니다)", async () => {
    const blob = await uploadOk("sample.pdf");
    const file = await attach(blob.id);
    rmSync(pathForKey((await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).storageKey));
    expect((await studentGet(stA, world.courseA.id, file.id)).status).toBe(404);
  });
});

describe("교사 읽기: GET /api/admin/files/:fileId (공유 라이브러리)", () => {
  it("다른 교사의 미공개 자료 파일도 읽는다 (읽기 허용, 보안 헤더 동일)", async () => {
    const bytes = fixture("sample.pdf");
    const file = await attach((await uploadOk("sample.pdf", bytes)).id, { published: false }); // 교사 A의 courseA, 미공개
    const res = await adminGet(sB, file.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(res.headers.get("cache-control")).toBe("private");
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    const ranged = await adminGet(sB, file.id, { range: "bytes=0-4" });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).toString()).toBe("%PDF-");
  });

  it("무세션 401, 학생 403, 없는 id·형식 오류·링크 종류는 404, 첨부 안 된 blob은 보이지 않는다", async () => {
    const file = await attach((await uploadOk("sample.pdf")).id);
    expect((await adminGet(undefined, file.id)).status).toBe(401);
    expect((await adminGet(stA, file.id)).status).toBe(403);
    const material = await db.material.create({ data: { courseId: world.courseA.id, category: "document", title: "링크" } });
    const link = await db.materialFile.create({ data: { materialId: material.id, kind: "gdoc_link", title: "문서", externalUrl: "https://docs.google.com/document/d/x" } });
    for (const id of [crypto.randomUUID(), "not-a-uuid", link.id]) expect((await adminGet(sA, id)).status, id).toBe(404);
    const orphan = await uploadOk("sample.pdf"); // 올리기만 하고 첨부하지 않음: blob id로는 이 경로에서 읽을 수 없다
    expect((await adminGet(sA, orphan.id)).status).toBe(404);
  });

  it("docx는 attachment로 나간다", async () => {
    const file = await attach((await uploadOk("sample.docx")).id, { kind: "docx" });
    const res = await adminGet(sA, file.id);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("blob 해제와 참조 확인 (src/modules/files/refs.ts)", () => {
  const release = (blobId: string, afterDelete: () => Promise<unknown>) =>
    db.$transaction(async (tx) => {
      await afterDelete();
      return releaseBlob(tx, blobId);
    });

  it("마지막 참조를 지우고 해제하면 행이 지워지고, 커밋 뒤 removeStored가 파일을 지운다", async () => {
    const blob = await uploadOk("sample.pdf");
    const file = await attach(blob.id);
    const { storageKey } = await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } });
    const released = await db.$transaction(async (tx) => {
      await tx.materialFile.delete({ where: { id: file.id } });
      return releaseBlob(tx, blob.id);
    });
    expect(released).toEqual([{ storageKey, previewKey: null }]);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(0);
    expect(existsSync(pathForKey(storageKey)), "커밋 전에는 파일이 남아 있다").toBe(true);
    await removeStored(released.flatMap((r) => [r.storageKey, r.previewKey]));
    expect(existsSync(pathForKey(storageKey))).toBe(false);
  });

  it("다른 참조(자료 첨부·문항 그림)가 남아 있으면 0행이라 blob도 파일도 그대로다", async () => {
    const blob = await uploadOk("sample.png");
    const first = await attach(blob.id);
    const second = await attach(blob.id);
    expect(await release(blob.id, () => db.materialFile.delete({ where: { id: first.id } }))).toEqual([]);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(1);

    const unit = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1", section: "1-1", title: "단원", sort: 1 } });
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "x" } });
    await db.problemImage.create({ data: { problemId: problem.id, blobId: blob.id, field: "body" } });
    expect(await release(blob.id, () => db.materialFile.delete({ where: { id: second.id } }))).toEqual([]); // 문항 그림이 아직 가리킨다
    expect(await release(blob.id, () => db.problemImage.deleteMany({ where: { blobId: blob.id } }))).toHaveLength(1);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(0);
  });

  it("변환본 키도 함께 돌려주고, 없는 파일을 지워도 오류 없이 끝난다", async () => {
    const blob = await uploadOk("sample.docx");
    const previewKey = newStorageKey();
    await db.fileBlob.update({ where: { id: blob.id }, data: { previewKey, status: "ready" } });
    const released = await db.$transaction((tx) => releaseBlob(tx, blob.id));
    expect(released).toEqual([{ storageKey: expect.any(String), previewKey }]);
    await expect(removeStored(released.flatMap((r) => [r.storageKey, r.previewKey]))).resolves.toBeUndefined(); // previewKey 파일은 애초에 없다
  });

  describe("findBlobReferenceableBy", () => {
    it("own: 내가 올린 blob만 (참조 중이어도 남의 것은 안 된다)", async () => {
      const mine = await uploadOk("sample.pdf");
      const others = await uploadOk("sample.pdf", fixture("sample.pdf"), sB, world.courseB.id);
      await attach(others.id, { courseId: world.courseB.id });
      expect((await findBlobReferenceableBy(db, world.teacherA.id, mine.id, "own"))?.id).toBe(mine.id);
      expect(await findBlobReferenceableBy(db, world.teacherA.id, others.id, "own")).toBeNull();
    });

    it("own-or-referenced: 남이 올렸어도 이미 참조 중이면 되고, 아직 첨부되지 않았으면 올린 교사만 쓴다", async () => {
      const unattached = await uploadOk("sample.png", fixture("sample.png"), sB, world.courseB.id);
      expect(await findBlobReferenceableBy(db, world.teacherA.id, unattached.id, "own-or-referenced")).toBeNull();
      expect((await findBlobReferenceableBy(db, world.teacherB.id, unattached.id, "own-or-referenced"))?.id).toBe(unattached.id);
      await attach(unattached.id, { courseId: world.courseB.id });
      expect((await findBlobReferenceableBy(db, world.teacherA.id, unattached.id, "own-or-referenced"))?.id).toBe(unattached.id);
    });

    it("없는 id와 형식 오류는 null이다", async () => {
      expect(await findBlobReferenceableBy(db, world.teacherA.id, crypto.randomUUID(), "own-or-referenced")).toBeNull();
      expect(await findBlobReferenceableBy(db, world.teacherA.id, "nope", "own")).toBeNull();
    });
  });
});
