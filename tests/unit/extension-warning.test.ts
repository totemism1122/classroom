import { describe, expect, it } from "vitest";
import { extensionWarning } from "@/components/admin/past-input";

// 연장 저장 전의 확인 문구. 실제 마감은 원래 마감과 연장 중 늦은 쪽이다(ADR 0027 2절).
const NOW = new Date("2027-04-12T01:00:00.000Z"); // 한국 10:00

describe("extensionWarning", () => {
  const future = "2027-04-12T03:00:00.000Z"; // 12:00
  const passed = "2027-04-12T00:00:00.000Z"; // 09:00

  it.each(["2027-04-12T09:00", "2027-04-12T11:00", "2027-04-12T12:00"])("원래 마감이 남았는데 %s는 효과가 없다고 말한다", (value) => {
    const text = extensionWarning(value, future, NOW);
    expect(text).toContain("효과가 없습니다");
    expect(text).not.toContain("바로 닫힙니다");
  });

  it("원래 마감보다 늦고 앞으로의 시각이면 묻지 않는다", () => {
    expect(extensionWarning("2027-04-12T13:00", future, NOW)).toBeNull();
  });

  it("마감이 지난 뒤 원래 마감보다 늦은 지난 시각은 닫힌 그대로라고 말한다", () => {
    expect(extensionWarning("2027-04-12T09:30", passed, NOW)).toContain("이미 지난 시각");
  });
});
