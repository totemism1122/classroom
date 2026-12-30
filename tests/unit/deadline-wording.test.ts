import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { closingAdvice, opensAtText, TabAccessBanner } from "@/components/access/tab-access-banner";
import { cancelWarning, extensionSavedText, PAST_DUE_CONFIRM } from "@/components/admin/past-input";
import { DeadlineText } from "@/components/sheets/deadline-text";
import { warningFor } from "@/components/sheets/sync-runner";
import { toSample } from "@/lib/access-clock";
import type { StudentAccess } from "@/modules/access/settings";
import { MESSAGES, type SaveSnapshot } from "@/modules/sheets/client/autosave";

// 마감 문구가 그 상태에서 사실인지 본다(ADR 0027).
const DUE = "2027-04-12T01:00:00.000Z"; // KST 10:00
const kst = (time: string) => new Date(`2027-04-12T${time}:00+09:00`);

describe("로그아웃 경고", () => {
  const outcome = { discarded: 0, sessionChanged: false };
  it.each([
    ["남은 내용", { ...outcome, lost: 0, lostUnsaved: false, unstored: false, remaining: 1, unknown: false }],
    ["확인 못 함", { ...outcome, lost: 0, lostUnsaved: false, unstored: false, remaining: 0, unknown: true }],
    ["시간 초과", "timeout" as const],
  ])("%s: 마감이 지난 과제는 연장해야 올린다고 말한다", (_name, value) => {
    expect(warningFor(value)).toContain("마감이 지난 과제는 선생님이 연장해야 올릴 수 있습니다");
  });

  it("남은 것이 없으면 묻지 않는다", () => {
    expect(warningFor({ ...outcome, lost: 0, lostUnsaved: false, unstored: false, remaining: 0, unknown: false })).toBeNull();
  });
});

describe("과제의 마감 표시", () => {
  const html = (data: StudentAccess | null) =>
    renderToStaticMarkup(createElement(DeadlineText, { templateId: "t1", initialDueAt: DUE, initialPassed: false, data, receivedAtMs: 0 }));
  const data = (open: boolean, deadlines: Record<string, string>) => ({ now: DUE, tabs: { assessment: { open } }, deadlines }) as unknown as StudentAccess;

  it("응답 전에는 화면을 열 때의 값을 쓴다", () => {
    expect(html(null)).toContain("마감 4월 12일 10:00");
  });

  it("응답이 왔는데 탭이 닫혔거나 마감이 없으면 옛 마감 대신 빈 줄만 남긴다(표가 움직이지 않게, 이슈 266)", () => {
    const blank = '<span aria-hidden="true" class="text-head font-normal">\u00a0</span>';
    expect(html(data(false, {}))).toBe(blank);
    expect(html(data(true, {}))).toBe(blank);
  });
});

describe("저장을 약속하지 않는 문구", () => {
  it("끊김·로그인 끝남은 다시 보낸다고만 한다(마감 뒤에는 저장되지 않는다)", () => {
    expect(MESSAGES.offline).toBe("인터넷에 연결되지 않아 이 기기에 보관해 두었습니다. 연결되면 다시 보냅니다.");
    expect(MESSAGES.loggedOut).toBe("로그인이 끝났습니다. 내용은 이 기기에 보관했습니다. 같은 반에 다시 로그인하면 다시 보냅니다. 반이 바뀌었으면 보내지 않으니 복사해 두세요.");
  });

  it("열리는 시각을 모를 때 이어서 쓸 수 있다고 하지 않는다", () => {
    expect(opensAtText(null)).toBe("선생님이 열어 주시면 다시 열립니다.");
  });
});

const UNSAVED = "아직 서버에 저장되지 않은 내용이 있습니다. 저장 상태를 확인하세요.";

describe("종료·마감 1분 전 안내", () => {
  const snapshot = (over: { choice?: boolean; state?: SaveSnapshot["state"]; status?: string }) =>
    ({ choice: over.choice ?? false, state: over.state ?? "saved", entry: { status: over.status ?? "draft" } }) as SaveSnapshot;

  it.each([
    [{}, "쓰고 있는 내용은 자동으로 저장합니다."],
    [{ state: "dirty" as const }, "쓰고 있는 내용은 자동으로 저장합니다."],
    [{ state: "saving" as const }, "쓰고 있는 내용은 자동으로 저장합니다."],
    [{ state: "offline" as const }, UNSAVED],
    [{ state: "conflict" as const }, UNSAVED],
    [{ state: "closed" as const }, UNSAVED],
    [{ state: "rejected" as const }, UNSAVED],
    [{ choice: true, state: "closed" as const }, "그 전에 올리거나 버려 주세요."],
    [{ status: "submitted" }, null],
    [{ status: "graded" }, null],
    [{ state: "locked" as const }, null],
    [{ state: "session_changed" as const }, null],
  ])("%o", (over, expected) => {
    expect(closingAdvice(snapshot(over))).toBe(expected);
  });

  it("탭 종료 안내는 그 말을 따르고, 할 말이 없으면 숨긴다", () => {
    const sample = toSample(DUE, { open: true, closesAt: "2027-04-12T01:00:50.000Z", opensAt: null }, 0);
    const html = (advice: string | null) =>
      renderToStaticMarkup(createElement(TabAccessBanner, { label: "수행평가", advice, access: { phase: "closing", sample, opensAtMs: null } }));
    expect(html("그 전에 올리거나 버려 주세요.")).toContain("뒤에 끝납니다. 그 전에 올리거나 버려 주세요.");
    expect(html(null)).toBe("");
  });
});

describe("교사의 마감 문구", () => {
  it("연장 저장은 늘렸다고 단정하지 않는다", () => {
    expect(extensionSavedText(3, "2027-04-12T09:30")).toBe("3번 연장 시각을 저장했습니다.");
    expect(extensionSavedText(3, null)).toBe("3번 연장을 취소했습니다.");
  });

  it("지난 마감을 저장할 때 연장한 학생은 제외된다고 말한다", () => {
    expect(PAST_DUE_CONFIRM).toContain("연장 시각이 남은 학생은 제외");
  });

  const current = (until: string | null) => ({ dueAt: DUE, extendedUntil: until && kst(until).toISOString() });
  it.each([
    ["12:00", "10:30", `지금 연장(2027-04-12 12:00)이 없어지고 마감이 2027-04-12 10:00이 됩니다. 이 학생은 바로 쓸 수 없습니다. 연장을 취소할까요?`],
    ["12:00", "09:00", null],
    ["12:00", "12:30", null],
    ["09:30", "10:30", null],
    [null, "10:30", null],
  ])("연장 %s, 지금 %s의 연장 취소", (until, now, expected) => {
    expect(cancelWarning(current(until), kst(now))).toBe(expected);
  });
});

describe("로그아웃 경고: 떼어 낸 글을 기기에 두지 못했을 때", () => {
  it("남은 것이 없어도 알린다", () => {
    expect(warningFor({ remaining: 0, lost: 0, lostUnsaved: true, unstored: false, unknown: false, discarded: 0, sessionChanged: false })).toContain("이 기기에도 저장하지 못한");
  });
});
