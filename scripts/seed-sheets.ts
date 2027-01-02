// 시드의 시트 데이터: 관문 시나리오 템플릿 3종(수행평가 고정 행·포트폴리오 가변 행·이미지 제출)과 관찰기록 표 1종, 상태가 섞인 가상 엔트리.
// 모두 실제 서비스 함수(첫 저장·자동 저장·제출·재작성 허용·채점·메모·사진 올리기)로 만든다: 상태·시각·version·스냅숏·감사 기록이 서비스 규칙 그대로다.
// 서비스는 teacherId·courseId·studentId만 받으므로 세션 없이 부른다. 시드는 시드 교사의 1반(학생01…)에만 만든다.
// 다시 실행할 때 지우는 쪽은 clearSheetSeed다: 외래 키가 RESTRICT라 첨부(행) → 엔트리(버전·메모는 CASCADE) → 템플릿 순서다(ADR 0022 1절).
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { addDays, seoulInstant, today } from "@/lib/time";
import { setExtension } from "@/modules/access/deadlines";
import { limitKey } from "@/modules/auth/rate-limit";
import { addAttachment, addFirstAttachment, deleteAttachment } from "@/modules/sheets/attachments";
import { saveNote } from "@/modules/sheets/cell-notes";
import { loadOwnEntry, createFirstEntry, saveEntryChanges, submitEntry, type Scope } from "@/modules/sheets/entries";
import type { EntryChanges } from "@/modules/sheets/entry-changes";
import { createTemplate, updateTemplate } from "@/modules/sheets/templates";
import { createTeacherEntry } from "@/modules/sheets/teacher-entries";
import { gradeEntry, reopenEntry, saveTeacherChanges } from "@/modules/sheets/teacher-writes";
import type { TeacherChanges } from "@/modules/sheets/teacher-input";
import type { SheetMode, TemplateSchema } from "@/modules/sheets/types";
import { makePhoto } from "./seed-photos";
import {
  ASSESSMENT_ROWS,
  IMAGES_ROWS,
  IMAGES_SCHEMA,
  OBSERVATION_SCHEMA,
  PORTFOLIO_SCHEMA,
  TEMPLATE_TITLES,
  assessmentSchema,
  type SeedTemplateKey,
} from "./seed-sheet-templates";

type Owner = { teacherId: string; courseId: string };
type SeedTemplate = { key: SeedTemplateKey; id: string; mode: SheetMode; schema: TemplateSchema; observation: boolean };
type Cell = [rowId: string, key: string, value: unknown];

export type SheetSeedReport = {
  templates: { key: SeedTemplateKey; id: string; title: string; mode: SheetMode; /** 학생 화면에 나오는가(관찰기록 표는 아님) */ studentVisible: boolean }[];
  /** 템플릿별 학생 번호 → 만든 상태(화면 확인용 표) */
  states: Record<SeedTemplateKey, { number: number; label: string }[]>;
  entries: number;
  attachments: number;
};

// ---- 다시 실행할 때 지우기 ----

/**
 * 이전 시드 강좌들의 시트 데이터를 지운다: 첨부 행 → 엔트리(버전 스냅숏·셀 메모는 CASCADE) → 템플릿 순서(RESTRICT).
 * 결정 Q로 제출본에만 남은 사진도 첨부 행이라 함께 지워진다. 돌려주는 저장 키의 파일은 호출자가 트랜잭션을 커밋한 뒤에 지운다.
 * 학생·강좌를 지우기 전에 불러야 한다(엔트리·첨부·메모가 학생에게 RESTRICT).
 */
export async function clearSheetSeed(tx: Prisma.TransactionClient, courseIds: string[], scope: { year: number; emails: string[] }): Promise<string[]> {
  // 넘겨받은 id가 시드 범위(시드 학년도·시드 교사)의 강좌일 때만 지운다: 잘못된 id가 와도 다른 강좌의 데이터는 건드리지 않는다.
  const seedCourse = { id: { in: courseIds }, schoolYear: { year: scope.year }, teacher: { email: { in: scope.emails } } };
  const inCourses = { template: { course: seedCourse } };
  // 사진 올리기의 분당 한도 기록(login_attempts)도 학생과 함께 지운다.
  const students = await tx.student.findMany({ where: { course: seedCourse }, select: { id: true } });
  await tx.loginAttempt.deleteMany({ where: { key: { in: students.map((s) => limitKey("student:attachment-upload", s.id)) } } });
  const attachments = await tx.entryAttachment.findMany({ where: { entry: inCourses }, select: { storageKey: true } });
  await tx.entryAttachment.deleteMany({ where: { entry: inCourses } });
  await tx.sheetEntry.deleteMany({ where: inCourses });
  await tx.sheetTemplate.deleteMany({ where: { course: seedCourse } });
  return attachments.map((a) => a.storageKey);
}

