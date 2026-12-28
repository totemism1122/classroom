// 4단계 시나리오의 가상 데이터(이슈 154): 시간표·날짜 예외·휴업일, 강좌 AI 설정과 질답 예시, 알림, 감사 기록.
// 시간표는 교사 1의 2반에만 둔다: 1반(수업 내용·시트가 있는 화면 점검용)은 실행 시각과 상관없이 언제나 열려 있어야 한다. 2반에서 시간 외 안내를 본다.
// 학교 전체 설정(ai_global)과 일일 사용량(ai_usage_daily)은 만들지 않는다(예산 판정을 흔들지 않는다).
// 다시 실행: 시간표·휴업일·AI 설정은 강좌·학년도와 함께 CASCADE로 지워지고, 나머지(질답은 RESTRICT, 알림·감사 기록은 강좌와 함께 지워지지 않는다)는 clearStage4Seed가 지운다.
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { toDateColumn, toTimeColumn } from "@/lib/time";

/** 다시 실행할 때 알림·감사 기록을 겹치지 않게 하는 고정 id */
const seedId = (n: number) => `00000000-0000-4000-a000-${n.toString(16).padStart(12, "0")}`;
const NOTIFICATION_IDS = [1, 2, 3, 4].map((n) => seedId(0x1540_0000 + n));
const AUDIT_IDS = [1, 2, 3, 4, 5, 6].map((n) => seedId(0x1541_0000 + n));

const DAY_MS = 24 * 3600_000;

export async function clearStage4Seed(tx: Prisma.TransactionClient, courseIds: string[]): Promise<void> {
  // 메시지는 스레드와 함께 지워진다(CASCADE). 학생을 옮겨 남은 스레드도 지운다(학생 삭제를 막는다).
  await tx.aiThread.deleteMany({ where: { OR: [{ courseId: { in: courseIds } }, { student: { courseId: { in: courseIds } } }] } });
  await tx.notification.deleteMany({ where: { id: { in: NOTIFICATION_IDS } } });
  await tx.auditLog.deleteMany({ where: { id: { in: AUDIT_IDS } } });
}

type Owner = { teacherId: string; courseId: string };

/** owner: 교사 1의 1반, timetabled: 교사 1의 2반, other: 교사 2의 1반 */
export async function seedStage4(owner: Owner, timetabled: Owner, other: Owner, schoolYearId: string): Promise<void> {
  const windows = (["assessment", "ai"] as const).flatMap((tab) =>
    [
      { weekday: 1, start: 9 }, // 월 1교시
      { weekday: 3, start: 10 }, // 수 2교시
    ].map(({ weekday, start }) => ({ courseId: timetabled.courseId, tab, weekday, startTime: toTimeColumn(start * 3600), endTime: toTimeColumn(start * 3600 + 50 * 60) })),
  );
  await db.accessWindow.createMany({ data: windows });
  await db.accessOverride.createMany({
    data: [
      { courseId: timetabled.courseId, tab: "assessment", onDate: toDateColumn("2027-03-15"), mode: "closed" },
      { courseId: timetabled.courseId, tab: "ai", onDate: toDateColumn("2027-03-20"), mode: "open" },
    ],
  });
  await db.schoolClosure.createMany({
    data: [
      { schoolYearId, startsOn: toDateColumn("2027-05-03"), endsOn: toDateColumn("2027-05-03"), title: "개교기념일(가상)" },
      { schoolYearId, startsOn: toDateColumn("2027-07-21"), endsOn: toDateColumn("2027-08-13"), title: "여름방학(가상)" },
    ],
  });
  await db.aiSettings.create({ data: { courseId: owner.courseId, enabled: true, extraPrompt: "정답을 바로 알려 주지 말고 다음 단계를 스스로 떠올리게 질문해 주세요." } });
  await seedThreads(owner);
  await seedNotifications(owner, other);
  await seedAudit(owner, timetabled, other);
}

