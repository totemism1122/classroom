import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { requireStudent, requireTeacher } from "@/modules/auth/guards";
import { sessionTokenFrom } from "@/modules/auth/request-session";
import { SESSION_COOKIE } from "@/modules/auth/session";

// DB의 CHECK 제약이 막아 주는 불가능한 조합(학생 세션의 mfa_pending, 학생 id가 붙은 교사 세션)이
// 혹시 생기더라도 가드가 한 번 더 거부하는지 확인한다(방어 심층화). findActiveSession만 대체한다.
const mocks = vi.hoisted(() => ({ session: undefined as unknown }));
vi.mock("@/modules/auth/request-session", async (orig) => ({
  ...(await orig<typeof import("@/modules/auth/request-session")>()),
  readSessionToken: async () => "any-token",
}));
vi.mock("@/modules/auth/session", async (orig) => ({
  ...(await orig<typeof import("@/modules/auth/session")>()),
  findActiveSession: async () => mocks.session,
}));

const base = { id: "s1", expiresAt: new Date(), lastSeenAt: new Date(), revokedAt: null };
const student = { courseId: "c1", status: "active" };
const teacher = { role: "owner" };

beforeEach(() => {
  mocks.session = undefined;
});

describe("가드 방어 심층화", () => {
  it("mfa_pending 표지가 붙은 세션은 학생 가드에서 403", async () => {
    mocks.session = { ...base, studentId: "st1", teacherId: null, mfaPending: true, student, teacher: null };
    await expect(requireStudent()).rejects.toMatchObject({ status: 403 });
  });

  it("학생 id가 붙은 세션은 교사 가드에서 403", async () => {
    mocks.session = { ...base, studentId: "st1", teacherId: "t1", mfaPending: false, student, teacher };
    await expect(requireTeacher()).rejects.toMatchObject({ status: 403 });
  });

  it("정상 조합은 통과한다 (위 시험이 가드 자체의 오작동 때문이 아님을 보인다)", async () => {
    mocks.session = { ...base, studentId: "st1", teacherId: null, mfaPending: false, student, teacher: null };
    await expect(requireStudent()).resolves.toMatchObject({ studentId: "st1", courseId: "c1" });
    mocks.session = { ...base, studentId: null, teacherId: "t1", mfaPending: false, student: null, teacher };
    await expect(requireTeacher()).resolves.toMatchObject({ teacherId: "t1", role: "owner" });
  });
});

describe("요청 쿠키에서 세션 토큰 읽기 (모킹 없이 Next의 실제 쿠키 파서)", () => {
  const cookies = (header: string) => new NextRequest("https://localhost/api/me", { headers: { cookie: header } }).cookies;

  it("실제 쿠키 이름(__Host-classroom_session)의 값을 읽는다", () => {
    expect(SESSION_COOKIE).toBe("__Host-classroom_session");
    expect(sessionTokenFrom(cookies(`other=1; ${SESSION_COOKIE}=tok_en-123; theme=dark`))).toBe("tok_en-123");
  });

  it("이름이 다르거나 값이 비어 있으면 undefined", () => {
    expect(sessionTokenFrom(cookies("classroom_session=abc"))).toBeUndefined();
    expect(sessionTokenFrom(cookies(`${SESSION_COOKIE}=`))).toBeUndefined();
    expect(sessionTokenFrom(cookies("a=b"))).toBeUndefined();
  });
});