// ---- 만들기 도구 ----

const changes = (cells: Cell[], addRows: string[] = []): EntryChanges => ({
  cells: cells.map(([rowId, key, value]) => ({ rowId, key, value })),
  rows: { add: addRows, remove: [], order: [] },
});
const teacherChanges = (cells: Cell[], score?: number): TeacherChanges => ({ cells: cells.map(([rowId, key, value]) => ({ rowId, key, value })), score });

const rowIds = (count: number) => Array.from({ length: count }, (_, i) => `r${i + 1}`);

async function createSeedTemplate(owner: Owner, key: SeedTemplateKey, schema: TemplateSchema, observation = false): Promise<SeedTemplate> {
  const created = await createTemplate(owner.teacherId, owner.courseId, { title: TEMPLATE_TITLES[key], schema });
  await updateTemplate(owner.teacherId, owner.courseId, created.id, { published: true });
  return { key, id: created.id, mode: schema.mode, schema, observation };
}

/** 학생이 사진 한 장을 올린다(엔트리가 없으면 첫 사진이 엔트리를 만든다). 올린 첨부 id를 돌려준다. */
async function uploadPhoto(scope: Scope, template: SeedTemplate, rowId: string, columnKey: string): Promise<string> {
  const number = (await db.entryAttachment.count()) + 1; // 사진마다 색과 이름이 다르면 된다
  const png = makePhoto(number);
  const req = new Request("http://seed.invalid/", { method: "POST", body: new Uint8Array(png), headers: { "content-length": String(png.length) } });
  const slot = { column: columnKey, row: rowId, name: `photo-${number}.png` };
  const existing = await db.sheetEntry.findFirst({ where: { templateId: template.id, studentId: scope.studentId, template: { courseId: scope.courseId } }, select: { id: true } });
  if (!existing) return (await addFirstAttachment(scope, { id: template.id, mode: template.mode, schemaJson: template.schema }, slot, req)).attachment.id;
  return (await addAttachment(scope, await loadOwnEntry(scope.studentId, scope.courseId, existing.id), slot, req)).id;
}

/** 이 학생의 이 템플릿 엔트리 id와 현재 version. */
async function currentEntry(scope: Scope, templateId: string): Promise<{ id: string; version: number }> {
  return db.sheetEntry.findFirstOrThrow({ where: { templateId, studentId: scope.studentId, template: { courseId: scope.courseId } }, select: { id: true, version: true } });
}

// ---- 시나리오 ----

const RESULTS = ["맞음", "틀림", "모르겠음"];
const solution = (n: number, r: number) => `${r}번 풀이(학생${String(n).padStart(2, "0")}): 꼭짓점의 좌표를 구한 뒤 축의 방정식을 세워 정리했습니다.`;
const FEEDBACKS = ["풀이 과정이 또렷합니다.", "식 정리에서 부호를 한 번 더 확인해 보세요.", "그래프를 함께 그리면 더 좋습니다."];

