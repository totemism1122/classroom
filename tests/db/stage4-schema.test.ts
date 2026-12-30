import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { makeCourse, makeSchoolYear, makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 4단계 스키마(ADR 0024): access_windows · access_overrides · manual_opens · school_closures · ai_settings · ai_global ·
// ai_threads · ai_messages · ai_usage_daily. 열 목록, CHECK, 유일 제약, FK 삭제 정책, 복합 FK(메시지 = 스레드의 강좌·학생)를 본다.
// 마이그레이션은 global-setup이 빈 DB에 적용한다.

let world: World;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  await resetRuntime();
});

const columnsOf = async (table: string) =>
  (
    await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`
  ).map((r) => r.column_name).sort();

const enumLabels = async (type: string) =>
  (
    await db.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = ${type} ORDER BY e.enumsortorder`
  ).map((r) => r.enumlabel);

/** time 열 값: Prisma는 1970-01-01의 UTC 시각으로 주고받는다. */
const at = (hhmm: string) => new Date(`1970-01-01T${hhmm}:00Z`);
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

const makeWindow = (data: Partial<Prisma.AccessWindowUncheckedCreateInput> = {}) =>
  db.accessWindow.create({
    data: { courseId: world.courseA.id, tab: "assessment", weekday: 1, startTime: at("09:00"), endTime: at("09:50"), ...data },
  });

const makeThread = (data: Partial<Prisma.AiThreadUncheckedCreateInput> = {}) =>
  db.aiThread.create({ data: { courseId: world.courseA.id, studentId: world.studentA1.id, ...data } });

const makeMessage = (threadId: string, data: Partial<Prisma.AiMessageUncheckedCreateInput> = {}) =>
  db.aiMessage.create({
    data: { threadId, courseId: world.courseA.id, studentId: world.studentA1.id, role: "user", content: "질문입니다", ...data },
  });

describe("열 목록과 열거형", () => {
  it("4단계 표 아홉 개의 열이 ADR 0024와 같다", async () => {
    expect(await columnsOf("access_windows")).toEqual(["course_id", "end_time", "id", "start_time", "tab", "weekday"]);
    expect(await columnsOf("access_overrides")).toEqual(["course_id", "id", "mode", "on_date", "tab"]);
    expect(await columnsOf("manual_opens")).toEqual(["course_id", "created_at", "id", "tab", "until_at"]);
    expect(await columnsOf("school_closures")).toEqual(["ends_on", "id", "school_year_id", "starts_on", "title"]);
    expect(await columnsOf("ai_settings")).toEqual(["course_id", "created_at", "enabled", "extra_prompt", "id", "updated_at"]);
    expect(await columnsOf("ai_global")).toEqual(["budget_stopped_month", "budget_warned_month", "enabled", "id", "monthly_budget_usd", "student_daily_limit", "updated_at"]);
    expect(await columnsOf("ai_threads")).toEqual(["course_id", "created_at", "entry_id", "id", "problem_id", "student_id"]);
    expect(await columnsOf("ai_messages")).toEqual(
      ["content", "cost_usd", "course_id", "created_at", "id", "input_tokens", "output_tokens", "role", "student_id", "thread_id"],
    );
    expect(await columnsOf("ai_usage_daily")).toEqual(["cost_usd", "on_date", "request_count", "updated_at"]);
  });

  it("열거형: 탭 다섯, 날짜 예외 둘, 메시지 역할 둘", async () => {
    expect(await enumLabels("access_tab")).toEqual(["materials", "problems", "portfolio", "assessment", "ai"]);
    expect(await enumLabels("access_override_mode")).toEqual(["open", "closed"]);
    expect(await enumLabels("ai_message_role")).toEqual(["user", "assistant"]);
  });

  it("학생·교사 열이 없는 시간표 표에 student_id가 없다 (학생별 예외 없음)", async () => {
    for (const table of ["access_windows", "access_overrides", "manual_opens", "ai_usage_daily"]) {
      expect(await columnsOf(table)).not.toContain("student_id");
    }
    // 예산 합계 표는 학생·강좌·스레드 열이 없어 메시지 삭제가 예산을 되살리지 못한다
    expect(await columnsOf("ai_usage_daily")).not.toContain("course_id");
  });
});

