import { generateCode, hashCode } from "@/modules/auth/code";
import { createTestDb } from "../../db/helpers";
import { TEST_CODE_PEPPER, TEST_TOTP_ENC_KEY } from "../../support/test-secrets";

// DB·앱·프록시는 scripts/e2e.ts(pnpm e2e)가 이미 띄워 두었다. 여기서는 시험 데이터만 넣는다.
// DATABASE_URL과 포트는 그 스크립트가 환경변수로 넘기고, 워커도 그대로 상속한다.
export default async function globalSetup() {
  // 학생 1명(가상 데이터). 세션은 테스트마다 새로 만든다.
  // 코드 평문은 이 테스트 프로세스의 메모리(환경변수)에만 두고 파일·DB에는 쓰지 않는다. DB에는 해시만 들어간다.
  process.env.CODE_PEPPER = TEST_CODE_PEPPER;
  process.env.TOTP_ENC_KEY = TEST_TOTP_ENC_KEY; // 교사 TOTP 시험 계정을 만들 때 쓴다(앱 서버는 scripts/e2e.ts가 같은 값을 넘긴다)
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
    // 기기 기억을 쓰지 않는 강좌(화면의 "이 강좌는 기기 기억을 쓰지 않습니다" 안내 확인용). 학생은 시험마다 support/fixtures.ts가 만든다.
    const noRememberCourse = await db.course.create({
      data: { schoolYearId: year.id, teacherId: teacher.id, subject: "수학", grade: 1, classNo: 2, rememberEnabled: false },
    });
    process.env.E2E_COURSE_ID = course.id;
    process.env.E2E_NO_REMEMBER_COURSE_ID = noRememberCourse.id;
    process.env.E2E_STUDENT_ID = student.id;
    process.env.E2E_STUDENT_CODE = code;
  } finally {
    await db.$disconnect();
  }
}
