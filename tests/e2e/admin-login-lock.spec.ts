import { expect, test } from "@playwright/test";
import { loginAsTeacher, postFromIp } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 로그인 IP 잠금 확인·해제 E2E (이슈 #9, ADR 0012·0016).
// 시험은 자기만의 접속 IP를 쓴다: 프록시가 x-e2e-client-ip 헤더를 X-Forwarded-For로 바꿔 앱에 전달한다(운영의 Caddy 자리).
// 다른 시험이 쓰는 기본 IP(프록시가 보는 로컬 주소)를 잠그지 않는다. 이 파일의 시험은 워커마다 다른 IP를 쓴다.

test.describe.configure({ timeout: 150_000 });

const UNLOCK_MAX = 3; // 교사별 해제 상한(시간당). src/modules/auth/rate-limit.ts의 UNLOCK_MAX와 같다(DB 시험이 값을 고정한다).

const octet = () => 1 + Math.floor(Math.random() * 254);
const CLIENT_IP = `198.18.${octet()}.${octet()}`; // 시험용 대역(RFC 2544)
test.use({ extraHTTPHeaders: { "x-e2e-client-ip": CLIENT_IP } });

// 틀린 형식의 코드는 해시 없이 곧바로 실패로 세어진다(ADR 0012). IP 한도(200회)까지 채운다.
async function lockIp(baseURL: string): Promise<void> {
  for (let sent = 0; sent < 200; sent += 20) {
    await Promise.all(Array.from({ length: 20 }, () => postFromIp(baseURL, "/api/auth/student", { code: "0000" }, CLIENT_IP)));
  }
}

test("학생 한 명이 일부러 IP를 잠가도 교사가 강좌 화면에서 상태를 보고 풀 수 있다", async ({ page, baseURL }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2092);
  const course = await createCourseFor(teacher.id, yearId);
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);
  const status = page.getByTestId("lock-status");
  await expect(status).toHaveText("선생님이 지금 접속한 네트워크는 잠겨 있지 않습니다.");
  await expect(page.getByRole("button", { name: "잠금 풀기" })).toBeDisabled(); // 잠기지 않았으면 풀 것이 없다

  // 잠그기: 처음 쓰는 기기(쿠키 없음)는 올바른 코드로도 막힌다
  await lockIp(baseURL!);
  const blocked = await postFromIp(baseURL!, "/api/auth/student", { code: student.code }, CLIENT_IP);
  expect(blocked.status).toBe(429);
  expect(Number(blocked.retryAfter)).toBeGreaterThan(0);

  await page.getByRole("button", { name: "다시 확인" }).click();
  await expect(status).toContainText("선생님이 지금 접속한 네트워크는 잠겨 있습니다");
  await expect(status).toContainText(/약 \d+분 남음/);

  // 확인 대화상자: 취소하면 그대로
  await page.getByRole("button", { name: "잠금 풀기" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "이 네트워크의 로그인 잠금을 풀까요?" })).toBeVisible();
  await expect(dialog).toContainText("모든 강좌의 학생");
  await dialog.getByRole("button", { name: "취소" }).click();
  expect((await postFromIp(baseURL!, "/api/auth/student", { code: student.code }, CLIENT_IP)).status).toBe(429);

  // 풀기: 같은 학생이 처음 쓰는 기기로 바로 들어갈 수 있다
  await page.getByRole("button", { name: "잠금 풀기" }).click();
  await dialog.getByRole("button", { name: "잠금 풀기" }).click();
  await expect(page.getByTestId("lock-message")).toHaveText("잠금을 풀었습니다. 학생들이 다시 로그인할 수 있습니다.");
  await expect(status).toHaveText("선생님이 지금 접속한 네트워크는 잠겨 있지 않습니다.");
  expect((await postFromIp(baseURL!, "/api/auth/student", { code: student.code }, CLIENT_IP)).status).toBe(200);

  // 교사별 해제 상한: 1시간에 3번. 다시 잠그고 두 번 더 풀면 네 번째는 429 안내가 나온다.
  for (let released = 1; released < UNLOCK_MAX; released++) {
    await lockIp(baseURL!);
    await page.getByRole("button", { name: "다시 확인" }).click();
    await expect(status).toContainText("잠겨 있습니다");
    await page.getByRole("button", { name: "잠금 풀기" }).click();
    await dialog.getByRole("button", { name: "잠금 풀기" }).click();
    await expect(status).toHaveText("선생님이 지금 접속한 네트워크는 잠겨 있지 않습니다.");
  }
  await lockIp(baseURL!);
  await page.getByRole("button", { name: "다시 확인" }).click();
  await expect(status).toContainText("잠겨 있습니다");
  await page.getByRole("button", { name: "잠금 풀기" }).click();
  await dialog.getByRole("button", { name: "잠금 풀기" }).click();
  await expect(page.getByTestId("lock-message")).toContainText("너무 자주");
  await expect(page.getByTestId("lock-message")).toContainText("분 뒤에 다시");
  await expect(status).toContainText("잠겨 있습니다"); // 풀리지 않았다
  expect((await postFromIp(baseURL!, "/api/auth/student", { code: student.code }, CLIENT_IP)).status).toBe(429);
});