describe("access_windows", () => {
  it("한 구간을 만들고 time 열을 그대로 돌려준다", async () => {
    const row = await makeWindow();
    expect(row.startTime.toISOString()).toBe("1970-01-01T09:00:00.000Z");
    expect(row.endTime.toISOString()).toBe("1970-01-01T09:50:00.000Z");
  });

  it("CHECK: 요일은 0~6, 시작은 끝보다 앞이다", async () => {
    await expect(makeWindow({ weekday: 7 })).rejects.toThrow(/access_windows_weekday_range/);
    await expect(makeWindow({ weekday: -1 })).rejects.toThrow(/access_windows_weekday_range/);
    await expect(makeWindow({ startTime: at("09:50"), endTime: at("09:00") })).rejects.toThrow(/access_windows_start_before_end/);
    await expect(makeWindow({ startTime: at("09:00"), endTime: at("09:00") })).rejects.toThrow(/access_windows_start_before_end/);
    await expect(makeWindow({ weekday: 0 })).resolves.toBeTruthy();
    await expect(makeWindow({ weekday: 6 })).resolves.toBeTruthy();
  });

  it("유일 제약 (course_id, tab, weekday, start_time): 같은 시작은 거부, 다른 시작·탭·요일·강좌는 된다", async () => {
    await makeWindow();
    await expect(makeWindow({ endTime: at("10:00") })).rejects.toMatchObject({ code: "P2002" });
    await expect(makeWindow({ startTime: at("11:00"), endTime: at("11:50") })).resolves.toBeTruthy(); // 같은 요일 둘째 구간
    await expect(makeWindow({ tab: "portfolio" })).resolves.toBeTruthy();
    await expect(makeWindow({ weekday: 2 })).resolves.toBeTruthy();
    await expect(makeWindow({ courseId: world.courseB.id })).resolves.toBeTruthy();
  });

  it("강좌 삭제는 시간표를 함께 지운다 (CASCADE, 학생 없는 강좌)", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    await makeWindow({ courseId: course.id });
    await db.course.delete({ where: { id: course.id } });
    expect(await db.accessWindow.count({ where: { courseId: course.id } })).toBe(0);
  });
});

describe("access_overrides · manual_opens", () => {
  it("날짜 예외: (course_id, tab, on_date) 유일, on_date는 date다", async () => {
    const make = (data: Partial<Prisma.AccessOverrideUncheckedCreateInput> = {}) =>
      db.accessOverride.create({
        data: { courseId: world.courseA.id, tab: "assessment", onDate: day("2026-12-07"), mode: "closed", ...data },
      });
    const row = await make();
    expect(row.onDate.toISOString()).toBe("2026-12-07T00:00:00.000Z");
    await expect(make({ mode: "open" })).rejects.toMatchObject({ code: "P2002" });
    await expect(make({ tab: "ai" })).resolves.toBeTruthy();
    await expect(make({ onDate: day("2026-12-08") })).resolves.toBeTruthy();
    await expect(make({ courseId: world.courseB.id })).resolves.toBeTruthy();
  });

  it("수동 열기: (course_id, tab)당 한 행이고 until_at은 created_at보다 뒤여야 한다", async () => {
    const created = new Date("2026-12-07T01:00:00Z");
    const make = (data: Partial<Prisma.ManualOpenUncheckedCreateInput> = {}) =>
      db.manualOpen.create({
        data: { courseId: world.courseA.id, tab: "assessment", createdAt: created, untilAt: new Date("2026-12-07T01:30:00Z"), ...data },
      });
    await make();
    await expect(make()).rejects.toMatchObject({ code: "P2002" });
    await expect(make({ tab: "portfolio" })).resolves.toBeTruthy();
    await expect(make({ tab: "ai", untilAt: created })).rejects.toThrow(/manual_opens_until_after_created/);
    await expect(make({ tab: "ai", untilAt: new Date("2026-12-07T00:59:00Z") })).rejects.toThrow(/manual_opens_until_after_created/);
  });

  it("설정 표 넷은 강좌 삭제 때 함께 지워진다 (CASCADE)", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    await db.accessOverride.create({ data: { courseId: course.id, tab: "ai", onDate: day("2026-12-07"), mode: "open" } });
    await db.manualOpen.create({ data: { courseId: course.id, tab: "ai", untilAt: new Date(Date.now() + 60_000) } });
    await db.aiSettings.create({ data: { courseId: course.id, enabled: true } });
    await db.course.delete({ where: { id: course.id } });
    expect(await db.accessOverride.count({ where: { courseId: course.id } })).toBe(0);
    expect(await db.manualOpen.count({ where: { courseId: course.id } })).toBe(0);
    expect(await db.aiSettings.count({ where: { courseId: course.id } })).toBe(0);
  });
});

