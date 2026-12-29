import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { stripMetadata } from "../../src/modules/files/strip-metadata";
import { createTestDb } from "../db/helpers";
import { exifTags, leaked, photoJpeg, photoPng, photoWebp } from "../support/photo";
import { expectSaved, holdUploads, loginStudent, openGrid, readAttachments, readEntry, saveState, seedSheetCourse, uploadAndClose } from "./support/sheets";

// 이슈 109: 이미지 셀(사진 올리기·미리보기·삭제·형식 거부). iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 120_000 });
const db = createTestDb();
test.afterAll(() => db.$disconnect());

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const photoButton = (page: Page, row: number) => page.getByRole("button", { name: new RegExp(`^${row}번째 행 사진 \\(사진 창 열기\\)`) });
const dialog = (page: Page) => page.getByTestId("photo-dialog");

function acceptDialogs(page: Page): string[] {
  const messages: string[] = [];
  page.on("dialog", (d) => {
    messages.push(d.message());
    void d.accept();
  });
  return messages;
}

/** 사진 칸에 올릴 수 있는 장수를 바꾼다(시드는 1장이다). */
async function setPhotoLimit(templateId: string, maxCount: number) {
  const template = await db.sheetTemplate.findUniqueOrThrow({ where: { id: templateId } });
  const schema = template.schemaJson as { columns: { key: string; maxCount?: number }[] };
  for (const column of schema.columns) if (column.key === "photo") column.maxCount = maxCount;
  await db.sheetTemplate.update({ where: { id: templateId }, data: { schemaJson: schema } });
}

async function openPhotos(page: Page, row = 1) {
  await photoButton(page, row).click();
  await expect(dialog(page)).toBeVisible();
}

/** 브라우저가 방향을 적용해 펼친 그림: 크기와 네 모서리의 빨강 여부. 뒤집힘(방향 2~4)까지 가려낸다. */
const oriented = (page: Page, bytes: Buffer, type: string) =>
  page.evaluate(
    async ({ data, type }) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(data)], { type }), { imageOrientation: "from-image" });
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [bitmap.width, bitmap.height];
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const [right, bottom] = [bitmap.width - 2, bitmap.height - 2];
      const corners = [[1, 1], [right, 1], [1, bottom], [right, bottom]].map(([x, y]) => (context.getImageData(x, y, 1, 1).data[0] > 128 ? "R" : "."));
      return { size: `${bitmap.width}x${bitmap.height}`, corners: corners.join("") };
    },
    { data: [...bytes], type },
  );

test("올린 사진에서 촬영 정보는 지워지고, 돌려 찍은 사진은 그대로 똑바로 보인다(ADR 0031)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  await openPhotos(page);
  await page.getByTestId("photo-pick-input").setInputFiles({ name: "세로.jpg", mimeType: "image/jpeg", buffer: photoJpeg(6) });
  const image = page.getByRole("img", { name: "사진 1" });
  // 16×8로 저장된 그림이 방향 6이라 8×16으로 보인다
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])).toEqual([8, 16]);

  const served = await (await page.request.get((await image.getAttribute("src"))!)).body();
  expect(leaked(served)).toEqual([]);
  expect(exifTags(served)).toEqual([[0x0112, 6]]);

  // 지운 결과를 이 브라우저가 펼친 모습이 지우기 전과 같은지 본다. JPEG는 어디서나 EXIF 방향대로 펼쳐져야 하고, PNG·WebP는 브라우저마다 달라 같은 브라우저의 원본이 기준이다.
  for (let orientation = 1; orientation <= 8; orientation++) {
    const expected = await oriented(page, photoJpeg(orientation), "image/jpeg");
    expect(expected.size, `방향 ${orientation}`).toBe(orientation < 5 ? "16x8" : "8x16");
    expect(await oriented(page, stripMetadata("image/jpeg", photoJpeg(orientation))!, "image/jpeg"), `JPEG 방향 ${orientation}`).toEqual(expected);
    // Linux WebKit은 PNG의 eXIf 방향을 적용하지 않는 것으로 보이고, Mac WebKit도 XMP가 든 PNG에서는 그렇다. 그래서 원본에서 XMP만 뺀 것과 비교한다.
    expect(await oriented(page, stripMetadata("image/png", photoPng(orientation))!, "image/png"), `PNG 방향 ${orientation}`).toEqual(await oriented(page, photoPng(orientation, { xmp: false }), "image/png"));
    // Chromium은 WebP의 EXIF 방향을 원본에서도 적용하지 않는다(시험 WebP는 단색이라 크기만 가려진다).
    expect(await oriented(page, stripMetadata("image/webp", photoWebp(orientation))!, "image/webp"), `WebP 방향 ${orientation}`).toEqual(await oriented(page, photoWebp(orientation), "image/webp"));
  }
});

