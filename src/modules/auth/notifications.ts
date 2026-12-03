import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";

// 교사 알림 조회·읽음 처리(ADR 0023 3절). 모든 조회·갱신은 아래 범위 조건을 거친다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 100;

const invalid = (message: string) => new HttpError(400, message, "invalid_request");
// 범위 밖 id·없는 id·형식 오류는 같은 응답이다(존재 여부를 흘리지 않는다).
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

/** 교사 T가 보는 알림: 받는 사람이 T이고, 강좌가 지금 T의 것이거나 강좌·학생이 없는 개인 알림. 지운 강좌(course_id null, student_id 있음)는 빠진다. */
export function scopeOf(teacherId: string): Prisma.NotificationWhereInput {
  return { teacherId, OR: [{ course: { teacherId } }, { courseId: null, studentId: null }] };
}

export type NotificationView = {
  id: string;
  kind: string;
  body: string;
  courseId: string | null;
  studentId: string | null;
  createdAt: Date;
  readAt: Date | null;
};

export type NotificationPage = { items: NotificationView[]; nextCursor: string | null; unreadCount: number };

export type NotificationQuery = { unreadOnly: boolean; cursor: string | null; limit: number };

/** 질의 문자열 검사. 형식 오류는 400 invalid_request. */
export function parseQuery(params: URLSearchParams): NotificationQuery {
  const unread = params.get("unread");
  if (unread !== null && unread !== "1") throw invalid("unread 값이 올바르지 않습니다.");
  const rawLimit = params.get("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) > MAX_LIMIT) throw invalid(`limit은 0~${MAX_LIMIT} 사이의 정수여야 합니다.`);
    limit = Number(rawLimit);
  }
  const cursor = params.get("cursor");
  if (cursor !== null) decodeCursor(cursor);
  return { unreadOnly: unread === "1", cursor, limit };
}

const encodeCursor = (row: { createdAt: Date; id: string }) => Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [iso, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const createdAt = new Date(iso ?? "");
  if (rest.length > 0 || id === undefined || !UUID.test(id) || Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) {
    throw invalid("cursor가 올바르지 않습니다.");
  }
  return { createdAt, id };
}

export async function listNotifications(teacherId: string, query: NotificationQuery): Promise<NotificationPage> {
  const unreadCount = await db.notification.count({ where: { AND: [scopeOf(teacherId), { readAt: null }] } });
  if (query.limit === 0) return { items: [], nextCursor: null, unreadCount };
  const filters: Prisma.NotificationWhereInput[] = [scopeOf(teacherId)];
  if (query.unreadOnly) filters.push({ readAt: null });
  if (query.cursor !== null) {
    const { createdAt, id } = decodeCursor(query.cursor);
    filters.push({ OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] });
  }
  const rows = await db.notification.findMany({
    where: { AND: filters },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    select: { id: true, kind: true, body: true, courseId: true, studentId: true, createdAt: true, readAt: true },
  });
  const items = rows.slice(0, query.limit);
  return { items, nextCursor: rows.length > query.limit ? encodeCursor(items[items.length - 1]) : null, unreadCount };
}

/** 이미 읽은 알림은 기존 read_at을 그대로 돌려준다(덮어쓰지 않는다). 범위 밖이면 403. */
export async function markRead(teacherId: string, id: string, at: Date): Promise<{ id: string; readAt: Date }> {
  if (!UUID.test(id)) throw forbidden();
  const where = { AND: [scopeOf(teacherId), { id }] };
  const { count } = await db.notification.updateMany({ where: { AND: [...where.AND, { readAt: null }] }, data: { readAt: at } });
  if (count > 0) return { id, readAt: at };
  const existing = await db.notification.findFirst({ where, select: { readAt: true } });
  if (!existing?.readAt) throw forbidden();
  return { id, readAt: existing.readAt };
}

export async function markAllRead(teacherId: string, at: Date): Promise<number> {
  const { count } = await db.notification.updateMany({ where: { AND: [scopeOf(teacherId), { readAt: null }] }, data: { readAt: at } });
  return count;
}
