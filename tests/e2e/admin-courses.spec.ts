import { expect, test } from "@playwright/test";
import ExcelJS from "exceljs";
import { CODE_PATTERN, allSlipCodes, expectNoCodeLeak, loginAsTeacher, slipCodeOf, slipOf, tryStudentLogin, openFromManageMenu } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, createStudent, ensureSchoolYear } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 관리자 강좌·명단 화면 E2E (이슈 #9, ADR 0007·0016). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 교사 로그인은 실제 이메일·비밀번호 흐름이고, 학생 로그인도 화면에서 코드를 쳐서 한다. 쿠키는 로그인 응답의 Set-Cookie만 쓴다.

// 슬롯 발급(Argon2id 여러 번)과 교사·학생 로그인이 이어지는 시험이라 기본 30초로는 모자란다.
test.describe.configure({ timeout: 150_000 });

const YEAR = 2092;
const READ_ONLY_YEAR = 2091;
const suffix = () => crypto.randomUUID().slice(0, 6);
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

test("강좌 생성 → 슬롯 25개 발급 → 쪽지 25장 → 인쇄 레이아웃 → 새로고침하면 코드가 사라지고 저장소에는 남지 않는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  await ensureSchoolYear(YEAR);
  const dialogs: string[] = [];
  let decline = false;
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void (decline ? dialog.dismiss() : dialog.accept());
  });
  await loginAsTeacher(page, teacher);

  // 강좌 만들기 → 목록에 나타나고 수정할 수 있다
  await page.goto("/admin/courses");
  await expect(page.getByRole("heading", { name: "강좌", level: 1 })).toBeVisible();
  const subject = `과학${suffix()}`;
  const create = page.getByRole("region", { name: "강좌 만들기" });
  await create.getByLabel("학년도").selectOption({ label: `${YEAR}학년도` });
  await create.getByLabel("과목").fill(subject);
  await create.getByLabel("학년", { exact: true }).fill("1");
  await create.getByLabel("반").fill("3");
  await create.getByRole("button", { name: "강좌 만들기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("강좌를 만들었습니다.");
  const row = page.getByRole("row", { name: new RegExp(subject) });
  await expect(row).toContainText("0명");
  // 같은 강좌를 또 만들면 서버의 409 안내가 나온다
  await create.getByLabel("과목").fill(subject);
  await create.getByRole("button", { name: "강좌 만들기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("이미 있습니다");
  // 수정
  await page.getByRole("button", { name: `${subject} 1학년 3반 수정` }).click();
  const edit = page.getByRole("form", { name: `${subject} 1학년 3반 수정` });
  await edit.getByLabel("반").fill("4");
  await edit.getByRole("button", { name: "저장" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("강좌를 고쳤습니다.");
  await expect(page.getByRole("row", { name: new RegExp(`${subject} 1학년 4반`) })).toBeVisible();

  // 명단 화면: 슬롯 25개
  await page.getByRole("link", { name: `${subject} 1학년 4반 명단` }).click();
  await page.waitForURL(/\/students$/);
  await expect(page.getByRole("heading", { name: `${subject} 1학년 4반 명단`, level: 1 })).toBeVisible();
  await expect(page.getByLabel("인원 수", { exact: true })).toHaveValue("25");
  await page.getByRole("button", { name: "코드 발급" }).click();
  await expect(page.getByTestId("code-slip")).toHaveCount(25);
  await expect(page.getByTestId("student-row")).toHaveCount(25);

  const codes = await allSlipCodes(page);
  expect(new Set(codes).size).toBe(25);
  for (const code of codes) expect(code).toMatch(CODE_PATTERN);
  await expect(slipOf(page, 7)).toContainText("7번");
  await expect(slipOf(page, 7)).toContainText("/login");
  await expect(page.getByRole("status").filter({ hasText: "새로고침하거나" })).toBeVisible(); // 이탈 경고 문구
  // 명단 표에는 코드가 없고(발급 일시뿐), 저장소·쿠키·주소에도 없다
  await expectNoCodeLeak(page, codes);
  await expect(page.getByTestId("student-row").first()).toContainText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);

  // 인쇄 미디어: 셸이 빠지고 쪽지만 A4 2열로 나온다(A4 폭 794px로 줄여서 본다)
  const original = page.viewportSize()!;
  await page.setViewportSize({ width: 794, height: 1123 });
  await expect(page.locator("header.sticky")).toBeVisible();
  await expect(page.locator('nav[aria-label="주 메뉴"]')).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("header.sticky")).toBeHidden();
  await expect(page.locator('nav[aria-label="주 메뉴"]')).toBeHidden();
  await expect(page.getByRole("heading", { name: `${subject} 1학년 4반 명단` })).toBeHidden();
  await expect(page.getByRole("button", { name: /인쇄/ })).toBeHidden();
  await expect(page.getByTestId("student-row").first()).toBeHidden();
  const first = (await slipOf(page, 1).boundingBox())!;
  const second = (await slipOf(page, 2).boundingBox())!;
  const third = (await slipOf(page, 3).boundingBox())!;
  expect(second.y).toBeCloseTo(first.y, 0); // 한 줄에 두 장
  expect(second.x).toBeGreaterThan(first.x + first.width - 2);
  expect(third.y).toBeGreaterThan(first.y + first.height - 2); // 다음 줄
  expect(first.height).toBeCloseTo(204, 0); // 54mm
  expect(first.width).toBeCloseTo(second.width, 0);
  await expect(slipOf(page, 1)).toHaveCSS("border-top-style", "dashed"); // 자르기 선
  await expect(slipOf(page, 1)).toContainText(subject);
  await expect(slipOf(page, 1)).toContainText("1번");
  await expect(slipOf(page, 1).getByTestId("slip-code")).toHaveText(codes[0]);
  expect(await page.evaluate(() => [...document.styleSheets].some((sheet) => [...sheet.cssRules].some((rule) => rule.cssText.startsWith("@page") && /A4/i.test(rule.cssText))))).toBe(true);
  await page.emulateMedia({ media: null });
  await page.setViewportSize(original);

  // 이탈 경고: 새로고침·탭 닫기는 beforeunload로, 앱 안의 메뉴 이동은 확인창으로 막는다
  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  })).toBe(true);
  decline = true;
  // 화면 안의 "강좌 목록" 링크도 띠의 메뉴와 같은 확인을 거친다(터치 영역 44px 이상)
  const backLink = page.getByRole("link", { name: "강좌 목록" });
  expect((await backLink.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await backLink.click();
  await expect.poll(() => dialogs.filter((d) => d === "confirm").length).toBe(1);
  await expect(page).toHaveURL(/\/students$/);
  await expect(page.getByTestId("code-slip")).toHaveCount(25);
  await openFromManageMenu(page, "강좌");
  await expect.poll(() => dialogs.filter((d) => d === "confirm").length).toBe(2);
  await expect(page).toHaveURL(/\/students$/);
  await expect(page.getByTestId("code-slip")).toHaveCount(25);
  decline = false;

  // 새로고침하면 코드가 사라진다. 명단(이름·발급 일시)은 그대로다
  await page.reload();
  await expect(page.getByTestId("student-row")).toHaveCount(25);
  await expect(page.getByTestId("code-slip")).toHaveCount(0);
  expect(await page.content()).not.toContain(codes[0]);
  for (const code of codes.slice(0, 3)) expect(await page.content()).not.toContain(code);
  // 새로고침 뒤에는 떠나도 묻지 않는다
  dialogs.length = 0;
  await openFromManageMenu(page, "강좌");
  await page.waitForURL(/\/admin\/courses$/);
  expect(dialogs).not.toContain("confirm");
});

test("개학 첫 주: 슬롯 발급 → 명단 붙여넣기로 이름 매칭(코드 불변) → 같은 코드로 로그인, 재발급·비활성화·강좌 이동", async ({ page, browser, baseURL }, testInfo) => {
  test.setTimeout(300_000); // 교사 로그인 1번 + 학생 로그인 9번(Argon2id)과 재발급·명단 반영이 이어진다. 부하가 큰 PC의 WebKit에서는 150초를 넘긴 적이 있다.
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const subject = `수학${suffix()}`;
  const course = await createCourseFor(teacher.id, yearId, { subject, classNo: 1 });
  const other = await createCourseFor(teacher.id, yearId, { subject: `${subject}B`, classNo: 2 });
  page.on("dialog", (dialog) => void dialog.accept());
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);

  // 1) 슬롯 10개
  await page.getByLabel("인원 수", { exact: true }).fill("10");
  await page.getByRole("button", { name: "코드 발급" }).click();
  await expect(page.getByTestId("code-slip")).toHaveCount(10);
  const codeOf1 = await slipCodeOf(page, 1);
  const codeOf2 = await slipCodeOf(page, 2);
  const codeOf3 = await slipCodeOf(page, 3);
  const codeOf4 = await slipCodeOf(page, 4);
  await expect(slipOf(page, 1)).not.toContainText("김하늘"); // 아직 이름이 없다

  // 2) 이름 붙이기: 미리보기에서 오류를 보고, 고친 뒤 확정한다. 10번은 명단에 없고 11번은 새로 생긴다.
  const paste = page.getByLabel(/붙여넣기/);
  await paste.fill("번호\t이름\n1\t김하늘\n2\t이도윤\n3\t박서연\n4\t최지우\n5\t정민준\n6\t강하준\n7\t윤서아\n8\t임도현\n9\t한지민\nx\t오류줄");
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "고쳐야 할 줄" })).toContainText("11줄");
  await expect(page.getByRole("button", { name: "이 명단으로 확정" })).toBeDisabled();
  await paste.fill("번호\t이름\n1\t김하늘\n2\t이도윤\n3\t박서연\n4\t최지우\n5\t정민준\n6\t강하준\n7\t윤서아\n8\t임도현\n9\t한지민\n11\t오세훈");
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByTestId("roster-summary")).toHaveText("새 번호 1명 · 이름 붙임 9명 · 이름 변경 0명 · 변경 없음 0명 · 명단에 없는 번호 1개");
  // 번호만 있는 빈 자리에 이름을 붙이는 것은 경고도 추가 확인도 없다(이슈 192)
  await expect(page.getByText("이미 있는 학생의 이름이 바뀝니다")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByText("명단에 없는 번호 (보고만 합니다")).toBeVisible();
  await page.getByRole("button", { name: "이 명단으로 확정" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("명단을 반영했습니다");
  await expect(page.getByRole("row", { name: /^1 김하늘 활성/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /^10 \(이름 없음\)/ })).toBeVisible(); // 자동으로 지우거나 비활성화하지 않는다
  await expect(page.getByTestId("student-row")).toHaveCount(11);
  // 쪽지: 슬롯 쪽지에 이름이 붙고, 새 번호 11의 쪽지가 늘어난다. 기존 번호의 코드는 그대로다.
  await expect(page.getByTestId("code-slip")).toHaveCount(11);
  await expect(slipOf(page, 1)).toContainText("김하늘");
  expect(await slipCodeOf(page, 1)).toBe(codeOf1);
  expect(await slipCodeOf(page, 2)).toBe(codeOf2);

  // 3) 슬롯 때 받은 코드로 이름이 붙은 뒤에도 로그인된다
  const login1 = await tryStudentLogin(browser, baseURL!, codeOf1, testInfo);
  expect(login1.ok).toBe(true);
  await expect(login1.page.getByText("1번 김하늘")).toBeVisible();
  await login1.close();
  const login11 = await tryStudentLogin(browser, baseURL!, await slipCodeOf(page, 11), testInfo);
  expect(login11.ok).toBe(true);
  await login11.close();

  // 4) xlsx 파일로도 올린다(12·13번 새로 추가)
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("명단");
  sheet.addRow(["번호", "이름"]);
  sheet.addRow([12, "송민재"]);
  sheet.addRow([13, "배수빈"]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  await page.getByLabel(/엑셀 파일/).setInputFiles({ name: "명단.xlsx", mimeType: XLSX_TYPE, buffer });
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByTestId("roster-summary")).toContainText("새 번호 2명");
  await page.getByRole("button", { name: "이 명단으로 확정" }).click();
  await expect(page.getByTestId("student-row")).toHaveCount(13);
  await expect(page.getByTestId("code-slip")).toHaveCount(13);

  // 5) 재발급: 취소하면 그대로, 확인하면 구 코드는 막히고 새 코드만 된다
  await page.getByRole("button", { name: "2번 재발급", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "2번 코드를 재발급할까요?" })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toBeHidden();
  expect(await slipCodeOf(page, 2)).toBe(codeOf2);
  await page.getByRole("button", { name: "2번 재발급", exact: true }).click();
  await dialog.getByRole("button", { name: "재발급" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("2번의 코드를 재발급했습니다");
  const newCodeOf2 = await slipCodeOf(page, 2);
  expect(newCodeOf2).not.toBe(codeOf2);
  const oldLogin = await tryStudentLogin(browser, baseURL!, codeOf2, testInfo);
  expect(oldLogin.ok).toBe(false);
  await oldLogin.close();
  const newLogin = await tryStudentLogin(browser, baseURL!, newCodeOf2, testInfo);
  expect(newLogin.ok).toBe(true);
  await newLogin.close();

  // 6) 상태 변경: 비활성화하면 로그인할 수 없고, 다시 활성화하면 같은 코드로 된다
  await page.getByRole("button", { name: "3번 비활성화", exact: true }).click();
  await dialog.getByRole("button", { name: "비활성화" }).click();
  await expect(page.getByRole("row", { name: /^3 박서연 비활성/ })).toBeVisible();
  const blocked = await tryStudentLogin(browser, baseURL!, codeOf3, testInfo);
  expect(blocked.ok).toBe(false);
  await blocked.close();
  await page.getByRole("button", { name: "3번 활성화", exact: true }).click();
  await expect(page.getByRole("row", { name: /^3 박서연 활성/ })).toBeVisible();
  const back = await tryStudentLogin(browser, baseURL!, codeOf3, testInfo);
  expect(back.ok).toBe(true);
  await back.close();

  // 7) 강좌 이동: 내 다른 강좌로만. 코드는 그대로이고 이동한 강좌의 명단에 나타난다
  await addStudentsTo(other.id, [4]);
  await page.getByRole("button", { name: "4번 강좌 이동", exact: true }).click();
  await expect(dialog.getByLabel(/옮길 강좌/)).toContainText(`${subject}B`);
  await expect(dialog.getByLabel(/옮길 강좌/).locator("option")).toHaveCount(1); // 내 강좌 중 이 강좌 말고 하나뿐
  // 옮길 반에 4번이 있으면 알리고 빈 번호를 넣어 둔다(이슈 192). 겹치는 번호로는 옮길 수 없다.
  const number = dialog.getByLabel("옮길 반에서의 번호");
  await expect(number).toHaveValue("1");
  await expect(dialog.getByRole("status")).toContainText("4번은 옮길 반에 이미 있어");
  await number.fill("4");
  await expect(dialog.getByRole("status")).toContainText("빈 번호는 1번입니다");
  await expect(dialog.getByRole("button", { name: "옮기기" })).toBeDisabled();
  await number.fill("1");
  await dialog.getByRole("button", { name: "옮기기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("새 번호는 1번입니다");
  await expect(page.getByRole("row", { name: /^4 최지우/ })).toHaveCount(0);
  await expect(slipOf(page, 4)).toHaveCount(0);
  const moved = await tryStudentLogin(browser, baseURL!, codeOf4, testInfo);
  expect(moved.ok).toBe(true);
  await expect(moved.page).toHaveURL(new RegExp(`/courses/${other.id}$`));
  await moved.close();
  await page.goto(`/admin/courses/${other.id}/students`);
  await expect(page.getByRole("row", { name: /^1 최지우/ })).toBeVisible();

  // 학생 하드 삭제는 어디에도 없다
  await expect(page.getByRole("button", { name: /삭제/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /삭제/ })).toHaveCount(0);
});

test("읽기 전용 학년도: 생성·이름 변경·명단 반영·이동은 막고, 비활성화·코드 재발급·자동 로그인 끄기는 된다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(READ_ONLY_YEAR, true);
  const course = await createCourseFor(teacher.id, yearId, { classNo: 1, rememberEnabled: true });
  const other = await createCourseFor(teacher.id, yearId, { classNo: 2 }); // 이동 대상도 읽기 전용 학년도라 목록에 없다. 자동 로그인은 이미 꺼져 있다.
  const [s1, s2] = await addStudentsTo(course.id, [1, 2]);
  page.on("dialog", (dialog) => void dialog.accept());
  await loginAsTeacher(page, teacher);

  await page.goto("/admin/courses");
  await expect(page.getByRole("region", { name: `${READ_ONLY_YEAR}학년도` }).getByText("읽기 전용")).toBeVisible();
  await expect(page.getByRole("button", { name: `${course.subject} 1학년 1반 수정` })).toBeDisabled();
  // 자동 로그인 끄기는 접근을 끊는 작업이라 읽기 전용에서도 된다. 이미 꺼진 강좌에는 버튼이 없다. 켜기·다른 필드는 서버가 409.
  const courseRow = page.getByRole("row", { name: new RegExp(`${course.subject} 1학년 1반`) });
  await expect(courseRow.getByRole("cell", { name: "허용", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: `${other.subject} 1학년 2반 자동 로그인 끄기` })).toHaveCount(0);
  expect((await pageFetch(page, `/api/admin/courses/${course.id}`, { method: "PATCH", body: { rememberEnabled: true } })).status).toBe(409);
  expect((await pageFetch(page, `/api/admin/courses/${course.id}`, { method: "PATCH", body: { subject: "고침" } })).status).toBe(409);
  expect((await pageFetch(page, `/api/admin/courses/${course.id}`, { method: "PATCH", body: { rememberEnabled: false, subject: "고침" } })).status).toBe(409);
  const turnOff = page.getByRole("button", { name: `${course.subject} 1학년 1반 자동 로그인 끄기` });
  await turnOff.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `${course.subject} 1학년 1반의 자동 로그인을 끌까요?` })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(courseRow.getByRole("cell", { name: "허용", exact: true })).toBeVisible();
  await turnOff.click();
  await dialog.getByRole("button", { name: "자동 로그인 끄기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText(`${course.subject} 1학년 1반의 자동 로그인을 껐습니다.`);
  await expect(courseRow.getByRole("cell", { name: "허용 안 함", exact: true })).toBeVisible();
  await expect(turnOff).toHaveCount(0);
  // 학년도 목록에서 쓸 수 있는 연도만 강좌 생성에 고를 수 있다
  await expect(page.getByRole("region", { name: "강좌 만들기" }).getByLabel("학년도").locator("option", { hasText: `${READ_ONLY_YEAR}학년도` })).toHaveCount(0);

  await page.goto(`/admin/courses/${course.id}/students`);
  await expect(page.getByText("읽기 전용 학년도입니다. 비활성화와 코드 재발급만 할 수 있습니다.")).toBeVisible();
  await expect(page.getByRole("button", { name: "코드 발급" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "미리보기" })).toBeDisabled();
  await expect(page.getByLabel(/붙여넣기/)).toBeDisabled();
  await expect(page.getByRole("button", { name: "1번 강좌 이동", exact: true })).toBeDisabled();
  // 서버도 같은 규칙이다(화면을 우회해도 409)
  const blocked = await pageFetch(page, `/api/admin/courses/${course.id}/students/slots`, { method: "POST", body: { count: 5 } });
  expect(blocked.status).toBe(409);

  // 재발급은 된다(코드가 유출됐을 때 끊을 수단)
  await page.getByRole("button", { name: "1번 재발급", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "재발급" }).click();
  await expect(page.getByTestId("code-slip")).toHaveCount(1);
  const fresh = await slipCodeOf(page, 1);
  expect(fresh).not.toBe(s1.code);
  expect((await tryStudentLogin(browser, baseURL!, s1.code, testInfo).then(async (r) => (await r.close(), r.ok)))).toBe(false);
  expect((await tryStudentLogin(browser, baseURL!, fresh, testInfo).then(async (r) => (await r.close(), r.ok)))).toBe(true);

  // 비활성화는 된다. 다시 활성화하는 것은 막힌다.
  await page.getByRole("button", { name: "2번 비활성화", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "비활성화" }).click();
  await expect(page.getByRole("row", { name: /^2 학생2 비활성/ })).toBeVisible();
  expect((await tryStudentLogin(browser, baseURL!, s2.code, testInfo).then(async (r) => (await r.close(), r.ok)))).toBe(false);
  await expect(page.getByRole("button", { name: "2번 활성화", exact: true })).toBeDisabled();
});

test("교사 B에게는 교사 A의 강좌가 목록에 없고, A의 강좌 주소를 직접 열면 로그인이 아닌 403 화면이 나온다", async ({ page }) => {
  const teacherA = await createTeacherAccount("active");
  const teacherB = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const marker = suffix();
  const courseA = await createCourseFor(teacherA.id, yearId, { subject: `A전용${marker}` });
  await createCourseFor(teacherB.id, yearId, { subject: `B전용${marker}` });
  const [studentA] = await addStudentsTo(courseA.id, [1]);

  await loginAsTeacher(page, teacherB);
  await page.goto("/admin/courses");
  await expect(page.getByRole("row", { name: new RegExp(`B전용${marker}`) })).toBeVisible();
  await expect(page.getByText(`A전용${marker}`)).toHaveCount(0);

  for (const id of [courseA.id, crypto.randomUUID(), "not-a-uuid"]) {
    const response = await page.goto(`/admin/courses/${id}/students`);
    expect(response!.status()).toBe(403);
    await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/admin/courses/${id}/students`); // 로그인 화면으로 보내지 않는다
    // 있는 강좌든 없는 강좌든 같은 화면이고, A의 강좌·학생 정보는 하나도 보이지 않는다
    const text = await page.locator("body").innerText();
    expect(text).not.toContain(`A전용${marker}`);
    expect(text).not.toContain(studentA.name);
  }
  // 셸은 그대로 있고 내 강좌로 돌아갈 수 있다
  await page.getByRole("link", { name: "내 강좌로 가기" }).click();
  await page.waitForURL(/\/admin\/courses$/);

  // API도 같다
  expect((await pageFetch(page, `/api/admin/courses/${courseA.id}/students`)).status).toBe(403);
  expect((await pageFetch(page, `/api/admin/courses/${courseA.id}/login-lock`)).status).toBe(403);
  expect((await pageFetch(page, `/api/admin/courses/${courseA.id}/login-lock/release`, { method: "POST" })).status).toBe(403);
});

test("학생 세션으로 관리자 화면을 열면 교사 로그인으로 간다", async ({ page }) => {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(/\/courses\//);

  for (const path of ["/admin", "/admin/courses", `/admin/courses/${student.courseId}/students`, "/admin/teachers"]) {
    await page.goto(path);
    await page.waitForURL(/\/admin\/login$/);
  }
});

test("owner는 학년도를 만들고 읽기 전용으로 바꾸고 풀 수 있다(둘 다 확인 대화상자를 거친다)", async ({ page }, testInfo) => {
  const owner = await createTeacherAccount("active", "owner");
  // 두 뷰포트 프로젝트가 병렬로 돌므로 프로젝트마다 다른 대역의 연도를 쓴다
  const year = (testInfo.project.name === "ipad" ? 2040 : 2060) + Math.floor(Math.random() * 20);
  await loginAsTeacher(page, owner);
  await page.goto("/admin/courses");

  const form = page.getByRole("region", { name: "학년도 만들기 (관리 교사)" });
  await form.getByLabel("학년도").fill(String(year));
  await form.getByLabel("시작일").fill(`${year}-03-02`);
  await form.getByLabel("종료일").fill(`${year + 1}-02-28`);
  await form.getByRole("button", { name: "학년도 만들기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("학년도를 만들었습니다.");
  const section = page.getByRole("region", { name: `${year}학년도`, exact: true });
  await expect(section).toBeVisible();
  await expect(section.getByText("읽기 전용", { exact: true })).toHaveCount(0);
  // 같은 학년도를 또 만들면 서버의 409 안내가 나온다
  await form.getByLabel("학년도").fill(String(year));
  await form.getByLabel("시작일").fill(`${year}-03-02`);
  await form.getByLabel("종료일").fill(`${year + 1}-02-28`);
  await form.getByRole("button", { name: "학년도 만들기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("이미 있는");

  // 읽기 전용으로 바꾸기: 취소하면 그대로, 확인하면 바뀐다. 읽기 전용 학년도에는 강좌를 만들 수 없다.
  const dialog = page.getByRole("dialog");
  await section.getByRole("button", { name: `${year}학년도 읽기 전용으로 바꾸기` }).click();
  await expect(dialog.getByRole("heading", { name: `${year}학년도를 읽기 전용으로 바꿀까요?` })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(section.getByText("읽기 전용", { exact: true })).toHaveCount(0);
  await section.getByRole("button", { name: `${year}학년도 읽기 전용으로 바꾸기` }).click();
  await dialog.getByRole("button", { name: "읽기 전용으로 바꾸기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText(`${year}학년도를 읽기 전용으로 바꿨습니다.`);
  await expect(section.getByText("읽기 전용", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "강좌 만들기" }).getByLabel("학년도").locator("option", { hasText: `${year}학년도` })).toHaveCount(0);

  // 풀기도 확인을 거친다. 닫은 뒤 초점이 문서 처음(body)으로 날아가지 않는다(누른 버튼이 쓸 수 없으면 결과 문구로 간다).
  await section.getByRole("button", { name: `${year}학년도 읽기 전용 풀기` }).click();
  await expect(dialog.getByRole("heading", { name: `${year}학년도의 읽기 전용을 풀까요?` })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(section.getByText("읽기 전용", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: `${year}학년도 읽기 전용 풀기` }).click();
  await dialog.getByRole("button", { name: "읽기 전용 풀기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText(`${year}학년도의 읽기 전용을 풀었습니다.`);
  await expect(section.getByText("읽기 전용", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "강좌 만들기" }).getByLabel("학년도").locator("option", { hasText: `${year}학년도` })).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
});

test("명단 올리기: 이미 있는 학생(비활성 포함)의 이름이 바뀌면 경고하고 확인을 받아야 확정된다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacher.id, yearId, { subject: `국어${suffix()}`, classNo: 1 });
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);
  const paste = page.getByLabel(/붙여넣기/);
  const preview = page.getByRole("button", { name: "미리보기" });
  const apply = page.getByRole("button", { name: "이 명단으로 확정" });
  page.on("dialog", (dialog) => void dialog.accept());

  await paste.fill("1\t김하늘\n2\t이도윤");
  await preview.click();
  await apply.click();
  await expect(page.getByTestId("student-row")).toHaveCount(2);
  await page.getByRole("button", { name: "2번 비활성화", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "비활성화" }).click();
  await expect(page.getByRole("row", { name: /^2 이도윤 비활성/ })).toBeVisible();

  await paste.fill("1\t전학생\n2\t새학생");
  await preview.click();
  const warning = page.getByRole("alert").filter({ hasText: "이미 있는 학생의 이름이 바뀝니다" });
  await expect(warning).toContainText("기록과 코드는 이전 학생의 것이 그대로 남습니다");
  const changedTable = page.getByRole("table", { name: "이름이 바뀌는 학생" });
  await expect(changedTable.getByRole("row", { name: /^1 김하늘 전학생/ })).not.toContainText("비활성");
  await expect(changedTable.getByRole("row", { name: /^2 이도윤.*새학생/ })).toContainText("비활성");
  const confirm = page.getByRole("checkbox", { name: /이름이 바뀌는 것이 맞습니다/ });
  await expect(apply).toBeDisabled();
  await confirm.check();
  await expect(apply).toBeEnabled();
  // 다시 미리보기하면 확인도 다시 받는다
  await preview.click();
  await expect(confirm).not.toBeChecked();
  await expect(apply).toBeDisabled();
  // 체크한 뒤 입력을 바꾸면 처음부터: 번호를 맞바꿔도 경고한다
  await confirm.check();
  await paste.fill("1\t이도윤\n2\t김하늘");
  await expect(confirm).toHaveCount(0);
  await preview.click();
  await expect(changedTable.getByRole("row", { name: /^1 김하늘 이도윤/ })).toBeVisible();
  await expect(changedTable.getByRole("row", { name: /^2 이도윤.*김하늘/ })).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(apply).toBeDisabled();
  // 고칠 줄이 있으면 확인 상자를 내지 않는다
  await paste.fill("1\t전학생\nx\t오류줄");
  await preview.click();
  await expect(warning).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await paste.fill("1\t전학생\n2\t새학생");
  await preview.click();
  await confirm.check();
  await apply.click();
  await expect(page.getByTestId("panel-message")).toContainText("이름 붙임 0명 · 이름 변경 2명");
  await expect(page.getByTestId("panel-message")).not.toContainText("미리보기에 없던");
  await expect(page.getByRole("row", { name: /^2 새학생 비활성/ })).toBeVisible();
});

test("명단 올리기: 빈 비활성 번호 안내, 미리보기 뒤에 생긴 이름 변경은 확정 뒤에 알린다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacher.id, yearId, { subject: `영어${suffix()}`, classNo: 1 });
  await loginAsTeacher(page, teacher);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(`/admin/courses/${course.id}/students`);
  await page.getByLabel("인원 수", { exact: true }).fill("1");
  await page.getByRole("button", { name: "코드 발급" }).click();
  await page.getByRole("button", { name: "1번 비활성화", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "비활성화" }).click();
  await expect(page.getByRole("row", { name: /^1 \(이름 없음\) 비활성/ })).toBeVisible();

  await page.getByLabel(/붙여넣기/).fill("1\t김하늘\n3\t박서연");
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByText("비활성 번호는 로그인할 수 없습니다. 활성화하거나 다른 번호를 쓰세요.")).toBeVisible();
  await expect(page.getByTestId("roster-summary")).toContainText("새 번호 1명");
  // 그사이 3번에 다른 학생이 생겼다(다른 탭에서 옮겨 온 경우)
  await addStudentsTo(course.id, [3]);
  await page.getByRole("button", { name: "이 명단으로 확정" }).click();
  const message = page.getByTestId("panel-message");
  await expect(message).toContainText("이름 붙임 1명 · 이름 변경 1명");
  await expect(message).toContainText("미리보기에 없던 이름 변경이 있습니다: 3번(이전 이름 학생3)");
  await expect(message).toHaveAttribute("role", "alert");
});

test("반 이동: 그 사이 번호가 차면 번호를 말없이 바꾸지 않고 알리며, 옮길 반의 명단을 못 읽으면 옮길 수 없다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const subject = `수학${suffix()}`;
  const course = await createCourseFor(teacher.id, yearId, { subject, classNo: 1 });
  const other = await createCourseFor(teacher.id, yearId, { subject: `${subject}B`, classNo: 2 });
  await addStudentsTo(course.id, [4]);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);
  const dialog = page.getByRole("dialog");
  const number = dialog.getByLabel("옮길 반에서의 번호");
  const status = dialog.getByRole("status");
  const confirm = dialog.getByRole("button", { name: "옮기기" });
  const open = () => page.getByRole("button", { name: "4번 강좌 이동", exact: true }).click();

  const roster = `**/api/admin/courses/${other.id}/students`;
  await page.route(roster, (route) => route.fulfill({ status: 500, json: { error: { code: "x", message: "x" } } }));
  await open();
  await expect(status).toContainText("명단을 불러오지 못했습니다");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("button", { name: "취소" }).click();
  await page.unroute(roster);

  // 제안 번호를 그대로 눌렀는데 그 사이에 찼다
  await open();
  await expect(dialog).toContainText("새 강좌에서 볼 수 없습니다");
  await expect(dialog).toContainText("「저장됨」을 확인하세요");
  await expect(number).toHaveValue("4");
  await addStudentsTo(other.id, [4]);
  await confirm.click();
  await expect(status).toContainText("그 사이 4번이 찼습니다. 빈 번호는 1번입니다");
  await expect(number).toHaveValue("4");
  await expect(confirm).toBeDisabled();

  // 직접 넣은 번호가 그 사이에 찼다
  await number.fill("7");
  await addStudentsTo(other.id, [7]);
  await confirm.click();
  await expect(status).toContainText("7번은 옮길 반에 이미 있습니다(비활성 학생 포함). 빈 번호는 1번입니다");
  await expect(number).toHaveValue("7");
  await expect(confirm).toBeDisabled();
});

test("강좌 목록을 다시 읽지 못하면 띠(레이아웃)도 다시 읽지 않고 화면을 그대로 둔다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  await ensureSchoolYear(YEAR);
  await loginAsTeacher(page, teacher);
  await page.goto("/admin/courses");
  let refreshes = 0;
  page.on("request", (request) => {
    const headers = request.headers();
    // router.refresh()의 요청. 링크를 미리 가져오는 요청은 뺀다.
    if (new URL(request.url()).pathname === "/admin/courses" && headers.rsc === "1" && !headers["next-router-prefetch"] && !headers["next-router-segment-prefetch"]) refreshes += 1;
  });
  const form = page.getByRole("region", { name: "강좌 만들기" });
  const create = async (subject: string) => {
    await form.getByLabel("과목").fill(subject);
    await form.getByRole("button", { name: "강좌 만들기" }).click();
    await expect(form.getByLabel("과목")).toHaveValue("");
    await expect(form.getByRole("button", { name: "강좌 만들기" })).toBeEnabled();
  };
  await create(`성공${suffix()}`);
  await expect.poll(() => refreshes, { message: "성공하면 다시 읽는다(시험이 비지 않게)" }).toBe(1);

  await page.route("**/api/admin/courses", (route) => (route.request().method() === "GET" ? route.fulfill({ status: 500, body: "" }) : route.continue()));
  await create(`실패${suffix()}`);
  await page.waitForTimeout(1000);
  expect(refreshes).toBe(1);
});