/** 수행평가 고정 행: 번호별 상태. rows는 채울 행 수. */
async function seedAssessment(owner: Owner, scopeOf: (n: number) => Scope, t: SeedTemplate): Promise<{ number: number; label: string }[]> {
  const states: { number: number; label: string }[] = [];
  const fill = (n: number, rows: number): Cell[] => rowIds(rows).flatMap((r, i): Cell[] => [[r, "solution", solution(n, i + 1)], [r, "result", RESULTS[(n + i) % 3]]]);
  const submitted = async (n: number) => {
    const scope = scopeOf(n);
    const first = await createFirstEntry(scope, t.id, t.mode, changes(fill(n, ASSESSMENT_ROWS)));
    return { scope, view: await submitEntry(scope, first.id!, null) };
  };
  const scoreCells = (n: number): Cell[] => rowIds(ASSESSMENT_ROWS).flatMap((r, i): Cell[] => [[r, "score", ((n + i) % 3) + 8], [r, "feedback", FEEDBACKS[(n + i) % 3]]]);
  const total = (n: number) => rowIds(ASSESSMENT_ROWS).reduce((sum, _, i) => sum + ((n + i) % 3) + 8, 0);

  // 채점 완료 3명. 02번은 채점 뒤 의견을 한 번 더 고친다(regrade 스냅숏). 01번은 셀 메모도 있다.
  for (const n of [1, 2, 3]) {
    const { view } = await submitted(n);
    const saved = await saveTeacherChanges(owner.teacherId, owner.courseId, view.id!, view.version, teacherChanges(scoreCells(n), total(n)));
    const graded = await gradeEntry(owner.teacherId, owner.courseId, view.id!, saved.version);
    if (n === 1) await saveNote(owner.teacherId, owner.courseId, view.id!, { rowId: "r2", key: "solution", body: "식 정리 과정을 한 줄 더 써 주면 좋겠어요." });
    if (n === 2) await saveTeacherChanges(owner.teacherId, owner.courseId, view.id!, graded.version, teacherChanges([["r1", "feedback", "다시 보니 아주 잘 풀었습니다."]]));
    states.push({ number: n, label: n === 2 ? "채점 완료(채점 뒤 의견 수정)" : n === 1 ? "채점 완료(셀 메모)" : "채점 완료" });
  }
  // 제출 3명(채점 전)
  for (const n of [4, 5, 6]) {
    const { view } = await submitted(n);
    if (n === 4) await saveNote(owner.teacherId, owner.courseId, view.id!, { rowId: "r1", key: "solution", body: "문항의 조건을 풀이 첫 줄에 옮겨 쓰면 좋습니다." });
    states.push({ number: n, label: n === 4 ? "제출(셀 메모)" : "제출" });
  }
  // 재작성 허용 이력: 제출 → 교사가 재작성 허용 → 미제출 상태로 돌아와 고치는 중
  {
    const { scope, view } = await submitted(7);
    await reopenEntry(owner.teacherId, owner.courseId, view.id!);
    const reopened = await currentEntry(scope, t.id);
    await saveEntryChanges(scope, reopened.id, reopened.version, changes([["r3", "solution", `${solution(7, 3)} (고쳐 쓰는 중)`]]));
    states.push({ number: 7, label: "재작성 허용 뒤 임시저장" });
  }
  // 미제출 임시저장: 일부 행만 채움. 08번은 교사가 미리 점수·의견을 적어 둔 상태(결정 I)
  for (const [n, rows] of [[8, 2], [9, 3], [10, 1], [11, 4]] as const) {
    const scope = scopeOf(n);
    const created = await createFirstEntry(scope, t.id, t.mode, changes(fill(n, rows)));
    if (n === 8) await saveTeacherChanges(owner.teacherId, owner.courseId, created.id!, created.version, teacherChanges([["r1", "score", 9], ["r1", "feedback", "제출하면 채점하겠습니다."]], 9));
    states.push({ number: n, label: `임시저장(${rows}/${ASSESSMENT_ROWS}행)${n === 8 ? ", 교사 점수·의견 있음" : ""}` });
  }
  // 교사가 만든 빈 엔트리
  await createTeacherEntry(owner.teacherId, owner.courseId, t.id, scopeOf(12).studentId);
  states.push({ number: 12, label: "빈 엔트리(empty)" });
  states.push({ number: 13, label: "엔트리 없음(미작성) — 13번 이후 모두" });
  return states;
}

/** 포트폴리오 가변 행: 학생이 날짜별 일지를 쌓는다. 제출·채점이 없어 draft와 empty뿐이다. */
async function seedPortfolio(owner: Owner, scopeOf: (n: number) => Scope, t: SeedTemplate): Promise<{ number: number; label: string }[]> {
  const states: { number: number; label: string }[] = [];
  for (let n = 1; n <= 8; n++) {
    const scope = scopeOf(n);
    const ids = Array.from({ length: (n % 4) + 1 }, (_, i) => `seed-${n}-${i + 1}`);
    const cells = ids.flatMap((id, i): Cell[] => [
      [id, "day", `2027-03-${String(8 + i * 7).padStart(2, "0")}`],
      [id, "activity", i === 0 ? "이차함수 그래프 그리기" : i === 1 ? "연습문제 풀이" : "모둠 토의"],
      [id, "reflection", `학생${String(n).padStart(2, "0")}의 ${i + 1}번째 기록: 꼭짓점이 움직이는 모습을 직접 그려 보며 이해했습니다.`],
    ]);
    const created = await createFirstEntry(scope, t.id, t.mode, changes(cells, ids));
    let label = `일지 ${ids.length}줄`;
    if (n <= 3) {
      const photo = await uploadPhoto(scope, t, ids[0], "photo");
      const second = n === 2 ? await uploadPhoto(scope, t, ids[0], "photo") : null;
      const saved = await currentEntry(scope, t.id);
      await saveEntryChanges(scope, saved.id, saved.version, changes([[ids[0], "photo", second ? [photo, second] : [photo]]]));
      label += n === 2 ? ", 사진 2장" : ", 사진 1장";
    }
    if (n <= 2) {
      const saved = await currentEntry(scope, t.id);
      await saveTeacherChanges(owner.teacherId, owner.courseId, created.id!, saved.version, teacherChanges([[ids[0], "comment", "꾸준히 기록하고 있어요."]]));
      label += ", 교사 의견";
    }
    if (n === 3) {
      await saveNote(owner.teacherId, owner.courseId, created.id!, { rowId: ids[0], key: "reflection", body: "느낀 점을 한 문장 더 구체적으로 써 보세요." });
      label += ", 셀 메모";
    }
    states.push({ number: n, label });
  }
  await createTeacherEntry(owner.teacherId, owner.courseId, t.id, scopeOf(9).studentId);
  states.push({ number: 9, label: "빈 엔트리(empty)" });
  states.push({ number: 10, label: "엔트리 없음(미작성) — 10번 이후 모두" });
  return states;
}

