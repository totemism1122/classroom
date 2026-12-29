import { generateCode, hashCode } from "@/modules/auth/code";
import { hashPassword } from "@/modules/auth/password";
import { createTestDb } from "../../db/helpers";

// 화면 시험이 쓰는 계정 만들기. DB·환경변수는 global-setup.ts와 scripts/e2e.ts가 준비한다.
// remember 토큰은 학생당 3개 한도에서 오래된 것부터 밀려나므로(ADR 0013), 서로 다른 시험이 같은 학생을 쓰지 않게 시험마다 새 학생을 만든다.

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name}가 없습니다. tests/e2e/support/global-setup.ts가 실행되지 않았습니다.`);
  return value;
};

export type TestStudent = { id: string; courseId: string; number: number; name: string; code: string };

export async function createStudent(course: "remember" | "no-remember" = "remember"): Promise<TestStudent> {
  const courseId = env(course === "remember" ? "E2E_COURSE_ID" : "E2E_NO_REMEMBER_COURSE_ID");
  const code = generateCode();
  const db = createTestDb();
  try {
    for (let attempt = 0; ; attempt++) {
      const number = 100 + Math.floor(Math.random() * 100_000);
      try {
        const student = await db.student.create({
          data: { courseId, number, name: `화면시험${number}`, codeHash: await hashCode(code), codeIssuedAt: new Date() },
        });
        return { id: student.id, courseId, number, name: student.name!, code };
      } catch (error) {
        if (attempt >= 5) throw error; // 번호 충돌은 드물다. 다시 뽑는다.
      }
    }
  } finally {
    await db.$disconnect();
  }
}

export type TestTeacher = { id: string; email: string; password: string };

/** 두 뷰포트 프로젝트가 병렬로 돌아도 서로의 로그인 잠금(이메일 키)에 걸리지 않도록 계정은 시험마다 따로 만든다. active는 비밀번호를 이미 정한 교사, invited는 임시 비밀번호를 받은(교체 전) 교사다. */
export async function createTeacherAccount(kind: "active" | "invited", role: "teacher" | "owner" = "teacher"): Promise<TestTeacher> {
  const email = `e2e-ui-${kind}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = kind === "active" ? "e2e-Teacher-Password-1" : "e2e-Temp-Password-9";
  const id = crypto.randomUUID();
  const db = createTestDb();
  try {
    await db.teacher.create({
      data: {
        id,
        email,
        passwordHash: await hashPassword(password),
        role,
        ...(kind === "invited" ? { mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000) } : {}),
      },
    });
  } finally {
    await db.$disconnect();
  }
  return { id, email, password };
}

/** 화면 시험용 학년도. 같은 연도를 병렬 시험이 함께 쓰므로 있으면 그대로 쓴다. readOnly는 처음 만들 때만 정해진다. */
export async function ensureSchoolYear(year: number, readOnly = false): Promise<string> {
  const db = createTestDb();
  try {
    const found = await db.schoolYear.findUnique({ where: { year } });
    if (found) return found.id;
    try {
      return (await db.schoolYear.create({ data: { year, startsOn: new Date(`${year}-03-02`), endsOn: new Date(`${year + 1}-02-28`), readOnly } })).id;
    } catch {
      return (await db.schoolYear.findUniqueOrThrow({ where: { year } })).id; // 다른 워커가 먼저 만들었다
    }
  } finally {
    await db.$disconnect();
  }
}

/** 강좌가 없는 학년도를 지운다(화면으로 학년도를 만드는 시험의 재실행용). */
export async function removeSchoolYear(year: number): Promise<void> {
  const db = createTestDb();
  try {
    await db.schoolYear.deleteMany({ where: { year, courses: { none: {} } } });
  } finally {
    await db.$disconnect();
  }
}

export type TestCourse = { id: string; subject: string; grade: number; classNo: number };

/** 교사의 강좌(DB에 직접). 과목명을 시험마다 달리해 화면에서 구분한다. */
export async function createCourseFor(teacherId: string, schoolYearId: string, options: { subject?: string; classNo?: number; rememberEnabled?: boolean } = {}): Promise<TestCourse> {
  const subject = options.subject ?? `시험과목${crypto.randomUUID().slice(0, 6)}`;
  const classNo = options.classNo ?? 1;
  const db = createTestDb();
  try {
    const course = await db.course.create({ data: { schoolYearId, teacherId, subject, grade: 1, classNo, rememberEnabled: options.rememberEnabled ?? false } });
    return { id: course.id, subject, grade: 1, classNo };
  } finally {
    await db.$disconnect();
  }
}

/** 강좌에 번호·이름·코드가 있는 학생을 직접 넣는다(코드 평문은 시험이 쥔다). */
export async function addStudentsTo(courseId: string, numbers: number[]): Promise<{ number: number; name: string; code: string }[]> {
  const db = createTestDb();
  try {
    const made: { number: number; name: string; code: string }[] = [];
    for (const number of numbers) {
      const code = generateCode();
      const name = `학생${number}`;
      await db.student.create({ data: { courseId, number, name, codeHash: await hashCode(code), codeIssuedAt: new Date() } });
      made.push({ number, name, code });
    }
    return made;
  } finally {
    await db.$disconnect();
  }
}

export type TestUnit = { id: string; chapter: string; section: string; title: string };

/** 강좌의 소단원(DB에 직접). 문항 화면 시험이 쓴다. */
export async function createUnitFor(courseId: string, title = `소단원${crypto.randomUUID().slice(0, 6)}`): Promise<TestUnit> {
  const db = createTestDb();
  try {
    const unit = await db.unit.create({ data: { courseId, chapter: "1. 수와 식", section: "1-1", title, sort: 1 } });
    return { id: unit.id, chapter: unit.chapter, section: unit.section, title };
  } finally {
    await db.$disconnect();
  }
}
