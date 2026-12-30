import type { Prisma } from "@/generated/prisma/client";
import type { TeacherRole } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { courseLabel, studentLabel } from "@/lib/format";

// 감사 기록 조회 범위(ADR 0023 1·2절). audit_log에는 강좌·교사 FK가 없으므로 "지금 내 강좌 id 집합"으로 범위를 푼다.
// 조회 자체는 감사 기록으로 남기지 않는다.

type AuditScope = "courses" | "account" | "system";
type AuditQuery = {
  scope: AuditScope;
  courseId?: string;
  action?: string;
  /** 포함 하한(서울 00:00) */
  from?: Date;
  /** 미포함 상한(그다음 날 서울 00:00) */
  to?: Date;
  cursor?: { createdAt: Date; id: string };
  limit: number;
};
export type AuditItem = {
  id: string;
  createdAt: string;
  actorType: "student" | "teacher" | "system";
  actorLabel: string | null;
  courseId: string | null;
  action: string;
  target: string | null;
  meta: unknown;
  /** 과목 바꾸기의 "어느 과목의 누구로"(ADR 0038 7절). 지금 내 강좌·학생일 때만 채우고, 아니면 null. */
  detail: string | null;
};
export type AuditPage = { items: AuditItem[]; nextCursor: string | null };

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION_PREFIX = /^[a-z0-9._]{1,64}$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const SEOUL_OFFSET_MS = 9 * 3600_000;
const DAY_MS = 86_400_000;

const invalid = (message: string) => new HttpError(400, message, "invalid_request");
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

/** YYYY-MM-DD(실재하는 날짜)의 서울 00:00을 UTC 순간으로. 형식·날짜가 틀리면 null. */
function seoulMidnight(value: string): Date | null {
  const m = DATE_ONLY.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return null;
  return new Date(utc.getTime() - SEOUL_OFFSET_MS);
}

/** 서명하지 않는 불투명 문자열. 바꿔도 범위 조건은 그대로 걸리므로 범위를 넘지 못한다. */
const encodeCursor = (row: { createdAt: Date; id: string }) => Buffer.from(JSON.stringify({ t: row.createdAt.toISOString(), id: row.id })).toString("base64url");

function decodeCursor(value: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { t?: unknown; id?: unknown };
    if (typeof parsed.t === "string" && typeof parsed.id === "string" && UUID.test(parsed.id)) {
      const createdAt = new Date(parsed.t);
      if (!Number.isNaN(createdAt.getTime())) return { createdAt, id: parsed.id };
    }
  } catch {
    // 아래에서 400
  }
  throw invalid("cursor 형식이 올바르지 않습니다.");
}

/** 질의 값 검사: 형식 오류는 모두 400 invalid_request. */
function parseQuery(params: URLSearchParams): AuditQuery {
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw invalid(`${name}는 하나만 보낼 수 있습니다.`);
    return all[0];
  };
  const scope = one("scope") ?? "courses";
  if (scope !== "courses" && scope !== "account" && scope !== "system") throw invalid("scope가 올바르지 않습니다.");

  const courseId = one("courseId");
  if (courseId !== undefined && scope !== "courses") throw invalid("courseId는 내 강좌 탭에서만 쓸 수 있습니다.");

  const action = one("action");
  if (action !== undefined && !ACTION_PREFIX.test(action)) throw invalid("action 형식이 올바르지 않습니다.");

  const fromText = one("from");
  const toText = one("to");
  const from = fromText === undefined ? undefined : (seoulMidnight(fromText) ?? undefined);
  const toDay = toText === undefined ? undefined : (seoulMidnight(toText) ?? undefined);
  if ((fromText !== undefined && !from) || (toText !== undefined && !toDay)) throw invalid("날짜는 YYYY-MM-DD 형식이어야 합니다.");
  if (from && toDay && from.getTime() > toDay.getTime()) throw invalid("from이 to보다 늦습니다.");

  const cursorText = one("cursor");
  const limitText = one("limit");
  let limit = DEFAULT_LIMIT;
  if (limitText !== undefined) {
    limit = /^\d{1,3}$/.test(limitText) ? Number(limitText) : 0;
    if (limit < 1 || limit > MAX_LIMIT) throw invalid(`limit은 1~${MAX_LIMIT} 사이의 정수여야 합니다.`);
  }

  return {
    scope,
    courseId,
    action,
    from,
    to: toDay && new Date(toDay.getTime() + DAY_MS),
    cursor: cursorText === undefined ? undefined : decodeCursor(cursorText),
    limit,
  };
}

