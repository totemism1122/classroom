import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SaveStatus } from "@/components/sheets/save-status";
import { MESSAGES, type SaveSnapshot } from "@/modules/sheets/client/autosave";

const render = (over: Partial<SaveSnapshot>) =>
  renderToStaticMarkup(createElement(SaveStatus, { snapshot: { state: "closed", message: null, choice: false, entry: { version: 0 }, ...over } as SaveSnapshot, onRetry: () => {} }));

describe("SaveStatus의 마감 상태(ADR 0027 6절)", () => {
  it("마감 거부는 마감 문구만 보이고 다시 시도가 없다", () => {
    const html = render({ message: MESSAGES.deadline });
    expect(html).toContain(MESSAGES.deadline);
    expect(html).not.toContain("지금은 작성할 수 없는 시간입니다");
    expect(html).not.toContain("다시 시도");
  });

  it("올리기·버리기를 골라야 할 때는 그 상태를 말하고 다시 시도가 없다", () => {
    const html = render({ message: MESSAGES.choice, choice: true });
    expect(html).toContain("올리기·버리기를 골라 주세요");
    expect(html).not.toContain("지금은 작성할 수 없는 시간입니다");
    expect(html).not.toContain("다시 시도");
  });

  it("시간표로 닫힌 것은 그대로 다시 시도를 둔다", () => {
    const html = render({ message: MESSAGES.closed });
    expect(html).toContain("지금은 작성할 수 없는 시간입니다");
    expect(html).toContain("다시 시도");
  });
});

describe("SaveStatus의 오프라인 라벨", () => {
  it.each([
    [MESSAGES.offline, "오프라인 · 이 기기에 보관 중"],
    [MESSAGES.unchecked, "서버에 확인하지 못함 · 이 기기에 보관 중"],
    [MESSAGES.loggedOut, "로그인 끝남 · 이 기기에 보관 중"],
    [MESSAGES.loggedOutHeld, "로그인 끝남 · 이 기기에 보관 중"],
  ])("%s", (message, label) => {
    expect(render({ state: "offline", message })).toContain(`</svg>${label}</p>`);
  });
});

describe("SaveStatus의 잠김", () => {
  it("제출·채점으로 잠긴 말은 아래 잠김 안내가 하므로 되풀이하지 않는다(이슈 271)", () => {
    expect(render({ state: "locked", message: MESSAGES.submitted })).not.toContain(MESSAGES.submitted);
  });
});
