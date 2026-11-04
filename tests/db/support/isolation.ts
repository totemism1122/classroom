import { expect } from "vitest";
import { db } from "@/lib/db";
import { errorCode, type RouteCall, type RouteHandler } from "./auth-http";

// 교사 간 격리 표 헬퍼. 교사 A 소유 강좌의 라우트 핸들러를 교사 B 세션으로 부르면 모두 403(forbidden)이고 DB가 바뀌지 않는지 본다.
// 2~4단계의 새 라우트도 표에 한 줄씩 더해 같은 헬퍼로 확인한다. 한 줄은 라우트 모듈의 핸들러·메서드·경로·params·본문이다.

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
};

export type IsolationEnv = {
  /** 시험 파일의 라우트 호출기. 세션 토큰을 readSessionToken 대체 변수에 넣는 일은 시험 파일이 정한다(routeCaller). */
  call: (handler: RouteHandler, method: string, path: string, opts: RouteCall) => Promise<Response>;
  /** 소유 교사가 아닌 교사(B)의 세션 토큰 */
  session: string;
  /** 그 교사의 id. 거부된 요청이 이 교사의 감사 기록을 남기지 않았는지 본다. */
  teacherId: string;
  /** 요청 전후에 같아야 하는 DB 상태. 기본은 학년도·강좌·학생·로그인 시도·감사 기록 전체. */
  snapshot?: () => Promise<unknown>;
};

export const dbSnapshot = async () =>
  JSON.stringify({
    years: await db.schoolYear.findMany({ orderBy: { id: "asc" } }),
    courses: await db.course.findMany({ orderBy: { id: "asc" } }),
    students: await db.student.findMany({ orderBy: { id: "asc" } }),
    attempts: await db.loginAttempt.findMany({ orderBy: { key: "asc" } }),
    audit: await db.auditLog.findMany({ orderBy: { id: "asc" } }),
  });

export async function expectOtherTeacherForbidden(routes: IsolationRoute[], env: IsolationEnv): Promise<void> {
  expect(routes.length, "표가 비어 있다").toBeGreaterThan(0);
  const snapshot = env.snapshot ?? dbSnapshot;
  const before = await snapshot();
  for (const route of routes) {
    const res = await env.call(route.handler, route.method, route.path, {
      as: env.session,
      params: route.params,
      query: route.query,
      body: route.body,
    });
    expect(res.status, route.name).toBe(403);
    expect(await errorCode(res), route.name).toBe("forbidden");
  }
  expect(await snapshot(), "거부된 요청이 DB를 바꿨다").toBe(before);
  expect(await db.auditLog.count({ where: { actorId: env.teacherId } }), "거부된 요청이 감사 기록을 남겼다").toBe(0);
}
