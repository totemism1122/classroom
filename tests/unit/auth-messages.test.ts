import { describe, expect, it } from "vitest";
import { formatWait, passwordChangeFailureMessage, studentLoginFailureMessage, teacherPasswordFailureMessage } from "@/lib/auth-messages";

const fail = (status: number, code: string | null = null, retryAfter: number | null = null, message: string | null = null) => ({ status, code, retryAfter, message });

describe("formatWait", () => {
  it("초는 그대로, 60초 이상은 올림한 분으로 말한다", () => {
    expect(formatWait(40)).toBe("40초");
    expect(formatWait(60)).toBe("1분");
    expect(formatWait(61)).toBe("2분");
    expect(formatWait(900)).toBe("15분");
  });
  it("값이 없거나 0 이하면 '잠시'", () => {
    expect(formatWait(null)).toBe("잠시");
    expect(formatWait(0)).toBe("잠시");
    expect(formatWait(Number.NaN)).toBe("잠시");
  });
});

describe("studentLoginFailureMessage", () => {
  it("401은 원인을 구분하지 않는 일반 문구", () => {
    expect(studentLoginFailureMessage(fail(401, "invalid_code"))).toBe("코드를 다시 확인해 주세요.");
  });
  it("401 invalid_code는 서버가 남은 횟수를 붙인 문구를 그대로 보인다(이슈 287)", () => {
    expect(studentLoginFailureMessage(fail(401, "invalid_code", null, "코드를 다시 확인해 주세요. 3번 더 틀리면 15분 동안 로그인할 수 없습니다."))).toContain("3번 더");
  });
  it("429는 Retry-After로 남은 시간을 알려 준다", () => {
    expect(studentLoginFailureMessage(fail(429, "too_many_attempts", 900))).toBe("시도 횟수가 많습니다. 15분 뒤에 다시 시도해 주세요.");
    expect(studentLoginFailureMessage(fail(429, "too_many_attempts", null))).toBe("시도 횟수가 많습니다. 잠시 뒤에 다시 시도해 주세요.");
  });
  it("503은 잠시 후 다시 시도", () => {
    expect(studentLoginFailureMessage(fail(503, "busy"))).toContain("잠시 후 다시 시도");
  });
  it("네트워크 오류(status 0)와 그 밖의 오류는 각각 안내한다", () => {
    expect(studentLoginFailureMessage(fail(0, "network"))).toContain("네트워크");
    expect(studentLoginFailureMessage(fail(500, "internal"))).toContain("잠시 후 다시 시도");
  });
});

describe("교사 로그인 문구", () => {
  it("비밀번호 단계: 401은 이메일/비밀번호 일반 문구, 429는 남은 시간", () => {
    expect(teacherPasswordFailureMessage(fail(401, "invalid_credentials"))).toBe("이메일 또는 비밀번호를 확인해 주세요.");
    expect(teacherPasswordFailureMessage(fail(429, "too_many_attempts", 120))).toContain("2분 뒤에");
  });
  it("비밀번호 교체 단계: 정책 위반은 서버 메시지를 그대로, 계정 정보 변경·세션 종료는 처음부터 다시 안내", () => {
    expect(passwordChangeFailureMessage(fail(400, "invalid_password", null, "비밀번호는 12자 이상이어야 합니다."))).toBe("비밀번호는 12자 이상이어야 합니다.");
    expect(passwordChangeFailureMessage(fail(401, "invalid_credentials", null, "임시 비밀번호가 만료되었습니다."))).toContain("만료");
    expect(passwordChangeFailureMessage(fail(409, "account_changed"))).toContain("다시 로그인");
    expect(passwordChangeFailureMessage(fail(401, "unauthorized"))).toContain("처음부터 다시");
    expect(passwordChangeFailureMessage(fail(403, "forbidden"))).toContain("처음부터 다시");
    expect(passwordChangeFailureMessage(fail(0, "network"))).toContain("네트워크");
  });
});