test("서버가 바빠 거절되면 스스로 다시 보내고, 남은 사진도 고른 순서대로 올라간다. (ADR 0031)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await setPhotoLimit(seed.assessmentId, 3);

  const sent: string[] = [];
  await page.route("**/attachments?*", async (route) => {
    sent.push(new URL(route.request().url()).searchParams.get("name")!);
    if (sent.length > 2) return route.continue();
    await route.fulfill({ status: 429, json: { error: { code: "upload_busy", message: "잠시 뒤에 다시 올려 주세요." } } });
  });
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await openPhotos(page);
  await page.getByTestId("photo-pick-input").setInputFiles(["a.png", "b.png", "c.png"].map((name) => ({ name, mimeType: "image/png", buffer: fixture("sample.png") })));
  await expect(page.getByTestId("photo-progress")).toContainText("서버가 바빠 곧 다시 보냅니다");

  await dialog(page).getByRole("button", { name: "완료" }).click();

  await expect(photoButton(page, 1)).toContainText("사진 3장", { timeout: 30_000 });
  expect(sent).toEqual(["a.png", "a.png", "a.png", "b.png", "c.png"]);
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect((await readAttachments(entry.id)).map((a) => a.originalName)).toEqual(["a.png", "b.png", "c.png"]);
});

type Seed = Awaited<ReturnType<typeof seedSheetCourse>>;

/** 로그인해 이름(필수)을 채우고 저장한다. */
async function prepareEntry(page: Page, studentCode: string, seed: Seed) {
  await loginStudent(page, studentCode, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("홍길동");
  await cell(page, 2, "이름").fill("김철수");
  await expectSaved(page);
}

const UPLOADING = "사진이 아직 올라가는 중입니다. 지금 제출하면 그 사진은 빠집니다.";

test("올리는 응답이 오지 않아도 확인을 거쳐 제출할 수 있고, 늦게 도착한 사진은 서버가 막으며 그 실패를 표 화면에 알린다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const release = await holdUploads(page);
  let accept = false;
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.message());
    void (accept ? d.accept() : d.dismiss());
  });
  await prepareEntry(page, student.code, seed);
  await uploadAndClose(page, fixture("sample.png"));

  await page.getByRole("button", { name: "제출" }).click(); // 취소하면 제출하지 않는다
  await expect.poll(() => asked.length).toBe(1); // 확인창은 하나다(저장을 마친 뒤에 뜬다)
  expect(asked[0]).toContain(UPLOADING);
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("draft");

  accept = true;
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
  expect(asked).toHaveLength(2);

  expect(await release()).toBe(403);
  await expect(page.getByTestId("submit-message")).toContainText("a.png 사진을 올리지 못했습니다.");
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(JSON.stringify(entry.dataJson)).not.toContain("photo");
  expect(await readAttachments(entry.id)).toEqual([]);
});

test("올라가는 사진과 다른 탭의 글이 함께 있으면 확인창 하나에 둘 다 알리고, 저장하는 동안에는 버튼이 저장 중임을 알린다", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const writes = /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(writes, (route) => (route.request().method() === "GET" ? route.continue() : route.abort("internetdisconnected")));
  await cell(page, 1, "이름").fill("끊긴 탭의 글");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });

  const second = await context.newPage();
  await holdUploads(second);
  const asked: string[] = [];
  second.on("dialog", (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await openGrid(second, seed.courseId, "assessment", seed.assessmentId);
  await cell(second, 1, "이름").fill("홍길동");
  await cell(second, 2, "이름").fill("김철수");
  await cell(second, 1, "점수").focus();
  await expect(saveState(second)).toHaveAttribute("data-state", "elsewhere", { timeout: 20_000 });
  await uploadAndClose(second, fixture("sample.png"));

  // 저장 응답이 늦으면 확인창이 뜨기 전까지 저장 중임을 보인다
  const held: Route[] = [];
  await second.route(writes, (route) => (route.request().method() === "GET" ? route.continue() : void held.push(route)));
  await cell(second, 2, "이름").fill("김영희");
  await second.getByRole("button", { name: "제출" }).click();
  await expect(second.getByRole("button", { name: "저장하는 중…" })).toBeDisabled();
  expect(asked).toHaveLength(0);
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await second.unroute(writes);
  await held[0].continue();

  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain(UPLOADING);
  expect(asked[0]).toContain("다른 탭에 저장하지 않은 글이 있습니다.");
  await expect(second.getByRole("button", { name: "제출" })).toBeEnabled();
});

