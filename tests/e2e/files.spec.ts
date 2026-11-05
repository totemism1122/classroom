import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 이슈 #47: 업로드·파일 응답이 실제 proxy·프록시(TLS)·앱을 거쳐도 맞는지.
//  1) Next는 proxy를 지나는 요청 본문을 메모리에 복사하고 10MB에서 자른다. 업로드 경로는 matcher에서 빠져 있어야 하므로 49MiB가 잘리지 않고 도착해야 한다.
//  2) 업로드·파일 응답의 CSP는 정확히 하나이고, 파일 응답은 라우트의 sandbox 정책이 최종이다(파일 경로는 proxy matcher에서 빠져 있어 proxy가 덮지 않는다).
// iPad·크롬북 두 프로젝트에서 같은 내용이 돈다(뷰포트는 영향이 없지만 규칙상 둘 다 돈다).

test.describe.configure({ timeout: 180_000 });

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const FILE_CSP = "sandbox; default-src 'none'";
const MiB = 1024 * 1024;

const cspValues = (headers: { name: string; value: string }[]) =>
  headers.filter((h) => h.name.toLowerCase() === "content-security-policy").map((h) => h.value);

/** 매직바이트(%PDF-)가 앞에 있고 내용은 위치에 따라 달라지는 pdf 바이트. 잘려 도착하면 크기·해시가 다르다. */
function pdfBytes(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  Buffer.from("%PDF-1.4\n").copy(buffer);
  for (let i = 16; i < size; i += 4099) buffer[i] = (i / 4099) & 0xff;
  return buffer;
}

test("49MiB 업로드가 proxy에서 잘리지 않고 저장되며, 올린 파일의 응답 CSP는 하나(sandbox)다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2093));
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;

  const bytes = pdfBytes(49 * MiB);
  const upload = await page.request.post(`/api/admin/courses/${course.id}/files?name=${encodeURIComponent("큰 자료.pdf")}`, {
    data: bytes,
    headers: { "content-type": "application/octet-stream", origin },
    timeout: 150_000,
  });
  expect(upload.status(), await upload.text()).toBe(201);
  expect(cspValues(upload.headersArray()), "업로드 응답의 CSP").toEqual([API_CSP]);
  const { blob } = (await upload.json()) as { blob: { id: string; size: number } };
  expect(blob.size, "서버가 받은 크기(10MiB에서 잘리면 여기서 어긋난다)").toBe(bytes.length);

  // 잘못된 요청의 오류 응답에도 CSP가 하나 붙는다(업로드 경로는 proxy를 거치지 않으므로 앱이 직접 붙인다).
  const rejected = await page.request.post(`/api/admin/courses/${course.id}/files?name=x.svg`, { data: "<svg/>", headers: { origin } });
  expect(rejected.status()).toBe(415);
  expect(cspValues(rejected.headersArray())).toEqual([API_CSP]);

  // 자료에 붙이면 교사 읽기 경로로 받아 볼 수 있다. 해시가 같아야 하고(잘리지 않았다), 응답에는 파일용 CSP 하나뿐이다.
  const db = createTestDb();
  let fileId: string;
  try {
    const material = await db.material.create({ data: { courseId: course.id, title: "큰 자료", published: true } });
    fileId = (await db.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "pdf", blobId: blob.id } })).id;
  } finally {
    await db.$disconnect();
  }
  const read = await page.request.get(`/api/admin/files/${fileId}`);
  expect(read.status()).toBe(200);
  expect(cspValues(read.headersArray()), "파일 응답의 CSP는 라우트의 sandbox 정책 하나").toEqual([FILE_CSP]);
  expect(read.headers()["x-content-type-options"]).toBe("nosniff");
  expect(read.headers()["content-type"]).toBe("application/pdf");
  expect(createHash("sha256").update(await read.body()).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));

  const ranged = await page.request.get(`/api/admin/files/${fileId}`, { headers: { range: "bytes=0-4" } });
  expect(ranged.status()).toBe(206);
  expect(cspValues(ranged.headersArray())).toEqual([FILE_CSP]);
  expect((await ranged.body()).toString()).toBe("%PDF-");
});

test("파일 경로 밖의 /api 응답은 proxy의 고정 정책 하나를, 파일 경로의 오류 응답은 앱이 붙인 같은 정책 하나를 받는다", async ({ page }) => {
  const health = await page.request.get("/api/health");
  expect(health.status()).toBe(200);
  expect(cspValues(health.headersArray()), "proxy가 붙인다").toEqual([API_CSP]);
  const unauthenticated = await page.request.get("/api/admin/files/00000000-0000-4000-8000-000000000000");
  expect(unauthenticated.status()).toBe(401); // 무세션. 파일 경로는 proxy를 거치지 않으므로 errorResponse가 붙인 값이다
  expect(cspValues(unauthenticated.headersArray())).toEqual([API_CSP]);

  // 라우트가 아직 없는 파일 경로(문항 그림·자료 첨부 업로드)는 proxy가 잡으므로 앱의 404 HTML에도 CSP가 하나 붙는다.
  const id = "00000000-0000-4000-8000-000000000000";
  for (const path of [`/api/admin/courses/${id}/problem-images`, `/api/admin/courses/${id}/materials/${id}/files`, `/api/courses/${id}/problems/${id}/images/${id}`]) {
    const missing = await page.request.get(path);
    expect(missing.status(), path).toBe(404);
    expect(cspValues(missing.headersArray()), path).toEqual([API_CSP]);
  }
});
