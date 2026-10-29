import { generateCode, hashCode } from "@/modules/auth/code";
import { createTestDb } from "../../db/helpers";
import { startTestDb } from "../../support/test-db";
import { TEST_CODE_PEPPER, TEST_TOTP_ENC_KEY } from "../../support/test-secrets";

// E2E용 임시 PostgreSQL. 앱 서버(webServer)가 시작할 때 주소를 알아야 하므로 포트가 고정이다(playwright.config.ts와 같은 값).
// 앱 서버는 연결을 첫 쿼리 때 맺으므로, 서버가 먼저 떠 있어도 이 DB가 준비된 뒤에 쓰면 된다.
export const E2E_DB_PORT = Number(process.env.E2E_DB_PORT ?? 54329);

export default async function globalSetup() {
  const testDb = await startTestDb({ port: E2E_DB_PORT });
  process.env.DATABASE_URL = testDb.url; // 이후 만들어지는 테스트 워커가 상속한다

  // 학생 1명(가상 데이터). 세션은 테스트마다 새로 만든다.
  // 코드 평문은 이 테스트 프로세스의 메모리(환경변수)에만 두고 파일·DB에는 쓰지 않는다. DB에는 해시만 들어간다.
  process.env.CODE_PEPPER = TEST_CODE_PEPPER;
  process.env.TOTP_ENC_KEY = TEST_TOTP_ENC_KEY; // 교사 TOTP 시험 계정을 만들 때 쓴다(앱 서버는 playwright.config.ts의 같은 값을 쓴다)
  const code = generateCode();
  const db = createTestDb();
  try {
    const teacher = await db.teacher.create({ data: { email: "e2e-teacher@example.test", passwordHash: "x", role: "owner" } });
    const year = await db.schoolYear.create({ data: { year: 2093, startsOn: new Date("2093-03-02"), endsOn: new Date("2094-02-28") } });
    const course = await db.course.create({
      data: { schoolYearId: year.id, teacherId: teacher.id, subject: "수학", grade: 1, classNo: 1, rememberEnabled: true },
    });
    const student = await db.student.create({
      data: { courseId: course.id, number: 7, name: "시험학생", codeHash: await hashCode(code), codeIssuedAt: new Date() },
    });
    process.env.E2E_STUDENT_ID = student.id;
    process.env.E2E_STUDENT_CODE = code;
  } finally {
    await db.$disconnect();
  }

  return testDb.stop;
}
