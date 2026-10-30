import { generateCode, hashCode } from "@/modules/auth/code";
import { hashPassword } from "@/modules/auth/password";
import { generateTotpSecret } from "@/modules/auth/totp";
import { encryptSecret } from "@/modules/auth/totp-secret";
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

export type TestTeacher = { email: string; password: string; totpSecret: string | null };

/** 두 뷰포트 프로젝트가 병렬로 돌아도 같은 TOTP step 코드를 재사용하지 않도록 계정은 시험마다 따로 만든다. */
export async function createTeacherAccount(kind: "active" | "invited"): Promise<TestTeacher> {
  const email = `e2e-ui-${kind}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = kind === "active" ? "e2e-Teacher-Password-1" : "e2e-Temp-Password-9";
  const id = crypto.randomUUID();
  const totpSecret = kind === "active" ? generateTotpSecret() : null;
  const db = createTestDb();
  try {
    await db.teacher.create({
      data: {
        id,
        email,
        passwordHash: await hashPassword(password),
        role: "teacher",
        ...(kind === "active"
          ? { totpSecretEnc: encryptSecret(totpSecret!, id), totpEnabledAt: new Date() }
          : { mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000) }),
      },
    });
  } finally {
    await db.$disconnect();
  }
  return { email, password, totpSecret };
}