/** 범위 조건: (A) 내 강좌 · (B) 내 계정 · (C) owner의 강좌 없는 기록. courseId가 내 강좌가 아니면 403. */
async function scopeWhere(teacherId: string, query: AuditQuery): Promise<Prisma.AuditLogWhereInput> {
  if (query.scope === "system") return { courseId: null };
  if (query.scope === "account") return { courseId: null, actorType: "teacher", actorId: teacherId };
  const mine = await db.course.findMany({ where: { teacherId }, select: { id: true } }); // 같은 요청에서 구한 지금의 내 강좌 id 집합
  const ids = mine.map((c) => c.id);
  if (query.courseId !== undefined && !ids.includes(query.courseId)) throw forbidden();
  return { courseId: { in: query.courseId !== undefined ? [query.courseId] : ids } };
}

/**
 * 검사 순서(ADR 0023 2절): (가드는 호출한 쪽) → scope=system 권한 403 → 형식 400 → courseId 범위 403.
 * 교사의 scope=system은 다른 값이 틀려도 403이다.
 */
export async function queryAuditLogs(teacher: { teacherId: string; role: TeacherRole }, params: URLSearchParams): Promise<AuditPage> {
  if (params.getAll("scope").includes("system") && teacher.role !== "owner") throw forbidden();
  const query = parseQuery(params);
  const and: Prisma.AuditLogWhereInput[] = [await scopeWhere(teacher.teacherId, query)];
  if (query.action) and.push({ action: { startsWith: query.action.replaceAll("_", "\\_") } }); // LIKE의 _는 와일드카드라 이스케이프(허용 문자에 %·\는 없다)
  if (query.from || query.to) and.push({ createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } });
  if (query.cursor) {
    const { createdAt, id } = query.cursor;
    and.push({ OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] });
  }
  const rows = await db.auditLog.findMany({ where: { AND: and }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: query.limit + 1 });
  const page = rows.slice(0, query.limit);

  // actorLabel은 범위 안에서만 채운다: 학생은 지금 내 강좌의 학생일 때만(course.teacherId 조건), 교사는 본인 "나", 시스템 범위(owner)에서는 이메일.
  const switches = page.filter((r) => r.action === "student.course_switch");
  const enteredCourse = (r: (typeof page)[number]) => (r.meta as { courseId?: string } | null)?.courseId;
  const studentIds = [...new Set([...page.filter((r) => r.actorType === "student").map((r) => r.actorId), ...switches.map((r) => r.target)].filter((id) => id !== null))];
  const courseIds = [...new Set(switches.map(enteredCourse).filter((id) => id !== undefined))];
  const teacherIds = query.scope === "system" ? [...new Set(page.filter((r) => r.actorType === "teacher" && r.actorId && r.actorId !== teacher.teacherId).map((r) => r.actorId!))] : [];
  const [students, courses, teachers] = await Promise.all([
    studentIds.length ? db.student.findMany({ where: { id: { in: studentIds }, course: { teacherId: teacher.teacherId } }, select: { id: true, number: true, name: true } }) : [],
    courseIds.length ? db.course.findMany({ where: { id: { in: courseIds }, teacherId: teacher.teacherId }, select: { id: true, subject: true, grade: true, classNo: true } }) : [],
    teacherIds.length ? db.teacher.findMany({ where: { id: { in: teacherIds } }, select: { id: true, email: true } }) : [],
  ]);
  const studentLabels = new Map(students.map((s) => [s.id, studentLabel(s)]));
  const courseLabels = new Map(courses.map((c) => [c.id, courseLabel(c)]));
  const detailOf = (r: (typeof page)[number]): string | null => {
    if (r.action !== "student.course_switch") return null;
    return [courseLabels.get(enteredCourse(r) ?? ""), studentLabels.get(r.target ?? "")].filter(Boolean).join(" ") || null;
  };
  const emails = new Map(teachers.map((t) => [t.id, t.email]));
  const labelOf = (r: (typeof page)[number]): string | null => {
    if (r.actorType === "system") return "시스템";
    if (r.actorType === "student") return (r.actorId && studentLabels.get(r.actorId)) || null;
    if (r.actorId === teacher.teacherId) return "나";
    return (r.actorId && emails.get(r.actorId)) || null;
  };

  return {
    items: page.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      actorType: r.actorType,
      actorLabel: labelOf(r),
      courseId: r.courseId,
      action: r.action,
      target: r.target,
      meta: r.meta,
      detail: detailOf(r),
    })),
    nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
  };
}