/** 이미지 제출 고정 행: 행마다 풀이 사진(1~3장, 필수). 05번은 제출본에만 남은 사진(결정 Q)이 있다. */
async function seedImages(owner: Owner, scopeOf: (n: number) => Scope, t: SeedTemplate): Promise<{ number: number; label: string }[]> {
  const states: { number: number; label: string }[] = [];
  /** 행마다 사진을 올려 셀에 붙인다. counts[i]는 i번째 행의 장수. */
  const withPhotos = async (n: number, counts: number[], caption = true) => {
    const scope = scopeOf(n);
    const cells: Cell[] = [];
    for (const [i, count] of counts.entries()) {
      const row = `r${i + 1}`;
      const ids: string[] = [];
      for (let k = 0; k < count; k++) ids.push(await uploadPhoto(scope, t, row, "photos"));
      cells.push([row, "photos", ids]);
      if (caption) cells.push([row, "caption", `${i + 1}번 풀이를 찍었습니다.`]);
    }
    const entry = await currentEntry(scope, t.id);
    return { scope, view: await saveEntryChanges(scope, entry.id, entry.version, changes(cells)), ids: cells.filter(([, key]) => key === "photos").flatMap(([, , v]) => v as string[]) };
  };
  const full = (n: number) => Array.from({ length: IMAGES_ROWS }, (_, i) => ((n + i) % 3) + 1);

  for (const n of [1, 2]) {
    const { scope, view } = await withPhotos(n, full(n));
    const submittedView = await submitEntry(scope, view.id!, null);
    const saved = await saveTeacherChanges(owner.teacherId, owner.courseId, view.id!, submittedView.version, teacherChanges([["r1", "score", 9], ["r2", "score", 8], ["r1", "feedback", "사진이 또렷합니다."]], 17));
    await gradeEntry(owner.teacherId, owner.courseId, view.id!, saved.version);
    states.push({ number: n, label: "채점 완료(사진 포함)" });
  }
  for (const n of [3, 4]) {
    const { scope, view } = await withPhotos(n, full(n));
    await submitEntry(scope, view.id!, null);
    states.push({ number: n, label: "제출(사진 포함)" });
  }
  {
    // 제출 → 재작성 허용 → 학생이 사진 한 장을 지움: 셀에서는 빠지지만 제출본이 가리켜 첨부 행·파일은 남는다(결정 Q)
    const { scope, view, ids } = await withPhotos(5, [3, 2]);
    await submitEntry(scope, view.id!, null);
    await reopenEntry(owner.teacherId, owner.courseId, view.id!);
    await deleteAttachment(scope, view.id!, ids[0]);
    states.push({ number: 5, label: "재작성 허용 뒤 사진 1장 삭제(제출본에 보존된 사진)" });
  }
  for (const n of [6, 7]) {
    await withPhotos(n, [n - 5, 1]);
    states.push({ number: n, label: "임시저장(사진만)" });
  }
  {
    // 사진 없이 설명만 쓴 임시저장
    const scope = scopeOf(8);
    await createFirstEntry(scope, t.id, t.mode, changes([["r1", "caption", "사진은 아직 못 찍었습니다."]]));
    states.push({ number: 8, label: "임시저장(사진 없음)" });
  }
  states.push({ number: 9, label: "엔트리 없음(미작성) — 9번 이후 모두" });
  return states;
}

