import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { linkGroupOf, lockLinkGroup, recordUnlink } from "./link-members";
import { assertWritable } from "./scope";

// 두 과목 학생 묶기(ADR 0038, 이슈 297). 교사가 확인해 묶고 풀며, 저절로 묶지 않는다. 묶는 것만으로는 아무 권한도 생기지 않는다.
// 모든 조회·쓰기에 `course: { teacherId }`(묶음은 teacherId) 조건을 건다(절대 규칙 2).

export type LinkStudent = { id: string; number: number; name: string | null; courseId: string; subject: string; grade: number; classNo: number };
export type LinkView = { id: string; members: LinkStudent[] };
export type Candidate = { name: string; homonym: boolean; students: (LinkStudent & { linkId: string | null })[] };
export type LinkOverview = {
  links: LinkView[];
  candidates: Candidate[];
  /** 손으로 골라 묶을 수 있는 학생(이름이 있는 활성 학생). */
  students: (LinkStudent & { linkId: string | null })[];
};

const STUDENT = {
  id: true,
  number: true,
  name: true,
  status: true,
  courseId: true,
  course: { select: { subject: true, grade: true, classNo: true, schoolYear: { select: { id: true, readOnly: true } } } },
  linkMembers: { select: { linkId: true } },
} satisfies Prisma.StudentSelect;
type Row = Prisma.StudentGetPayload<{ select: typeof STUDENT }>;

const toStudent = (row: Row): LinkStudent => ({
  id: row.id,
  number: row.number,
  name: row.name,
  courseId: row.courseId,
  subject: row.course.subject,
  grade: row.course.grade,
  classNo: row.course.classNo,
});
const linkIdOf = (row: Row) => row.linkMembers[0]?.linkId ?? null;

const order = (a: LinkStudent, b: LinkStudent) => a.grade - b.grade || a.classNo - b.classNo || a.number - b.number || a.subject.localeCompare(b.subject, "ko");

/** 같은 이름의 학생들 가운데 아직 묶이지 않은 사람이 있고, 다른 과목의 누군가와 더 묶을 수 있는가. */
function mergeable(rows: Row[]): boolean {
  const coursesOfLink = new Map<string, Set<string>>();
  for (const row of rows) {
    const id = linkIdOf(row);
    if (id) coursesOfLink.set(id, (coursesOfLink.get(id) ?? new Set()).add(row.courseId));
  }
  return rows.some(
    (u) => linkIdOf(u) === null && rows.some((v) => v.courseId !== u.courseId && !(linkIdOf(v) && coursesOfLink.get(linkIdOf(v)!)!.has(u.courseId))),
  );
}

export async function linkOverview(teacherId: string, schoolYearId: string): Promise<LinkOverview> {
  const rows = await db.student.findMany({ where: { course: { teacherId, schoolYearId } }, select: STUDENT });
  const links = new Map<string, LinkStudent[]>();
  for (const row of rows) {
    const id = linkIdOf(row);
    if (id) links.set(id, [...(links.get(id) ?? []), toStudent(row)]);
  }
  const named = rows.filter((r) => r.status === "active" && r.name);
  const byName = new Map<string, Row[]>();
  for (const row of named) {
    const name = row.name!.normalize("NFC").trim();
    byName.set(name, [...(byName.get(name) ?? []), row]);
  }
  const view = (row: Row) => ({ ...toStudent(row), linkId: linkIdOf(row) });
  return {
    links: [...links].map(([id, members]) => ({ id, members: members.sort(order) })).sort((a, b) => order(a.members[0], b.members[0])),
    candidates: [...byName]
      .filter(([, group]) => mergeable(group))
      .map(([name, group]) => ({ name, homonym: new Set(group.map((r) => r.courseId)).size < group.length, students: group.map(view).sort(order) }))
      .sort((a, b) => a.name.localeCompare(b.name, "ko")),
    students: named.map(view).sort(order),
  };
}

