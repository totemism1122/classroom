import { describe, expect, it } from "vitest";
import { clientVisibleBox, gridMaxHeight, innerScrollDelta, pageScrollDelta } from "@/components/sheets/viewport";

describe("화상 키보드에서 활성 셀 위치", () => {
  it("셀을 그리드 머리글 바로 아래로 올리는 스크롤 양", () => {
    // 그리드 윗변 100, 머리글 36, 셀 윗변 400 → 264만큼 내려간다
    expect(innerScrollDelta({ top: 400, bottom: 444 }, { top: 100, bottom: 500 }, 36)).toBe(264);
    expect(innerScrollDelta({ top: 140, bottom: 184 }, { top: 100, bottom: 500 }, 36)).toBe(4);
    expect(innerScrollDelta({ top: 110, bottom: 154 }, { top: 100, bottom: 500 }, 36)).toBe(-26); // 가려진 셀은 위로
  });

  it("그리드가 보이는 영역 위쪽에 이미 있으면 페이지는 움직이지 않는다", () => {
    expect(pageScrollDelta({ top: 20, bottom: 400 }, { top: 0, height: 300 })).toBe(0);
    expect(pageScrollDelta({ top: 8, bottom: 400 }, { top: 0, height: 300 })).toBe(0);
  });

  it("그리드가 키보드에 가려졌거나 보이는 영역 밖이면 윗변을 보이는 영역 위로 가져온다", () => {
    // 보이는 영역 0~300, 그리드 윗변 250(아래쪽 120px 이내) → 242만큼
    expect(pageScrollDelta({ top: 250, bottom: 700 }, { top: 0, height: 300 })).toBe(242);
    // 확대·이동으로 보이는 영역이 offsetTop 200에서 시작할 때
    expect(pageScrollDelta({ top: 500, bottom: 900 }, { top: 200, height: 300 })).toBe(292);
    expect(pageScrollDelta({ top: -80, bottom: 300 }, { top: 0, height: 300 })).toBe(-88);
  });

  it("키보드가 올라온 보이는 높이에 그리드 높이를 맞춘다(최소 240)", () => {
    expect(gridMaxHeight(400, 8)).toBe(368);
    expect(gridMaxHeight(200, 8)).toBe(240);
    expect(gridMaxHeight(500, -5)).toBe(476);
  });
});

describe("client 좌표에서 보이는 영역", () => {
  it("윗변은 pageTop − scrollY다: iPadOS는 둘이 같아 0, Chromium은 offsetTop과 같다", () => {
    expect(clientVisibleBox({ pageTop: 382, height: 266 }, 382)).toEqual({ top: 0, height: 266 });
    expect(clientVisibleBox({ pageTop: 250, height: 300 }, 50)).toEqual({ top: 200, height: 300 });
  });
});