describe("school_closures", () => {
  const make = (data: Partial<Prisma.SchoolClosureUncheckedCreateInput> = {}) =>
    db.schoolClosure.create({
      data: { schoolYearId: world.year.id, startsOn: day("2026-12-21"), endsOn: day("2027-01-31"), title: "겨울방학", ...data },
    });

  it("기간 양끝 포함: 하루짜리(시작 = 끝)도 된다. 거꾸로면 거부", async () => {
    await expect(make({ startsOn: day("2026-12-25"), endsOn: day("2026-12-25"), title: "성탄절" })).resolves.toBeTruthy();
    await expect(make({ startsOn: day("2026-12-26"), endsOn: day("2026-12-25") })).rejects.toThrow(/school_closures_range_ordered/);
  });

  it("CHECK: 제목은 공백만일 수 없고 60자 이하", async () => {
    await expect(make({ title: "   " })).rejects.toThrow(/school_closures_title_length/);
    await expect(make({ title: "가".repeat(61) })).rejects.toThrow(/school_closures_title_length/);
    await expect(make({ title: "가".repeat(60) })).resolves.toBeTruthy();
  });

  it("겹치는 기간은 DB가 막지 않는다 (합집합으로 읽는다)", async () => {
    await make();
    await expect(make({ startsOn: day("2026-12-30"), endsOn: day("2027-01-05"), title: "겹침" })).resolves.toBeTruthy();
  });

  it("학년도를 지우면 휴업일도 함께 지워진다 (CASCADE)", async () => {
    const year = await makeSchoolYear({ year: 2093 });
    await db.schoolClosure.create({ data: { schoolYearId: year.id, startsOn: day("2093-07-20"), endsOn: day("2093-08-20"), title: "여름방학" } });
    await db.schoolYear.delete({ where: { id: year.id } });
    expect(await db.schoolClosure.count({ where: { schoolYearId: year.id } })).toBe(0);
  });
});

