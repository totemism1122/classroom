import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, actionFilterGroups, actionLabel } from "@/lib/audit-actions";

const values = (scope: "courses" | "account" | "system", isOwner: boolean) =>
  actionFilterGroups(scope, isOwner).flatMap((g) => [g.all.value, ...g.options.map((o) => o.value)]);
const labelOf = (scope: "courses" | "account" | "system", isOwner: boolean, value: string) =>
  actionFilterGroups(scope, isOwner).flatMap((g) => g.options).find((o) => o.value === value)?.label;

describe("작업 기록 행위 이름과 거르기 목록(이슈 233)", () => {
  it("이름이 있으면 이름, 없으면 원문이다", () => {
    expect(actionLabel("teacher.password_change")).toBe("비밀번호 바꾸기");
    expect(actionLabel("sheet.extend")).toBe("마감 연장");
    expect(actionLabel("e2e.unknown")).toBe("e2e.unknown");
    expect(actionLabel("constructor")).toBe("constructor");
  });

  it("일반 교사의 목록에는 관리 교사만 볼 수 있는 기록이 없다", () => {
    const mine = [...values("courses", false), ...values("account", false)];
    for (const hidden of ["teacher.invite", "teacher.disable", "teacher.login.locked", "teacher.password_change.locked", "student.login.locked", "school_year.", "school_year.create", "school_closure.", "ai.global", "ai.budget.warn", "audit."]) {
      expect(mine, hidden).not.toContain(hidden);
    }
    expect(values("account", false)).toEqual(["teacher.", "teacher.login", "teacher.password_change"]);
  });

  it("관리 교사는 내 계정과 학교 전체에서 고른다. 강좌 행위는 내 강좌에만 있다", () => {
    expect(values("account", true)).toContain("teacher.invite");
    expect(values("account", true)).not.toContain("teacher.login.locked");
    for (const v of ["teacher.login.locked", "student.login.locked", "audit.prune", "teacher.login", "school_year.update"]) expect(values("system", true), v).toContain(v);
    expect(values("courses", true)).toContain("sheet.extend");
    expect(values("system", true)).not.toContain("sheet.extend");
  });

  it("앞부분 일치로 다른 행위가 함께 걸리는 항목은 이름에 적는다", () => {
    expect(labelOf("courses", false, "sheet.export")).toBe("엑셀 내려받기 (사진 포함)");
    expect(labelOf("account", false, "teacher.login")).toBe("교사 로그인");
    expect(labelOf("system", true, "teacher.login")).toBe("교사 로그인 (잠김 등 포함)");
  });

  it("다른 행위의 앞부분이 되는 행위에는 함께 걸리는 것을 짧게 적어 둔다(그 밖에는 적지 않는다)", () => {
    const codes = Object.keys(AUDIT_ACTIONS);
    for (const code of codes) expect(Boolean(AUDIT_ACTIONS[code].also), code).toBe(codes.some((other) => other !== code && other.startsWith(code)));
  });

  it("묶음 값은 API가 받는 형식이고 모든 행위는 어느 묶음에 든다", () => {
    const prefixes = (["courses", "account", "system"] as const).flatMap((s) => actionFilterGroups(s, true).map((g) => g.all.value));
    for (const prefix of prefixes) expect(prefix).toMatch(/^[a-z_]+\.$/);
    for (const [action, { at }] of Object.entries(AUDIT_ACTIONS)) if (at) expect(prefixes.some((p) => action.startsWith(p)), action).toBe(true);
  });
});