/** 질답 예시 두 건. 이틀 전 시각이라 오늘의 질문 횟수를 쓰지 않는다. */
async function seedThreads({ teacherId, courseId }: Owner): Promise<void> {
  const students = await db.student.findMany({ where: { courseId, course: { teacherId }, number: { in: [1, 2] } }, orderBy: { number: "asc" }, select: { id: true } });
  const problem = await db.problem.findFirstOrThrow({ where: { published: true, unit: { courseId } }, orderBy: [{ unit: { sort: "asc" } }, { difficulty: "asc" }, { sort: "asc" }], select: { id: true } });
  const talks = [
    ["어디서부터 시작해야 할지 모르겠어요.", "문제에서 주어진 것과 구해야 하는 것을 먼저 한 줄씩 적어 볼까요?"],
    ["여기서 부호가 왜 바뀌나요?", "괄호 앞의 부호가 괄호 안의 각 항에 어떻게 곱해지는지 한 항씩 확인해 보세요."],
  ];
  const at = Date.now() - 2 * DAY_MS;
  for (const [i, student] of students.entries()) {
    const thread = await db.aiThread.create({ data: { courseId, studentId: student.id, problemId: problem.id, createdAt: new Date(at + i * 60_000) } });
    const base = { threadId: thread.id, courseId, studentId: student.id };
    await db.aiMessage.create({ data: { ...base, role: "user", content: talks[i][0], createdAt: new Date(at + i * 60_000) } });
    await db.aiMessage.create({ data: { ...base, role: "assistant", content: talks[i][1], createdAt: new Date(at + i * 60_000 + 1000) } });
  }
}

async function seedNotifications(owner: Owner, other: Owner): Promise<void> {
  const studentOf = ({ teacherId, courseId }: Owner, number: number) =>
    db.student.findFirstOrThrow({ where: { courseId, number, course: { teacherId } }, select: { id: true, name: true } });
  const duplicate = async (to: Owner, number: number) => {
    const student = await studentOf(to, number);
    return { teacherId: to.teacherId, courseId: to.courseId, studentId: student.id, kind: "duplicate_session", body: `${number}번 ${student.name} 학생이 여러 기기에서 동시에 로그인해 있습니다.` };
  };
  const rows: Prisma.NotificationUncheckedCreateInput[] = [
    await duplicate(owner, 2),
    await duplicate(owner, 3),
    { teacherId: owner.teacherId, kind: "ai_budget", body: "(가상 예시) 이번 달 AI 사용액이 월 예산의 80%에 도달했습니다.", readAt: new Date(Date.now() - 3600_000) },
    await duplicate(other, 1),
  ];
  await db.notification.createMany({ data: rows.map((row, i) => ({ ...row, id: NOTIFICATION_IDS[i], createdAt: new Date(Date.now() - (rows.length - i) * 3600_000) })) });
}

async function seedAudit(owner: Owner, timetabled: Owner, other: Owner): Promise<void> {
  const byTeacher = (who: Owner, action: string, courseId: string | null, meta: Prisma.InputJsonObject) => ({ actorType: "teacher" as const, actorId: who.teacherId, courseId, action, meta });
  const rows = [
    byTeacher(timetabled, "access.windows", timetabled.courseId, { tab: "assessment", count: 2 }),
    byTeacher(timetabled, "access.override", timetabled.courseId, { tab: "assessment", date: "2027-03-15", mode: "closed" }),
    byTeacher(owner, "ai.settings", owner.courseId, { enabled: true }),
    byTeacher(owner, "school_closure.create", null, { year: 2027, startsOn: "2027-07-21", endsOn: "2027-08-13" }),
    byTeacher(owner, "teacher.login", null, {}),
    byTeacher(other, "teacher.login", null, {}),
  ];
  // target의 "seed:" 머리말로 감사 화면에서 시드 예시임을 알 수 있다.
  await db.auditLog.createMany({ data: rows.map((row, i) => ({ ...row, id: AUDIT_IDS[i], target: `seed:${i + 1}`, createdAt: new Date(Date.now() - (rows.length - i) * 3600_000) })) });
}