describe("ai_settings · ai_global", () => {
  it("강좌별 설정은 강좌당 한 행이고 기본은 꺼짐·빈 지침 (AI 기본 OFF)", async () => {
    const row = await db.aiSettings.create({ data: { courseId: world.courseA.id } });
    expect(row).toMatchObject({ enabled: false, extraPrompt: "" });
    await expect(db.aiSettings.create({ data: { courseId: world.courseA.id } })).rejects.toMatchObject({ code: "P2002" });
  });

  it("CHECK: 교사 지침은 2000자 이하", async () => {
    await expect(db.aiSettings.create({ data: { courseId: world.courseA.id, extraPrompt: "가".repeat(2001) } })).rejects.toThrow(
      /ai_settings_extra_prompt_length/,
    );
    await expect(db.aiSettings.create({ data: { courseId: world.courseA.id, extraPrompt: "가".repeat(2000) } })).resolves.toBeTruthy();
  });

  it("전역 행은 마이그레이션이 넣지 않는다 (없으면 기본값으로 읽고, 쓸 때 id=1 upsert)", async () => {
    expect(await db.aiGlobal.count()).toBe(0);
    const row = await db.aiGlobal.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    expect(row).toMatchObject({ id: 1, enabled: true, budgetStoppedMonth: null, budgetWarnedMonth: null });
    expect(await db.aiGlobal.count()).toBe(1);
  });

  it("CHECK: id는 1뿐이라 행이 하나만 있을 수 있다", async () => {
    await expect(db.aiGlobal.create({ data: { id: 2 } })).rejects.toThrow(/ai_global_singleton/);
    await db.aiGlobal.create({ data: { id: 1 } });
    await expect(db.aiGlobal.create({ data: { id: 1 } })).rejects.toMatchObject({ code: "P2002" });
  });

  it("CHECK: 달 값은 그 달의 1일 날짜여야 한다", async () => {
    await expect(db.aiGlobal.create({ data: { id: 1, budgetWarnedMonth: day("2026-12-15") } })).rejects.toThrow(/ai_global_warned_month_first_day/);
    await expect(db.aiGlobal.create({ data: { id: 1, budgetStoppedMonth: day("2026-12-02") } })).rejects.toThrow(/ai_global_stopped_month_first_day/);
    await expect(
      db.aiGlobal.create({ data: { id: 1, budgetWarnedMonth: day("2026-12-01"), budgetStoppedMonth: day("2026-12-01") } }),
    ).resolves.toBeTruthy();
  });

  it("CHECK: 화면에서 바꾸는 한도는 범위 안이어야 한다(월 예산 1~90, 하루 횟수 1~100, ADR 0039)", async () => {
    for (const monthlyBudgetUsd of [0, 91]) await expect(db.aiGlobal.create({ data: { id: 1, monthlyBudgetUsd } })).rejects.toThrow(/ai_global_monthly_budget_range/);
    for (const studentDailyLimit of [0, 101]) await expect(db.aiGlobal.create({ data: { id: 1, studentDailyLimit } })).rejects.toThrow(/ai_global_daily_limit_range/);
    await expect(db.aiGlobal.create({ data: { id: 1, monthlyBudgetUsd: 90, studentDailyLimit: 100 } })).resolves.toBeTruthy();
  });

  it("80% 알림은 조건부 UPDATE의 갱신 행 수가 1일 때만 한 번 (달마다)", async () => {
    await db.aiGlobal.create({ data: { id: 1 } });
    const warn = (month: string) => db.$executeRaw`
      UPDATE ai_global SET budget_warned_month = ${day(month)}::date
      WHERE id = 1 AND budget_warned_month IS DISTINCT FROM ${day(month)}::date`;
    expect(await warn("2026-12-01")).toBe(1);
    expect(await warn("2026-12-01")).toBe(0);
    expect(await warn("2027-01-01")).toBe(1);
  });
});