/** 관찰기록 표: 교사가 학생마다 한 줄을 적고 '기록 완료'(graded)로 확정한다(결정 H). */
async function seedObservation(owner: Owner, scopeOf: (n: number) => Scope, t: SeedTemplate): Promise<{ number: number; label: string }[]> {
  const states: { number: number; label: string }[] = [];
  const write = async (n: number, engagement: string) => {
    const created = await createTeacherEntry(owner.teacherId, owner.courseId, t.id, scopeOf(n).studentId);
    return saveTeacherChanges(owner.teacherId, owner.courseId, created.id, created.version, teacherChanges([["r1", "engagement", engagement], ["r1", "note", `학생${String(n).padStart(2, "0")}: 모둠 활동에서 의견을 적극적으로 냈습니다.`]]));
  };
  for (const n of [1, 2, 3]) {
    const saved = await write(n, "상");
    await gradeEntry(owner.teacherId, owner.courseId, saved.id, saved.version);
    states.push({ number: n, label: "기록 완료(graded)" });
  }
  for (const n of [4, 5]) {
    await write(n, "중");
    states.push({ number: n, label: "기록 중(draft)" });
  }
  await createTeacherEntry(owner.teacherId, owner.courseId, t.id, scopeOf(6).studentId);
  states.push({ number: 6, label: "기록 없음(empty)" });
  states.push({ number: 7, label: "엔트리 없음 — 7번 이후 모두" });
  return states;
}

/**
 * 시드 교사의 1반에 템플릿 4종과 가상 엔트리를 만든다. 문항은 그 강좌의 공개 문항 5개를 수행평가의 행별 지정(결정 T)에 쓴다(seedContent가 먼저 돌아야 한다).
 * 이미 시트 데이터가 있으면 안 된다(다시 실행은 clearSheetSeed가 먼저 비운다).
 */
export async function seedSheets(owner: Owner): Promise<SheetSeedReport> {
  const problems = await db.problem.findMany({
    where: { published: true, unit: { courseId: owner.courseId, course: { teacherId: owner.teacherId } } },
    orderBy: [{ unit: { sort: "asc" } }, { difficulty: "asc" }, { sort: "asc" }],
    select: { id: true },
    take: ASSESSMENT_ROWS,
  });
  const students = await db.student.findMany({ where: { courseId: owner.courseId, course: { teacherId: owner.teacherId } }, select: { id: true, number: true } });
  const idOf = new Map(students.map((s) => [s.number, s.id]));
  const scopeOf = (n: number): Scope => {
    const studentId = idOf.get(n);
    if (!studentId) throw new Error(`시드 1반에 ${n}번 학생이 없습니다.`);
    return { studentId, courseId: owner.courseId };
  };

  const assessment = await createSeedTemplate(owner, "assessment", assessmentSchema(problems.map((p) => p.id)));
  const portfolio = await createSeedTemplate(owner, "portfolio", PORTFOLIO_SCHEMA);
  const images = await createSeedTemplate(owner, "images", IMAGES_SCHEMA);
  const observation = await createSeedTemplate(owner, "observation", OBSERVATION_SCHEMA, true);

  const states: SheetSeedReport["states"] = {
    assessment: await seedAssessment(owner, scopeOf, assessment),
    portfolio: await seedPortfolio(owner, scopeOf, portfolio),
    images: await seedImages(owner, scopeOf, images),
    observation: await seedObservation(owner, scopeOf, observation),
  };
  // 과제 마감(ADR 0027): 수행평가는 2주 뒤 17:00, 임시저장 중인 9번은 하루 연장.
  const due = seoulInstant(addDays(today(), 14), 17 * 3600);
  await updateTemplate(owner.teacherId, owner.courseId, assessment.id, { dueAt: due });
  await setExtension(owner.teacherId, owner.courseId, assessment.id, scopeOf(9).studentId, seoulInstant(addDays(today(), 15), 17 * 3600));
  const all = [assessment, portfolio, images, observation];
  return {
    templates: all.map((t) => ({ key: t.key, id: t.id, title: TEMPLATE_TITLES[t.key], mode: t.mode, studentVisible: !t.observation })),
    states,
    entries: await db.sheetEntry.count({ where: { template: { courseId: owner.courseId, course: { teacherId: owner.teacherId } } } }),
    attachments: await db.entryAttachment.count({ where: { entry: { template: { courseId: owner.courseId } } } }),
  };
}
