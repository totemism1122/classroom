import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/errors";

// 서버 컴포넌트(페이지·레이아웃)용 가드 래퍼: 가드가 실패하면 로그인 화면으로 보낸다. 가드 자체의 판정은 tests/db/guards.test.ts가 맡는다.
const requireStudent = vi.fn();
const requireTeacher = vi.fn();
const redirect = vi.fn((to: string): never => {
  throw new Error(`NEXT_REDIRECT:${to}`);
});

const requireOwner = vi.fn();
const forbidden = vi.fn((): never => {
  throw new Error("NEXT_FORBIDDEN");
});

vi.mock("@/modules/auth/guards", () => ({ requireStudent, requireTeacher, requireOwner }));
vi.mock("next/navigation", () => ({ redirect, forbidden }));

const { redirectSignedInStudent, requireCoursePage, requireOwnerPage, requireStudentPage, requireTeacherPage } = await import("@/modules/auth/page-guards");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("requireStudentPage", () => {
  it("통과하면 가드의 반환값을 그대로 돌려준다", async () => {
    const ctx = { studentId: "s1", courseId: "c1", sessionId: "x" };
    requireStudent.mockResolvedValue(ctx);
    await expect(requireStudentPage("c1")).resolves.toBe(ctx);
    expect(requireStudent).toHaveBeenCalledWith("c1");
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([401, 403])("가드가 %i로 거부하면 /login으로 보낸다", async (status) => {
    requireStudent.mockRejectedValue(new HttpError(status as 401 | 403, "거부"));
    await expect(requireStudentPage("c1")).rejects.toThrow("NEXT_REDIRECT:/login");
  });

  it("401·403이 아닌 HttpError(503 등)도 로그인으로 숨기지 않고 그대로 던진다", async () => {
    const busy = new HttpError(503, "busy");
    requireStudent.mockRejectedValue(busy);
    await expect(requireStudentPage("c1")).rejects.toBe(busy);
    expect(redirect).not.toHaveBeenCalled();
  });

  it("HttpError가 아닌 오류(DB 장애 등)는 로그인으로 숨기지 않고 그대로 던진다", async () => {
    const boom = new Error("db down");
    requireStudent.mockRejectedValue(boom);
    await expect(requireStudentPage("c1")).rejects.toBe(boom);
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe("requireTeacherPage", () => {
  it("통과하면 가드의 반환값을 돌려준다", async () => {
    const ctx = { teacherId: "t1", role: "owner", sessionId: "x" };
    requireTeacher.mockResolvedValue(ctx);
    await expect(requireTeacherPage()).resolves.toBe(ctx);
    expect(requireTeacher).toHaveBeenCalledWith();
  });

  it.each([401, 403])("가드가 %i로 거부하면 /admin/login으로 보낸다", async (status) => {
    requireTeacher.mockRejectedValue(new HttpError(status as 401 | 403, "거부"));
    await expect(requireTeacherPage()).rejects.toThrow("NEXT_REDIRECT:/admin/login");
  });

  it("401·403이 아닌 HttpError(503 등)는 그대로 던진다", async () => {
    const busy = new HttpError(503, "busy");
    requireTeacher.mockRejectedValue(busy);
    await expect(requireTeacherPage()).rejects.toBe(busy);
    expect(redirect).not.toHaveBeenCalled();
  });

  it("HttpError가 아닌 오류는 그대로 던진다", async () => {
    const boom = new Error("db down");
    requireTeacher.mockRejectedValue(boom);
    await expect(requireTeacherPage()).rejects.toBe(boom);
  });
});

describe.each([
  { name: "requireCoursePage", call: () => requireCoursePage("c1"), guard: requireTeacher },
  { name: "requireOwnerPage", call: () => requireOwnerPage(), guard: requireOwner },
])("$name (ADR 0016)", ({ call, guard }) => {
  const ctx = { teacherId: "t1", role: "owner", sessionId: "x" };
  const teacherSession = { teacherId: "t1", role: "teacher", sessionId: "x" };
  // 먼저 requireTeacherPage()의 requireTeacher()는 통과하고, 이 화면의 가드만 error로 거부한다.
  const passSessionThenReject = (error: unknown) => {
    requireTeacher.mockReset();
    requireOwner.mockReset();
    if (guard === requireTeacher) requireTeacher.mockResolvedValueOnce(teacherSession).mockRejectedValue(error);
    else {
      requireTeacher.mockResolvedValue(teacherSession);
      requireOwner.mockRejectedValue(error);
    }
  };

  it("교사 세션이 있고 권한도 있으면 가드의 반환값을 돌려준다", async () => {
    requireTeacher.mockResolvedValue(ctx);
    requireOwner.mockResolvedValue(ctx);
    await expect(call()).resolves.toBe(ctx);
    expect(redirect).not.toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("교사 세션이 아니면(401·403) 403 화면이 아니라 교사 로그인으로 보낸다", async () => {
    for (const status of [401, 403] as const) {
      requireTeacher.mockReset().mockRejectedValue(new HttpError(status, "거부"));
      requireOwner.mockReset().mockRejectedValue(new HttpError(status, "거부"));
      await expect(call()).rejects.toThrow("NEXT_REDIRECT:/admin/login");
    }
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("교사 세션은 있는데 이 화면의 가드만 403이면 403 화면이다(로그인으로 보내지 않는다)", async () => {
    passSessionThenReject(new HttpError(403, "거부"));
    await expect(call()).rejects.toThrow("NEXT_FORBIDDEN");
    expect(redirect).not.toHaveBeenCalled();
  });

  it("두 호출 사이에 세션이 끝나면(401) 로그인으로 보낸다", async () => {
    passSessionThenReject(new HttpError(401, "거부"));
    await expect(call()).rejects.toThrow("NEXT_REDIRECT:/admin/login");
  });

  it("503 등은 숨기지 않고 그대로 던진다", async () => {
    const busy = new HttpError(503, "busy");
    passSessionThenReject(busy);
    await expect(call()).rejects.toBe(busy);
    expect(forbidden).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe("redirectSignedInStudent", () => {
  it("유효한 학생 세션이면 자기 강좌 홈으로 보낸다(강좌 id 없이 가드를 부른다)", async () => {
    requireStudent.mockResolvedValue({ studentId: "s1", courseId: "c-1", sessionId: "x" });
    await expect(redirectSignedInStudent()).rejects.toThrow("NEXT_REDIRECT:/courses/c-1?notice=signed-in");
    expect(requireStudent).toHaveBeenCalledWith();
  });

  it.each([401, 403])("가드가 %i이면(무세션·교사 세션·TOTP 전 세션) 로그인 화면을 그대로 보여 준다", async (status) => {
    requireStudent.mockRejectedValue(new HttpError(status as 401 | 403, "거부"));
    await expect(redirectSignedInStudent()).resolves.toBeUndefined();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("그 밖의 오류는 그대로 던진다", async () => {
    const boom = new HttpError(503, "busy");
    requireStudent.mockRejectedValue(boom);
    await expect(redirectSignedInStudent()).rejects.toBe(boom);
  });
});
