import { describe, expect, it } from "vitest";
import { lockedText } from "@/components/sheets/locked-text";
import { confirmedOf } from "@/modules/sheets/client/http";
import type { EntryView } from "@/modules/sheets/entries";

const AT = "2026-10-21T02:32:00.000Z"; // 서울 11:32
const view = (status: string, submittedAt: string | null) => ({ id: "e", version: 2, status, submittedAt, data: { rows: [] } }) as unknown as EntryView;
const text = (status: string, submittedAt: string | null) => lockedText(confirmedOf(view(status, submittedAt)), null);

describe("잠긴 표의 안내(이슈 271)", () => {
  it("제출한 표는 서울 시각의 제출 시각을 보인다", () => {
    expect(text("submitted", AT)).toBe("제출 완료 10-21 11:32. 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.");
  });

  it("채점한 표도 제출 시각을 보인다", () => {
    expect(text("graded", AT)).toBe("제출 완료 10-21 11:32. 채점이 끝난 기록입니다. 고칠 수 없습니다.");
  });

  it("시각이 없으면 예전 말만 한다", () => {
    expect(text("submitted", null)).toBe("제출했습니다. 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.");
    expect(text("graded", null)).toBe("채점이 끝난 기록입니다. 고칠 수 없습니다.");
  });
});
