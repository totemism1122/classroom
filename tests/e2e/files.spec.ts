import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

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
    const material = await db.material.create({ data: { courseId: course.id, category: "document", title: "큰 자료", published: true } });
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

  // 파일 경로는 모두 라우트가 있다(문항 그림·자료 첨부 포함). 각 경로의 CSP는 tests/e2e/admin-materials.spec.ts와 아래 문항 그림 시험이 본다.
});

// 이슈 #51: 문항 그림 업로드·교사 읽기·학생 읽기 경로도 proxy matcher에서 빠져 있다. 실제 proxy를 거쳐도 성공·오류 응답의 CSP가 각각 정확히 하나여야 한다.
test("문항 그림 업로드·읽기 경로: 성공·오류 응답 모두 CSP가 하나다(그림 응답은 sandbox, 나머지는 API 정책)", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2093));
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;
  const png = readFileSync(join(import.meta.dirname, "..", "fixtures", "files", "sample.png"));

  const upload = await page.request.post(`/api/admin/courses/${course.id}/problem-images?name=${encodeURIComponent("그림.png")}`, {
    data: png,
    headers: { "content-type": "application/octet-stream", origin },
  });
  expect(upload.status(), await upload.text()).toBe(201);
  expect(cspValues(upload.headersArray()), "업로드 성공 응답").toEqual([API_CSP]);
  const { blobId, markdown } = (await upload.json()) as { blobId: string; markdown: string };
  expect(markdown).toBe(`![그림](blob:${blobId})`);

  const rejected = await page.request.post(`/api/admin/courses/${course.id}/problem-images?name=a.pdf`, { data: "%PDF-", headers: { origin } });
  expect(rejected.status()).toBe(415);
  expect(cspValues(rejected.headersArray()), "업로드 오류 응답").toEqual([API_CSP]);

  const unit = (await (await page.request.post(`/api/admin/courses/${course.id}/units`, { data: { chapter: "1", section: "1-1", title: "단원" }, headers: { origin } })).json()) as { unit: { id: string } };
  const created = await page.request.post(`/api/admin/courses/${course.id}/units/${unit.unit.id}/problems`, {
    data: { difficulty: "low", bodyMd: markdown, published: true },
    headers: { origin },
  });
  expect(created.status(), await created.text()).toBe(201);
  const problemId = ((await created.json()) as { problem: { id: string } }).problem.id;

  const read = await page.request.get(`/api/admin/problems/${problemId}/images/${blobId}`);
  expect(read.status()).toBe(200);
  expect(cspValues(read.headersArray()), "교사 그림 응답").toEqual([FILE_CSP]);
  expect(read.headers()["content-type"]).toBe("image/png");
  expect(read.headers()["x-content-type-options"]).toBe("nosniff");
  const missing = await page.request.get(`/api/admin/problems/${problemId}/images/00000000-0000-4000-8000-000000000000`);
  expect(missing.status()).toBe(404);
  expect(cspValues(missing.headersArray()), "교사 그림 오류 응답").toEqual([API_CSP]);

  // 편집기 미리보기 그림(#52): 업로드와 같은 경로의 GET `?blob=`. proxy를 거치지 않으므로 성공은 sandbox 정책, 오류는 API 정책 하나다.
  const preview = await page.request.get(`/api/admin/courses/${course.id}/problem-images?blob=${blobId}`);
  expect(preview.status()).toBe(200);
  expect(cspValues(preview.headersArray()), "미리보기 그림 응답").toEqual([FILE_CSP]);
  expect(preview.headers()["content-type"]).toBe("image/png");
  expect(preview.headers()["x-content-type-options"]).toBe("nosniff");
  for (const query of ["?blob=00000000-0000-4000-8000-000000000000", "?blob=not-a-uuid", ""]) {
    const previewMissing = await page.request.get(`/api/admin/courses/${course.id}/problem-images${query}`);
    expect(previewMissing.status(), query).toBe(404);
    expect(cspValues(previewMissing.headersArray()), `미리보기 그림 오류 응답 ${query}`).toEqual([API_CSP]);
  }

  // 학생 경로: 교사 세션으로는 403, 로그아웃(쿠키 없음)하면 401. 둘 다 앱이 붙인 정책 하나.
  const asTeacher = await page.request.get(`/api/courses/${course.id}/problems/${problemId}/images/${blobId}`);
  expect(asTeacher.status()).toBe(403);
  expect(cspValues(asTeacher.headersArray())).toEqual([API_CSP]);
  await page.context().clearCookies();
  const anonymous = await page.request.get(`/api/courses/${course.id}/problems/${problemId}/images/${blobId}`);
  expect(anonymous.status()).toBe(401);
  expect(cspValues(anonymous.headersArray())).toEqual([API_CSP]);

  // 학생 성공 경로(#54): 내 강좌의 공개 문항 그림은 200이고 CSP는 파일용 sandbox 정책 하나다(학생 화면은 이 응답을 fetch로 받아 canvas에 그린다).
  const [student] = await addStudentsTo(course.id, [5]);
  const login = await page.request.post("/api/auth/student", { data: { code: student.code }, headers: { origin } });
  expect(login.status(), await login.text()).toBe(200);
  const asStudent = await page.request.get(`/api/courses/${course.id}/problems/${problemId}/images/${blobId}`);
  expect(asStudent.status()).toBe(200);
  expect(cspValues(asStudent.headersArray()), "학생 그림 응답").toEqual([FILE_CSP]);
  expect(asStudent.headers()["content-type"]).toBe("image/png");
  expect(asStudent.headers()["x-content-type-options"]).toBe("nosniff");
});
