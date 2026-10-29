// 개발용 가상 데이터 시드. 가상 학년도 2027의 데이터를 지우고 다시 만들므로 여러 번 실행해도 결과가 같다.
// 실제 명단·코드 발급은 개학 후 운영 단계에서 한다. 학생 이름은 "학생01" 형식의 가상 이름만 쓴다.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "pg-connection-string";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { hashPassword } from "@/modules/auth/password";

const SEED_YEAR = 2027;
const TEACHER_EMAIL = "teacher@example.test";
const STUDENTS_PER_COURSE = 25;
// named=false는 출석부 확정 전 번호 슬롯만 있는 강좌(ADR 0007)
const COURSES = [
  { classNo: 1, named: true },
  { classNo: 2, named: true },
  { classNo: 3, named: false },
];

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

// 운영 DB에 잘못 연결해 실행하는 사고를 막는다. NODE_ENV 검사만으로는 막을 수 없다.
function assertSafeTarget() {
  if (process.env.NODE_ENV === "production") throw new Error("NODE_ENV=production에서는 시드를 실행하지 않습니다.");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL이 설정되어 있지 않습니다.");
  // 실제 연결은 pg-connection-string이 해석한다. 같은 파서로 판정해야 URL 표준 파서와의 해석 차이를 악용당하지 않는다.
  let host: string | null | undefined;
  try {
    host = parse(url).host;
  } catch {
    throw new Error("DATABASE_URL을 해석할 수 없습니다.");
  }
  // 쿼리의 host·hostaddr는 접속 대상을 덮어쓸 수 있으므로 허용 목록과 무관하게 원격으로 본다.
  const overridesHost = /[?&](host|hostaddr)=/i.test(url);
  if ((overridesHost || !host || !LOCAL_HOSTS.has(host)) && process.env.SEED_ALLOW_REMOTE !== "1") {
    throw new Error(
      `DATABASE_URL 호스트(${host ?? "미지정"}${overridesHost ? ", 쿼리에 host/hostaddr 있음" : ""})가 로컬이 아닙니다. 정말 필요하면 SEED_ALLOW_REMOTE=1을 지정하세요.`,
    );
  }
  if (!process.env.CODE_PEPPER) throw new Error("CODE_PEPPER가 설정되어 있지 않습니다.");
}

// 시드는 시드 교사의 데이터만 지운다. 다른 교사가 있으면 실제 데이터가 있는 DB로 보고 거부한다.
async function assertOnlySeedTeacher(client: Pick<typeof db, "teacher">) {
  const others = await client.teacher.count({ where: { email: { not: TEACHER_EMAIL } } });
  if (others > 0) throw new Error(`${TEACHER_EMAIL} 외 다른 교사 ${others}명이 DB에 있어 시드를 실행하지 않습니다.`);
}

type IssuedCode = { code: string; codeHash: string };

// 해시가 겹치면 코드를 다시 뽑는다(ADR 0008). 배치 안 중복과 이미 있는 해시(taken)를 모두 걸러 count개를 채운다.
async function issueCodes(count: number, taken: Set<string>): Promise<IssuedCode[]> {
  const seen = new Set(taken);
  const issued: IssuedCode[] = [];
  while (issued.length < count) {
    const batch = await Promise.all(
      Array.from({ length: count - issued.length }, async () => {
        const code = generateCode();
        return { code, codeHash: await hashCode(code) };
      }),
    );
    for (const item of batch) {
      if (seen.has(item.codeHash)) continue;
      seen.add(item.codeHash);
      issued.push(item);
    }
  }
  return issued;
}

