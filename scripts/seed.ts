// 개발용 가상 데이터 시드. 가상 학년도 2027의 데이터를 지우고 다시 만들므로 여러 번 실행해도 결과가 같다(중복이 쌓이지 않고, 코드는 매번 새로 발급된다).
// 만드는 것: 교사 2명·강좌 4개·가상 학생(학생01…), 교사 1 강좌의 수업자료·소단원·문항, 교사 2 강좌의 라이브러리 복사 시연용 항목(scripts/seed-content.ts),
// 교사 1 1반의 시트 템플릿 4종과 상태가 섞인 가상 엔트리(scripts/seed-sheets.ts),
// 4단계 시나리오(시간표·휴업일·AI 설정·질답·알림·감사 기록, scripts/seed-stage4.ts).
// 샘플 파일은 scripts/fixtures/, 링크는 scripts/seed-links.ts(환경변수로 교체). 업로드 파일이 놓이는 FILES_DIR가 필요하다.
// 실제 명단·코드 발급은 개학 후 운영 단계에서 한다. 학생 이름은 "학생01" 형식의 가상 이름만 쓴다.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "pg-connection-string";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { hashPassword } from "@/modules/auth/password";
import { MIN_SECRET_BYTES } from "@/modules/auth/secret";
import { releaseBlob, type ReleasedBlob } from "@/modules/files/refs";
import { removeStored } from "@/modules/files/storage";
import { seedContent } from "./seed-content";
import { readSeedLinks } from "./seed-links";
import { clearSheetSeed, seedSheets } from "./seed-sheets";
import { clearStage4Seed, seedStage4 } from "./seed-stage4";

const SEED_YEAR = 2027;
// 교사 간 격리(ADR 0014)를 손으로 확인할 수 있게 교사를 둘 둔다. 시드 안전 검사는 이 목록으로 판정한다.
const SEED_TEACHERS = [
  { email: "teacher@example.test", role: "owner" },
  { email: "teacher2@example.test", role: "teacher" },
] as const;
const SEED_EMAILS: string[] = SEED_TEACHERS.map((t) => t.email);
const STUDENTS_PER_COURSE = 25;
// named=false는 출석부 확정 전 번호 슬롯만 있는 강좌(ADR 0007).
// 두 교사가 같은 학년도·과목·학년·반(수학 1학년 1반)을 각자 연다: 교사 둘의 강좌 키가 겹쳐도 되는지(ADR 0014) 확인용이다.
const COURSES = [
  { teacher: SEED_TEACHERS[0].email, classNo: 1, named: true },
  { teacher: SEED_TEACHERS[0].email, classNo: 2, named: true },
  { teacher: SEED_TEACHERS[0].email, classNo: 3, named: false },
  { teacher: SEED_TEACHERS[1].email, classNo: 1, named: true },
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
  // 구글 문서 링크 확인의 분당 호출 한도(서비스가 DB에 기록)가 이 비밀로 키를 만든다.
  if (Buffer.byteLength(process.env.SESSION_SECRET ?? "") < MIN_SECRET_BYTES) throw new Error(`SESSION_SECRET이 ${MIN_SECRET_BYTES}바이트 이상으로 설정되어 있지 않습니다.`);
  if (!process.env.FILES_DIR) throw new Error("FILES_DIR가 설정되어 있지 않습니다. 샘플 파일을 둘 폴더를 지정하세요(.env.example 참고).");
}