const notFound = () => new HttpError(404, "학생을 찾을 수 없습니다.");
const conflict = (message: string) => new HttpError(409, message, "conflict");
const changed = () => conflict("묶음이 그 사이 바뀌었습니다. 다시 시도해 주세요.");
const onePerCourse = () => conflict("한 과목에서는 한 명만 묶을 수 있습니다.");

/** 교사가 화면에서 확인한 학생. 이름이 그 사이 바뀌었으면(명단 다시 올리기) 묶지 않는다. */
export type LinkPick = { id: string; name: string };

/** 묶음들을 한 번에 만든다(또는 기존 묶음에 더한다). 하나라도 안 되면 모두 되돌린다. */
export async function linkStudents(teacherId: string, groups: LinkPick[][]): Promise<void> {
  const ids = groups.flat().map((p) => p.id);
  try {
    await db.$transaction(async (tx) => {
      const find = (where: string[]) => tx.student.findMany({ where: { id: { in: where }, course: { teacherId } }, select: STUDENT, orderBy: { id: "asc" } });
      const before = await find(ids);
      if (before.length !== ids.length) throw notFound();
      if (!(await lockLinkGroup(tx, teacherId, ids, before.map((r) => r.courseId)))) throw changed();
      const rows = new Map((await find(ids)).map((r) => [r.id, r]));
      if (JSON.stringify([...rows.values()]) !== JSON.stringify(before)) throw changed();
      if (groups.flat().some((p) => rows.get(p.id)!.name !== p.name)) throw conflict("학생 이름이 그 사이 바뀌었습니다. 목록을 다시 확인해 주세요.");

      const existing = await linkGroupOf(tx, teacherId, ids);
      for (const group of groups) {
        const picked = group.map((p) => rows.get(p.id)!);
        for (const row of picked) {
          assertWritable(row.course);
          if (row.status !== "active") throw conflict("비활성 학생은 묶을 수 없습니다.");
        }
        const year = picked[0].course.schoolYear.id;
        if (picked.some((r) => r.course.schoolYear.id !== year)) throw conflict("같은 학년도의 학생만 묶을 수 있습니다.");
        const linkIds = [...new Set(picked.map(linkIdOf).filter((id) => id !== null))];
        if (linkIds.length > 1) throw conflict("서로 다른 묶음에 든 학생들입니다. 먼저 한쪽을 풀어 주세요.");
        const members = existing.filter((m) => m.linkId === linkIds[0]);
        const added = picked.filter((r) => linkIdOf(r) === null);
        const courses = [...members.map((m) => m.courseId), ...added.map((r) => r.courseId)];
        if (new Set(courses).size !== courses.length) throw onePerCourse();
        if (added.length === 0) continue;
        const linkId = linkIds[0] ?? (await tx.studentLink.create({ data: { teacherId, schoolYearId: year }, select: { id: true } })).id;
        await tx.studentLinkMember.createMany({ data: added.map((r) => ({ linkId, studentId: r.id, courseId: r.courseId, teacherId, schoolYearId: year })) });
        for (const row of added) await record({ actorType: "teacher", actorId: teacherId, courseId: row.courseId, action: "student.link", target: row.id }, tx);
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw changed();
    throw error;
  }
}

/** 묶음을 푼다. 읽기 전용 학년도에서도 된다(접근을 줄이는 일). */
export async function unlinkStudents(teacherId: string, linkId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const link = await tx.studentLink.findFirst({ where: { id: linkId, teacherId }, select: { members: { where: { course: { teacherId } }, select: { studentId: true, courseId: true } } } });
    if (!link) throw new HttpError(404, "묶음을 찾을 수 없습니다.");
    if (!(await lockLinkGroup(tx, teacherId, link.members.map((m) => m.studentId), []))) throw changed();
    for (const member of link.members) await recordUnlink(tx, { teacherId }, member);
    await tx.studentLink.deleteMany({ where: { id: linkId, teacherId } });
  });
}