test("응답이 끝내 오지 않으면 시간 제한으로 끝나 실패를 알리고, 제출은 평소처럼 묻는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  // 150초를 기다릴 수 없어 그 시간 제한만 2초로 줄인다
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      if (this.timeout === 150_000) this.timeout = 2_000;
      return send.call(this, body);
    };
  });
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.message());
    void d.dismiss();
  });

  // 서버가 실제로 답하지 못하게 엔트리 행을 잠근다(WebKit은 Playwright가 붙잡은 요청에는 XHR 시간 제한을 걸지 않는다)
  await prepareEntry(page, student.code, seed);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  await db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM sheet_entries WHERE id = ${entry.id}::uuid FOR UPDATE`;
      await uploadAndClose(page, fixture("sample.png"));
      await expect(page.getByTestId("submit-message")).toContainText("시간이 너무 오래 걸려", { timeout: 10_000 });
    },
    { timeout: 30_000 },
  );

  await page.getByRole("button", { name: "제출" }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).not.toContain("올라가는 중");
});

test("창을 닫은 뒤 건너뛰거나 실패해 올리지 못한 사진은 모두 표 화면에 알리고, 다음 업로드가 성공하면 지운다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await setPhotoLimit(seed.assessmentId, 5);
  const release = await holdUploads(page);
  await prepareEntry(page, student.code, seed);
  const png = (name: string) => ({ name, mimeType: "image/png", buffer: fixture("sample.png") });
  const message = page.getByTestId("submit-message");

  await openPhotos(page);
  await page.getByTestId("photo-pick-input").setInputFiles([png("a.png"), { name: "x.txt", mimeType: "text/plain", buffer: Buffer.from("x") }, png("b.png"), png("c.png")]);
  await expect(page.getByTestId("photo-progress")).toBeVisible();
  await dialog(page).getByRole("button", { name: "완료" }).click();
  expect(await release()).toBe(201);
  await expect(message).toContainText("x.txt: ");
  expect(await release(500)).toBe(500);
  await expect(message).toContainText("x.txt: ");
  await expect(message).toContainText("b.png 사진을 올리지 못했습니다.");
  await expect(message).toContainText("뒤의 사진 1장은 올리지 않았습니다.");

  await openPhotos(page);
  await page.getByTestId("photo-pick-input").setInputFiles(png("d.png"));
  expect(await release()).toBe(201);
  await expect(message).toHaveCount(0);
});

test("실패 안내는 그 실패 뒤에 시작한 업로드가 성공할 때만 지운다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await setPhotoLimit(seed.assessmentId, 5);
  const release = await holdUploads(page);
  await prepareEntry(page, student.code, seed);
  const message = page.getByTestId("submit-message");

  await uploadAndClose(page, fixture("sample.png"), 2);
  await uploadAndClose(page, fixture("sample.png"), 1);
  expect(await release(500, 1)).toBe(500);
  await expect(message).toContainText("a.png 사진을 올리지 못했습니다.");
  expect(await release()).toBe(201); // 실패 전에 시작한 2번째 행
  await expect(photoButton(page, 2)).toContainText("사진 1장");
  await expectSaved(page);
  await expect(message).toContainText("a.png 사진을 올리지 못했습니다.");

  await uploadAndClose(page, fixture("sample.png"), 1);
  expect(await release()).toBe(201);
  await expect(message).toHaveCount(0);
});

test("사진 올리기 → 미리보기 → 새로고침 후 유지 → 삭제 (엔트리가 없던 학생도 올릴 수 있다)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const dialogs = acceptDialogs(page);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull(); // 저장한 적 없다
  await expect(photoButton(page, 1)).toContainText("사진 올리기");

  await openPhotos(page);
  await expect(dialog(page)).toContainText("사진 0 / 1장");
  await expect(page.getByTestId("photo-item")).toHaveCount(0);
  await page.getByTestId("photo-pick-input").setInputFiles({ name: "내 사진.png", mimeType: "image/png", buffer: fixture("sample.png") });

  await expect(page.getByTestId("photo-item")).toHaveCount(1);
  const image = page.getByRole("img", { name: "사진 1" });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect((await page.getByRole("button", { name: "사진 1 삭제" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(dialog(page)).toContainText("사진 1 / 1장");
  await expect(page.getByRole("button", { name: "사진 고르기" })).toBeDisabled(); // 최대 1장
  await expect(dialog(page)).toContainText("가득 찼습니다");
  await dialog(page).getByRole("button", { name: "완료" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(photoButton(page, 1)).toContainText("사진 1장");

  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(entry.status).toBe("draft");
  const attachments = await readAttachments(entry.id);
  expect(attachments).toHaveLength(1);
  expect(attachments[0]).toMatchObject({ columnKey: "photo", rowId: "r1", mime: "image/png", originalName: "내 사진.png" });
  expect(entry.dataJson).toEqual({ rows: [{ id: "r1", cells: { photo: [attachments[0].id] } }] });

  // 서버가 내려 주는 응답 헤더(학생 본인 요청)
  const served = await page.request.get(`/api/courses/${seed.courseId}/entries/${entry.id}/attachments/${attachments[0].id}`);
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toBe("image/png");
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");

  await page.reload();
  await expect(photoButton(page, 1)).toContainText("사진 1장");
  await openPhotos(page);
  const again = page.getByRole("img", { name: "사진 1" });
  await expect.poll(() => again.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  await page.getByRole("button", { name: "사진 1 삭제" }).click();
  expect(dialogs.some((m) => m.includes("지울까요"))).toBe(true);
  await expect(page.getByTestId("photo-item")).toHaveCount(0);
  await expect(dialog(page)).toContainText("사진 0 / 1장");
  await dialog(page).getByRole("button", { name: "완료" }).click();
  await expect(photoButton(page, 1)).toContainText("사진 올리기");
  await expectSaved(page);
  expect(await readAttachments(entry.id)).toEqual([]);
  expect((await page.request.get(`/api/courses/${seed.courseId}/entries/${entry.id}/attachments/${attachments[0].id}`)).status()).toBe(403);
});

test("형식·용량·연결 문제는 올리지 않고(또는 서버가 거부해) 이유를 보이며 아무것도 남기지 않는다", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("홍길동");
  await expectSaved(page);
  const entryId = (await readEntry(seed.assessmentId, student.id))!.id;

  await openPhotos(page);
  const input = page.getByTestId("photo-pick-input");
  const error = page.getByTestId("photo-error");

  await input.setInputFiles({ name: "IMG_0001.HEIC", mimeType: "image/heic", buffer: Buffer.from("heic") });
  await expect(error).toContainText("JPEG로 바꿔 올려 주세요");

  await input.setInputFiles({ name: "big.jpg", mimeType: "image/jpeg", buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 1) });
  await expect(error).toContainText("5MB보다 큽니다");

  await input.setInputFiles({ name: "a.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
  await expect(error).toContainText("JPEG·PNG·WebP 사진만");

  // 사진 이름·형식을 흉내 냈지만 내용이 사진이 아니면 서버가 거부한다
  await input.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("그냥 글자입니다") });
  await expect(error).toContainText("사진 파일이 아니거나 손상되었습니다");
  await input.setInputFiles({ name: "heic-as.jpg", mimeType: "image/jpeg", buffer: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(32)]) });
  await expect(error).toContainText("JPEG로 바꿔 올려 주세요");

  // 연결이 없으면 올리지 않는다
  await context.setOffline(true);
  await input.setInputFiles({ name: "a.png", mimeType: "image/png", buffer: fixture("sample.png") });
  await expect(error).toContainText("인터넷 연결 후 올릴 수 있습니다");
  await context.setOffline(false);

  expect(await readAttachments(entryId)).toEqual([]);
  await expect(page.getByTestId("photo-item")).toHaveCount(0);
  await dialog(page).getByRole("button", { name: "완료" }).click();
  await expect(photoButton(page, 1)).toContainText("사진 올리기");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved");

  // 오류 뒤에도 정상 사진은 올라간다
  await openPhotos(page);
  await input.setInputFiles({ name: "ok.jpg", mimeType: "image/jpeg", buffer: fixture("sample.jpg") });
  await expect(page.getByTestId("photo-item")).toHaveCount(1);
  await expect(error).toHaveCount(0);
  expect(await readAttachments(entryId)).toHaveLength(1);
});

test("제출한 뒤에는 사진을 보기만 한다(올리기·삭제 버튼이 없고 사진은 새로고침해도 보인다)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  acceptDialogs(page);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("홍길동");
  await cell(page, 2, "이름").fill("김철수");
  await openPhotos(page, 2);
  await page.getByTestId("photo-pick-input").setInputFiles({ name: "p.webp", mimeType: "image/webp", buffer: fixture("sample.webp") });
  await expect(page.getByTestId("photo-item")).toHaveCount(1);
  await dialog(page).getByRole("button", { name: "완료" }).click();
  await expectSaved(page);

  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
  await page.reload();
  await expect(photoButton(page, 2)).toContainText("사진 1장");
  await openPhotos(page, 2);
  await expect(page.getByTestId("photo-item")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "사진 1 삭제" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "사진 찍기" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "사진 고르기" })).toHaveCount(0);
  await expect(dialog(page)).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(entry.status).toBe("submitted");
  const [attachment] = await readAttachments(entry.id);
  // 제출 뒤 서버도 막는다
  const origin = new URL(page.url()).origin;
  const del = await page.request.delete(`/api/courses/${seed.courseId}/entries/${entry.id}/attachments/${attachment.id}`, { headers: { "x-student-id": student.id, origin } });
  expect(del.status()).toBe(403);
  expect((await del.json()).error.code).toBe("entry_locked");
  expect(await readAttachments(entry.id)).toHaveLength(1);
});

test("엔트리가 없는 학생의 업로드가 거부되면 빈 엔트리가 남지 않고, 성공하면 그때 만들어진다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await openPhotos(page);
  const input = page.getByTestId("photo-pick-input");
  await input.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("그냥 글자입니다") });
  await expect(page.getByTestId("photo-error")).toContainText("사진 파일이 아니거나 손상되었습니다");
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull(); // 서버가 형식을 거부했으므로 엔트리가 만들어지지 않았다
  await input.setInputFiles({ name: "ok.png", mimeType: "image/png", buffer: fixture("sample.png") });
  await expect(page.getByTestId("photo-item")).toHaveCount(1);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(entry.status).toBe("draft");
  expect(await readAttachments(entry.id)).toHaveLength(1);
  await dialog(page).getByRole("button", { name: "완료" }).click();
  await expectSaved(page);
  expect((await readEntry(seed.assessmentId, student.id))!.version).toBeGreaterThanOrEqual(2); // 첨부를 셀에 붙이는 저장
});

test("사진 창: 열면 초점이 창으로 옮겨져 안에 갇히고, Escape로 닫으면 사진 칸 버튼으로 돌아온다", async ({ page, browserName }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await photoButton(page, 1).click();
  await expect(dialog(page)).toBeFocused();
  if (browserName !== "webkit") {
    // WebKit(iPad의 Safari)은 기본 설정에서 Tab으로 버튼에 가지 않는다. 초점 가두기는 Tab이 버튼을 도는 브라우저에서만 본다.
    const inside = () => page.evaluate(() => !!document.activeElement?.closest('[data-testid="photo-dialog"]'));
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await inside()).toBe(true);
    }
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await inside()).toBe(true);
    }
  }
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  if (browserName !== "webkit") await expect(photoButton(page, 1)).toBeFocused(); // WebKit은 클릭한 버튼에 초점을 주지 않아 돌려줄 곳이 없다
});

// 이슈 136: 긴 글 창도 사진 창과 같이 초점이 창 안에 갇히고, Escape로 닫으면 연 버튼으로 돌아온다.
test("긴 글 창: 열면 글 상자에 초점이 가고 Tab이 창 안에서만 돌며, Escape로 닫으면 연 버튼으로 돌아온다", async ({ page, browserName }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const opener = page.getByRole("button", { name: "1번째 행 소감 (긴 글 편집창 열기)" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const editor = page.getByRole("dialog").getByRole("textbox");
  await expect(editor).toBeFocused();
  if (browserName !== "webkit") {
    // WebKit(iPad의 Safari)은 기본 설정에서 Tab으로 버튼에 가지 않아 가두기를 볼 수 없다. 초점 복귀는 키보드로 열었으므로 WebKit에서도 본다.
    const inside = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await inside()).toBe(true);
    }
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await inside()).toBe(true);
    }
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(opener).toBeFocused();
});

// 이슈 135: 가로 iPad에서 화상 키보드가 올라오면 보이는 높이가 크게 줄어든다. 창이 그 높이 안에 들어와 완료와 글자 수가 보여야 한다.
// Playwright는 화상 키보드를 흉내 낼 수 없어 뷰포트 높이를 키보드만큼 줄여 대신한다.
test("긴 글 창: 키보드로 보이는 높이가 줄어도 글자 수와 완료가 화면 안에 있다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByRole("button", { name: "1번째 행 소감 (긴 글 편집창 열기)" }).click();
  const section = page.getByRole("dialog");
  await expect(section).toBeVisible();
  await page.setViewportSize({ width: 1180, height: 300 });
  await expect(section.getByRole("button", { name: "완료" })).toBeInViewport({ ratio: 1 });
  await expect(section.getByText(/\/ \d+자/)).toBeInViewport({ ratio: 1 });
  await expect(section.getByRole("textbox")).toBeInViewport();
});
