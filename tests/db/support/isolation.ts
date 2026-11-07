import { expect } from "vitest";
import { db } from "@/lib/db";
import { findActiveSession } from "@/modules/auth/session";
import { errorCode, type RouteCall, type RouteHandler } from "./auth-http";
import { listAppTables } from "./reset";

// 교사 간 격리 표 헬퍼. 교사 A 소유 강좌의 라우트 핸들러를 교사 B 세션으로 부르면 모두 403(forbidden)이고 DB가 바뀌지 않는지 본다.
// 2~4단계의 새 라우트도 표에 한 줄씩 더해 같은 헬퍼로 확인한다. 한 줄은 라우트 모듈의 핸들러·메서드·경로·params·본문이다.
//
// 앱의 403은 이유와 상관없이 모두 code가 forbidden이다(임시 비밀번호 교체 전 교사·비활성 교사·학생 세션·UUID 오류·비소유·출처 검사). 그래서 403만 보면
// "소유권 때문에 거부됐다"를 증명하지 못한다. 이 헬퍼는 세 가지로 그 이유를 좁힌다.
//  1. 넘긴 세션이 정상 교사 세션인지(env.teacherId의 것, 교체 전 아님, 비활성 아님, 학생 아님)
//  2. 각 줄의 강좌가 그 교사 소유가 아닌지
//  3. ownerSession을 주면 같은 줄을 소유 교사로 불러 403이 아닌지(양성 대조: 핸들러·메서드·경로가 어긋나 항상 403이 나는 줄을 잡는다)

export type IsolationRoute = {
  /** 실패 메시지에 쓰는 이름 */
  name: string;
  /** 라우트 모듈이 내보낸 핸들러 (예: GET as courseGet) */
  handler: RouteHandler;
  method: string;
  /** 요청 경로 (소유 교사의 강좌·학생 id가 이미 들어간 값) */
  path: string;
  params?: Record<string, string>;
  query?: string;
  body?: unknown;
  /** 소유 교사로 부르는 양성 대조에서만 쓰는 본문. 본문이 다른 교사의 강좌를 가리키는 줄(이동)에 쓴다. */
  ownerBody?: unknown;
  /** 본문도 Content-Type도 없는 POST (RouteCall.empty) */
  empty?: boolean;
};

export type IsolationEnv = {
  /** 시험 파일의 라우트 호출기. 세션 토큰을 readSessionToken 대체 변수에 넣는 일은 시험 파일이 정한다(routeCaller). */
  call: (handler: RouteHandler, method: string, path: string, opts: RouteCall) => Promise<Response>;
  /** 소유 교사가 아닌 교사(B)의 세션 토큰 */
  session: string;
  /** 그 교사(B)의 id */
  teacherId: string;
  /** 표의 강좌를 소유한 교사(A)의 세션. 주면 B 검사가 끝난 뒤 같은 줄을 이 세션으로 불러 403이 아님을 확인한다(요청이 DB를 바꿀 수 있다). */
  ownerSession?: string;
};

// 요청이 바꿀 수 없어야 하는 값이 아닌 열(읽기만 해도 갱신된다).
const NOISE_COLUMNS = "ARRAY['last_seen_at']::text[]";

/** 앱 표 전체의 행을 문자열로 뜬다. 표 목록은 DB에서 읽으므로 새 표(열람 기록 등)가 자동으로 들어온다. */
export async function dbSnapshot(): Promise<string> {
  const snapshot: Record<string, string[]> = {};
  for (const table of await listAppTables()) {
    const rows = await db.$queryRawUnsafe<{ row: unknown }[]>(`SELECT to_jsonb(t) - ${NOISE_COLUMNS} AS row FROM "${table}" t`);
    snapshot[table] = rows.map((r) => JSON.stringify(r.row)).sort();
  }
  return JSON.stringify(snapshot);
}

async function expectProperTeacherSession(env: IsolationEnv): Promise<void> {
  const session = await findActiveSession(env.session);
  expect(session, "세션이 유효하지 않다(401이 아니라 소유권 403을 보려는 시험이다)").not.toBeNull();
  expect(session!.studentId, "학생 세션이다").toBeNull();
  expect(session!.teacherId, "env.teacherId의 세션이 아니다").toBe(env.teacherId);
  expect(session!.teacher?.mustChangePassword ?? false, "임시 비밀번호 교체 전 교사는 소유권과 상관없이 403이다").toBe(false);
  expect(session!.teacher?.disabledAt ?? null, "비활성 교사는 소유권과 상관없이 403이다").toBeNull();
}

export async function expectOtherTeacherForbidden(routes: IsolationRoute[], env: IsolationEnv): Promise<void> {
  expect(routes.length, "표가 비어 있다").toBeGreaterThan(0);
  await expectProperTeacherSession(env);
  for (const route of routes) {
    const courseId = route.params?.courseId;
    if (!courseId) continue;
    const course = await db.course.findUnique({ where: { id: courseId }, select: { teacherId: true } });
    expect(course, `${route.name}: 강좌가 없다(없는 강좌의 403은 소유권을 증명하지 않는다)`).not.toBeNull();
    expect(course!.teacherId, `${route.name}: 이 강좌는 env.teacherId 소유다(소유 교사의 요청은 거부되지 않는다)`).not.toBe(env.teacherId);
  }

  const before = await dbSnapshot();
  for (const route of routes) {
    const res = await env.call(route.handler, route.method, route.path, {
      as: env.session,
      params: route.params,
      query: route.query,
      body: route.body,
      empty: route.empty,
    });
    expect(res.status, route.name).toBe(403);
    expect(await errorCode(res), route.name).toBe("forbidden");
  }
  expect(await dbSnapshot(), "거부된 요청이 DB를 바꿨다").toBe(before);

  if (!env.ownerSession) return;
  // 양성 대조는 쓰기를 할 수 있으므로 위 비교가 끝난 뒤에 한다.
  for (const route of routes) {
    const res = await env.call(route.handler, route.method, route.path, {
      as: env.ownerSession,
      params: route.params,
      query: route.query,
      body: "ownerBody" in route ? route.ownerBody : route.body,
      empty: route.empty,
    });
    expect(res.status, `${route.name}: 양성 대조(소유 교사)가 403이다. 핸들러·메서드·경로·params가 어긋난 줄이다`).not.toBe(403);
  }
}
