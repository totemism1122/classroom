import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SaveStatus } from "@/components/sheets/save-status";
import { MESSAGES, type SaveSnapshot } from "@/modules/sheets/client/autosave";

const render = (over: Partial<SaveSnapshot>) =>
  renderToStaticMarkup(createElement(SaveStatus, { snapshot: { state: "closed", message: null, choice: false, ...over } as SaveSnapshot, onRetry: () => {} }));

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