async function main() {
  assertSafeTarget();
  await assertOnlySeedTeacher(db);

  const codesPath = process.env.SEED_CODES_PATH || join(process.cwd(), ".seed-codes.json");
  const generatedPassword = process.env.SEED_TEACHER_PASSWORD ? null : randomBytes(12).toString("base64url");
  const teacherPassword = process.env.SEED_TEACHER_PASSWORD || generatedPassword!;

  // 다른 학년도 학생의 해시와 겹치지 않게 한다. 시드 학년도 데이터는 아래에서 지워진다.
  const taken = new Set(
    (await db.student.findMany({ where: { course: { schoolYear: { year: { not: SEED_YEAR } } } }, select: { codeHash: true } })).map(
      (s) => s.codeHash,
    ),
  );
  // 해시 계산은 트랜잭션 밖에서 끝낸다(실패 시 DB를 건드리지 않는다).
  const codes = await issueCodes(COURSES.length * STUDENTS_PER_COURSE, taken);
  const passwordHash = await hashPassword(teacherPassword);
  const issuedAt = new Date();

  await db.$transaction(async (tx) => {
    await assertOnlySeedTeacher(tx); // 트랜잭션 안에서 다시 확인한다
    const previous = await tx.course.findMany({
      where: { teacher: { email: TEACHER_EMAIL }, schoolYear: { year: SEED_YEAR } },
      select: { id: true },
    });
    const courseIds = previous.map((c) => c.id);
    // students → courses는 RESTRICT이므로 학생을 먼저 지운다.
    await tx.student.deleteMany({ where: { courseId: { in: courseIds } } });
    await tx.course.deleteMany({ where: { id: { in: courseIds } } });
    await tx.schoolYear.deleteMany({ where: { year: SEED_YEAR, courses: { none: {} } } });

    const teacher = await tx.teacher.upsert({
      where: { email: TEACHER_EMAIL },
      create: { email: TEACHER_EMAIL, passwordHash, role: "owner" },
      update: {
        passwordHash,
        role: "owner",
        totpSecretEnc: null,
        totpEnabledAt: null,
        totpPendingSecretEnc: null,
        mustChangePassword: false,
        tempPasswordExpiresAt: null,
        disabledAt: null,
      },
    });
    const year = await tx.schoolYear.create({
      data: { year: SEED_YEAR, startsOn: new Date("2027-03-02"), endsOn: new Date("2028-02-29") },
    });

    for (const [index, def] of COURSES.entries()) {
      await tx.course.create({
        data: {
          schoolYearId: year.id,
          teacherId: teacher.id,
          subject: "수학",
          grade: 1,
          classNo: def.classNo,
          students: {
            create: Array.from({ length: STUDENTS_PER_COURSE }, (_, i) => ({
              number: i + 1,
              name: def.named ? `학생${String(i + 1).padStart(2, "0")}` : null,
              codeHash: codes[index * STUDENTS_PER_COURSE + i].codeHash,
              codeIssuedAt: issuedAt,
            })),
          },
        },
      });
    }
  });

  const report = {
    year: SEED_YEAR,
    courses: COURSES.map((def, index) => ({
      subject: "수학",
      grade: 1,
      classNo: def.classNo,
      named: def.named,
      students: Array.from({ length: STUDENTS_PER_COURSE }, (_, i) => ({
        number: i + 1,
        name: def.named ? `학생${String(i + 1).padStart(2, "0")}` : null,
        code: codes[index * STUDENTS_PER_COURSE + i].code,
      })),
    })),
  };
  writeFileSync(codesPath, JSON.stringify(report, null, 2), { mode: 0o600 });

  console.log(`시드 완료: 학년도 ${SEED_YEAR}, 교사 1명, 강좌 ${COURSES.length}개, 학생 ${codes.length}명`);
  console.log(`교사 ${TEACHER_EMAIL}` + (generatedPassword ? ` 비밀번호(생성됨, 이번 한 번만 표시): ${generatedPassword}` : " 비밀번호: SEED_TEACHER_PASSWORD 값"));
  console.log(`코드 평문은 이 표와 ${codesPath}에만 있습니다.`);
  for (const course of report.courses) {
    console.log(`\n수학 ${course.grade}학년 ${course.classNo}반${course.named ? "" : " (이름 없는 번호 슬롯)"}`);
    console.log("번호  이름      코드");
    for (const s of course.students) console.log(`${String(s.number).padStart(2)}    ${(s.name ?? "-").padEnd(6)}  ${s.code}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