describe("ai_threads", () => {
  it("만들 수 있고 entry·problem은 비워 둘 수 있다", async () => {
    expect(await makeThread()).toMatchObject({ entryId: null, problemId: null });
  });

  it("학생 삭제는 RESTRICT: 스레드가 있는 학생은 못 지운다", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    const student = await makeStudent({ course });
    await makeThread({ courseId: course.id, studentId: student.id });
    await expect(db.student.delete({ where: { id: student.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("강좌 삭제는 RESTRICT: 학생이 이동해 학생이 없어져도 스레드가 남아 있으면 못 지운다", async () => {
    const course = await makeCourse({ teacher: world.teacherA, year: world.year });
    const student = await makeStudent({ course });
    await makeThread({ courseId: course.id, studentId: student.id });
    await db.student.update({ where: { id: student.id }, data: { courseId: world.courseA.id, number: 90 } }); // 학생 이동
    expect(await db.student.count({ where: { courseId: course.id } })).toBe(0);
    await expect(db.course.delete({ where: { id: course.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("FK 삭제 정책: ai_threads·ai_messages의 강좌·학생은 RESTRICT, 메시지의 스레드는 CASCADE", async () => {
    const rows = await db.$queryRaw<{ conname: string; confdeltype: string }[]>`
      SELECT conname, confdeltype::text AS confdeltype FROM pg_constraint
      WHERE contype = 'f' AND conrelid IN ('ai_threads'::regclass, 'ai_messages'::regclass)`;
    const type = Object.fromEntries(rows.map((r) => [r.conname, r.confdeltype]));
    for (const name of ["ai_threads_course_id_fkey", "ai_threads_student_id_fkey", "ai_messages_course_id_fkey", "ai_messages_student_id_fkey"]) {
      expect(type[name], name).toBe("r");
    }
    expect(type["ai_messages_thread_id_course_id_student_id_fkey"]).toBe("c");
  });

  it("entry_id는 그 학생의 엔트리만 가리킨다 (복합 FK, null이면 검사 없음, RESTRICT)", async () => {
    await expect(makeThread({ entryId: "00000000-0000-4000-8000-000000000001" })).rejects.toMatchObject({ code: "P2003" });
    const template = await db.sheetTemplate.create({
      data: {
        courseId: world.courseA.id,
        title: "포트폴리오",
        mode: "portfolio",
        schemaJson: { version: 1, mode: "portfolio", layout: "rows", rowMode: "growable", columns: [{ key: "memo", label: "메모", type: "text" }] },
      },
    });
    const entry = await db.sheetEntry.create({ data: { templateId: template.id, studentId: world.studentA1.id } });
    const thread = await makeThread({ entryId: entry.id });
    expect(thread.entryId).toBe(entry.id);
    // 복합 FK: 다른 학생의 엔트리에는 붙일 수 없다
    await expect(makeThread({ studentId: world.studentA2.id, entryId: entry.id })).rejects.toMatchObject({ code: "P2003" });
    await expect(db.sheetEntry.delete({ where: { id: entry.id } })).rejects.toMatchObject({ code: "P2003" });
  });

  it("problem_id는 문항이 지워지면 null이 된다 (SET NULL)", async () => {
    const unit = await db.unit.create({ data: { courseId: world.courseA.id, chapter: "1", section: "1-1", title: "소단원" } });
    const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "문제" } });
    const thread = await makeThread({ problemId: problem.id });
    await db.problem.delete({ where: { id: problem.id } });
    expect(await db.aiThread.findUniqueOrThrow({ where: { id: thread.id } })).toMatchObject({ problemId: null });
  });
});

describe("ai_messages", () => {
  it("기본값: 토큰 0·비용 0", async () => {
    const thread = await makeThread();
    expect(await makeMessage(thread.id)).toMatchObject({ role: "user", inputTokens: 0, outputTokens: 0 });
    const reply = await makeMessage(thread.id, { role: "assistant", content: "한 걸음만 볼까요?", inputTokens: 1200, outputTokens: 120, costUsd: "0.000601" });
    expect(reply.costUsd.toString()).toBe("0.000601");
  });

  it("CHECK: 내용은 1~20000자, 토큰·비용은 0 이상", async () => {
    const thread = await makeThread();
    await expect(makeMessage(thread.id, { content: "" })).rejects.toThrow(/ai_messages_content_length/);
    await expect(makeMessage(thread.id, { content: "가".repeat(20001) })).rejects.toThrow(/ai_messages_content_length/);
    await expect(makeMessage(thread.id, { inputTokens: -1 })).rejects.toThrow(/ai_messages_tokens_nonneg/);
    await expect(makeMessage(thread.id, { outputTokens: -1 })).rejects.toThrow(/ai_messages_tokens_nonneg/);
    await expect(makeMessage(thread.id, { costUsd: "-0.000001" })).rejects.toThrow(/ai_messages_cost_nonneg/);
  });

  it("복합 FK: 메시지의 학생·강좌는 스레드의 것과 같아야 한다 (다른 학생의 스레드에 붙일 수 없다)", async () => {
    const thread = await makeThread();
    await expect(makeMessage(thread.id, { studentId: world.studentA2.id })).rejects.toMatchObject({ code: "P2003" });
    await expect(makeMessage(thread.id, { courseId: world.courseB.id })).rejects.toMatchObject({ code: "P2003" });
    await expect(makeMessage(thread.id)).resolves.toBeTruthy();
  });

  it("스레드를 지우면 메시지도 지워진다 (CASCADE)", async () => {
    const thread = await makeThread();
    await makeMessage(thread.id);
    await makeMessage(thread.id, { role: "assistant" });
    await db.aiThread.delete({ where: { id: thread.id } });
    expect(await db.aiMessage.count({ where: { threadId: thread.id } })).toBe(0);
  });

  it("학생 일일 한도 세기: 학생·오늘 이후·user 행만 센다", async () => {
    const t1 = await makeThread();
    const t2 = await makeThread({ studentId: world.studentA2.id });
    const since = new Date("2026-12-07T00:00:00+09:00");
    await makeMessage(t1.id, { createdAt: new Date("2026-12-06T23:59:00+09:00") });
    await makeMessage(t1.id, { createdAt: new Date("2026-12-07T09:00:00+09:00") });
    await makeMessage(t1.id, { role: "assistant", createdAt: new Date("2026-12-07T09:00:05+09:00") });
    await makeMessage(t2.id, { studentId: world.studentA2.id, createdAt: new Date("2026-12-07T09:30:00+09:00") });
    expect(await db.aiMessage.count({ where: { studentId: world.studentA1.id, role: "user", createdAt: { gte: since } } })).toBe(1);
  });

  it("오래된 메시지 먼저, 그다음 메시지가 없는 오래된 스레드 순으로 지울 수 있다 (보존 정리)", async () => {
    const cutoff = new Date("2026-01-01T00:00:00Z");
    const old = new Date("2025-06-01T00:00:00Z");
    const fresh = new Date("2026-06-01T00:00:00Z");
    const stale = await makeThread({ createdAt: old }); // 메시지 전부 오래됨 → 둘 다 지워진다
    const mixed = await makeThread({ createdAt: old }); // 최근 메시지가 남음 → 스레드는 남는다
    const empty = await makeThread({ createdAt: old }); // 메시지 없음 → 지워진다
    const recent = await makeThread({ createdAt: fresh });
    await makeMessage(stale.id, { createdAt: old });
    await makeMessage(mixed.id, { createdAt: old });
    await makeMessage(mixed.id, { createdAt: fresh });
    await makeMessage(recent.id, { createdAt: fresh });

    await db.$executeRaw`DELETE FROM ai_messages WHERE created_at < ${cutoff}`;
    await db.$executeRaw`
      DELETE FROM ai_threads t WHERE t.created_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM ai_messages m WHERE m.thread_id = t.id)`;

    const left = (await db.aiThread.findMany({ select: { id: true } })).map((t) => t.id).sort();
    expect(left).toEqual([mixed.id, recent.id].sort());
    expect(await db.aiMessage.count({ where: { threadId: mixed.id } })).toBe(1);
    expect(await db.aiThread.count({ where: { id: empty.id } })).toBe(0);
  });
});

describe("ai_usage_daily", () => {
  const add = (date: string, cost: string) => db.$executeRaw`
    INSERT INTO ai_usage_daily (on_date, cost_usd, request_count, updated_at)
    VALUES (${day(date)}::date, ${cost}::numeric, 1, now())
    ON CONFLICT (on_date) DO UPDATE
      SET cost_usd = ai_usage_daily.cost_usd + EXCLUDED.cost_usd, request_count = ai_usage_daily.request_count + 1, updated_at = now()`;

  it("날짜당 한 행에 upsert로 비용을 더한다", async () => {
    await add("2026-12-07", "0.0006");
    await add("2026-12-07", "0.0004");
    await add("2026-12-08", "0.5");
    const rows = await db.aiUsageDaily.findMany({ orderBy: { onDate: "asc" } });
    expect(rows.map((r) => [r.onDate.toISOString().slice(0, 10), r.costUsd.toString(), r.requestCount])).toEqual([
      ["2026-12-07", "0.001", 2],
      ["2026-12-08", "0.5", 1],
    ]);
  });

  it("CHECK: 비용·건수는 0 이상", async () => {
    await expect(db.aiUsageDaily.create({ data: { onDate: day("2026-12-09"), costUsd: "-1" } })).rejects.toThrow(/ai_usage_daily_nonneg/);
    await expect(db.aiUsageDaily.create({ data: { onDate: day("2026-12-09"), requestCount: -1 } })).rejects.toThrow(/ai_usage_daily_nonneg/);
  });

  it("메시지·스레드를 지워도 사용액은 줄지 않는다 (FK 없음)", async () => {
    const thread = await makeThread();
    await makeMessage(thread.id, { role: "assistant", costUsd: "0.01" });
    await add("2026-12-07", "0.01");
    await db.aiMessage.deleteMany({});
    await db.aiThread.deleteMany({});
    expect((await db.aiUsageDaily.findUniqueOrThrow({ where: { onDate: day("2026-12-07") } })).costUsd.toString()).toBe("0.01");
  });
});