// 시드는 시드 교사(SEED_EMAILS)의 데이터만 지운다. 그 밖의 교사가 있으면 실제 데이터가 있는 DB로 보고 거부한다.
async function assertOnlySeedTeachers(client: Pick<typeof db, "teacher">) {
  const others = await client.teacher.count({ where: { email: { notIn: SEED_EMAILS } } });
  if (others > 0) throw new Error(`시드 교사(${SEED_EMAILS.join(", ")}) 외 다른 교사 ${others}명이 DB에 있어 시드를 실행하지 않습니다.`);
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
  await assertOnlySeedTeachers(db);
  const links = readSeedLinks(); // 링크 환경변수가 잘못됐으면 DB를 건드리기 전에 멈춘다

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

  const { released, sheetKeys, courseIds, teachers, yearId } = await db.$transaction(async (tx) => {
    await assertOnlySeedTeachers(tx); // 트랜잭션 안에서 다시 확인한다
    const previous = await tx.course.findMany({
      where: { teacher: { email: { in: SEED_EMAILS } }, schoolYear: { year: SEED_YEAR } },
      select: { id: true },
    });
    const previousIds = previous.map((c) => c.id);
    await clearStage4Seed(tx, previousIds); // AI 질답은 학생·강좌·엔트리를 RESTRICT로 가리키므로 가장 먼저 지운다
    // 시트 데이터는 학생·강좌를 지우기 전에 먼저(외래 키 RESTRICT): 첨부 → 엔트리 → 템플릿. 첨부 파일은 커밋한 뒤에 지운다.
    const sheetKeys = await clearSheetSeed(tx, previousIds, { year: SEED_YEAR, emails: SEED_EMAILS });
    // 이전 시드의 수업 내용을 자식부터 지운다(문항을 지우면 그림 참조가 따라 지워진다).
    // 지운 참조 행(첨부·문항 그림)이 가리키던 blob만 해제 절차(releaseBlob)로 지운다: 참조 행을 지운 같은 트랜잭션에서 하고, 저장 파일은 커밋한 뒤에 지운다.
    const attached = await tx.materialFile.findMany({ where: { material: { courseId: { in: previousIds } }, blobId: { not: null } }, select: { blobId: true } });
    const drawn = await tx.problemImage.findMany({ where: { problem: { unit: { courseId: { in: previousIds } } } }, select: { blobId: true } });
    const blobIds = [...new Set([...attached, ...drawn].map((row) => row.blobId!))].sort();
    await tx.problem.deleteMany({ where: { unit: { courseId: { in: previousIds } } } });
    await tx.unit.deleteMany({ where: { courseId: { in: previousIds } } });
    await tx.materialFile.deleteMany({ where: { material: { courseId: { in: previousIds } } } });
    await tx.material.deleteMany({ where: { courseId: { in: previousIds } } });
    const released: ReleasedBlob[] = [];
    for (const blobId of blobIds) released.push(...(await releaseBlob(tx, blobId)));
    // 두 과목 묶음(ADR 0038)의 구성원은 학생을 RESTRICT로 가리킨다. 묶음을 지우면 구성원이 따라 지워진다.
    await tx.studentLink.deleteMany({ where: { members: { some: { courseId: { in: previousIds } } } } });
    // students → courses는 RESTRICT이므로 학생을 먼저 지운다.
    await tx.student.deleteMany({ where: { courseId: { in: previousIds } } });
    await tx.course.deleteMany({ where: { id: { in: previousIds } } });
    await tx.schoolYear.deleteMany({ where: { year: SEED_YEAR, courses: { none: {} } } });

    const teachers = new Map<string, string>();
    // 시드 교사는 must_change_password=false로 만든다: 비밀번호 교체 없이 이메일·비밀번호로 바로 들어간다(실기기 장치의 비밀번호가 실행마다 새로 만들어진다, ADR 0021).
    for (const { email, role } of SEED_TEACHERS) {
      const teacher = await tx.teacher.upsert({
        where: { email },
        create: { email, passwordHash, role },
        update: {
          passwordHash,
          role,
          passwordChangedAt: new Date(),
          mustChangePassword: false,
          tempPasswordExpiresAt: null,
          disabledAt: null,
        },
      });
      teachers.set(email, teacher.id);
    }
    const year = await tx.schoolYear.create({
      data: { year: SEED_YEAR, startsOn: new Date("2027-03-02"), endsOn: new Date("2028-02-29") },
    });

    const courseIds: string[] = [];
    for (const [index, def] of COURSES.entries()) {
      const course = await tx.course.create({
        data: {
          schoolYearId: year.id,
          teacherId: teachers.get(def.teacher)!,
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
      courseIds.push(course.id);
    }
    return { released, sheetKeys, courseIds, teachers, yearId: year.id };
  });
  await removeStored([...released.flatMap((blob) => [blob.storageKey, blob.previewKey]), ...sheetKeys]);

  const report = {
    year: SEED_YEAR,
    courses: COURSES.map((def, index) => ({
      teacher: def.teacher,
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
  writeFileSync(codesPath, JSON.stringify(report, null, 2), { mode: 0o600 }); // 코드는 DB에 들어갔으므로 수업 내용 시드가 실패해도 먼저 남긴다

  // 수업 내용은 교사 1의 1반(공개 자료·소단원·문항)과 교사 2의 1반(라이브러리 복사 시연용)에 만든다.
  const courseOf = (teacher: string, classNo: number): { teacherId: string; courseId: string } => ({
    teacherId: teachers.get(teacher)!,
    courseId: courseIds[COURSES.findIndex((c) => c.teacher === teacher && c.classNo === classNo)],
  });
  const ownerCourse = courseOf(SEED_TEACHERS[0].email, 1);
  const content = await seedContent(ownerCourse, courseOf(SEED_TEACHERS[1].email, 1), links);
  const sheets = await seedSheets(ownerCourse);
  await seedStage4(ownerCourse, courseOf(SEED_TEACHERS[0].email, 2), courseOf(SEED_TEACHERS[1].email, 1), yearId);

  console.log(`시드 완료: 학년도 ${SEED_YEAR}, 교사 ${SEED_TEACHERS.length}명, 강좌 ${COURSES.length}개, 학생 ${codes.length}명`);
  console.log(`수업 내용: 자료 ${content.materials}개(첨부 ${content.files}개), 소단원 ${content.units}개, 문항 ${content.problems}개`);
  console.log(`시트: 템플릿 ${sheets.templates.length}개, 엔트리 ${sheets.entries}개, 사진 ${sheets.attachments}장 (교사 1의 1반)`);
  console.log("4단계: 시간표·날짜 예외(교사 1의 2반, 1반은 항상 열림), 휴업일, AI 설정·질답 예시(교사 1의 1반), 알림, 감사 기록");
  // device-rig가 이 줄들을 읽어 접속 주소를 만든다(경로만 싣는다). 관찰기록 표는 학생에게 보이지 않아 학생 경로가 없다.
  for (const t of sheets.templates) {
    console.log(`[시트 경로] ${t.title} | 학생 ${t.studentVisible ? `/courses/${ownerCourse.courseId}/${t.mode}/${t.id}` : "-"} | 교사 /admin/courses/${ownerCourse.courseId}/templates/${t.id}/entries`);
    console.log(`[시트 상태] ${t.title}: ${sheets.states[t.key].map((s) => `${String(s.number).padStart(2, "0")}번 ${s.label}`).join(" / ")}`);
  }
  console.log(
    `교사 ${SEED_EMAILS.join(", ")} (같은 비밀번호)` +
      (generatedPassword ? ` 비밀번호(생성됨, 이번 한 번만 표시): ${generatedPassword}` : " 비밀번호: SEED_TEACHER_PASSWORD 값"),
  );
  console.log(`코드 평문은 이 표와 ${codesPath}에만 있습니다.`);
  for (const course of report.courses) {
    console.log(`\n${course.teacher} 수학 ${course.grade}학년 ${course.classNo}반${course.named ? "" : " (이름 없는 번호 슬롯)"}`);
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
