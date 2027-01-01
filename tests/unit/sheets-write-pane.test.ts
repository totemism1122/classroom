import { describe, expect, it } from "vitest";
import { defaultRowId, keptRowId } from "@/components/sheets/write-pane-rows";
import { createPaneFold } from "@/components/sheets/pane-fold";
import { floatingPane, keyboardUp, paneMaxHeight } from "@/components/sheets/viewport";
import type { StudentTemplate } from "@/modules/sheets/templates";

const template = (rowMode: "fixed" | "growable", mode: "assessment" | "portfolio" = "assessment") =>
  ({
    version: 1,
    mode,
    layout: "rows",
    rowMode,
    rowCount: rowMode === "fixed" ? 3 : undefined,
    columns: [
      { key: "name", label: "이름", type: "text", required: true },
      { key: "memo", label: "소감", type: "long_text" },
    ],
  }) as unknown as StudentTemplate;

const rows = (...cells: Record<string, unknown>[]) => cells.map((c, i) => ({ id: `r${i + 1}`, cells: c }));

describe("쓰기 칸이 여는 행 (ADR 0040 7절)", () => {
  it("처음에는 필수 칸이 빈 첫 행, 없으면 첫 행, 행이 없으면 없음", () => {
    expect(defaultRowId(template("fixed"), rows({ name: "가" }, {}, {}))).toBe("r2");
    expect(defaultRowId(template("fixed"), rows({ name: "가" }, { name: "나" }, { name: "다" }))).toBe("r1");
    expect(defaultRowId(template("growable", "portfolio"), rows({}, {}))).toBe("r1");
    expect(defaultRowId(template("growable"), [])).toBeNull();
  });

  it("열린 행이 없어지면 같은 자리의 행, 그것도 없으면 마지막 행", () => {
    expect(keptRowId(["r1", "r2", "r3"], "r2", 1)).toBe("r2");
    expect(keptRowId(["r1", "r3"], "r2", 1)).toBe("r3");
    expect(keptRowId(["r1"], "r3", 2)).toBe("r1");
    expect(keptRowId([], "r1", 0)).toBeNull();
  });
});

describe("「표만 보기」 기억", () => {
  const storage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };

  it("기본은 펼침이고, 고른 것은 같은 저장소를 읽는 다음 화면에도 남는다", () => {
    const store = storage();
    const first = createPaneFold(() => store);
    expect(first.read()).toBe(false);
    let told = 0;
    first.subscribe(() => told++);
    first.write(true);
    expect([first.read(), told]).toEqual([true, 1]);
    expect(createPaneFold(() => store).read()).toBe(true);
    first.write(false);
    expect(createPaneFold(() => store).read()).toBe(false);
  });

  it("localStorage를 못 쓰는 기기에서도 화면 안에서는 동작한다", () => {
    const broken = createPaneFold(() => {
      throw new Error("denied");
    });
    expect(broken.read()).toBe(false);
    broken.write(true);
    expect(broken.read()).toBe(true);
    const full = createPaneFold(() => ({
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
    }));
    full.write(true);
    expect(full.read()).toBe(true);
  });
});

describe("쓰기 칸의 높이", () => {
  it("칸의 윗변(첫 줄 아래)부터 보이는 영역의 아랫변까지다", () => {
    expect(paneMaxHeight(250, { top: 0, height: 768 }, 48)).toBe(494);
    expect(paneMaxHeight(-100, { top: 0, height: 768 }, 48)).toBe(696); // 밀어 올렸으면 첫 줄 아래부터
    expect(paneMaxHeight(56, { top: 0, height: 380 }, 48)).toBe(300); // 키보드가 올라왔다
  });

  it("너무 좁게 남으면 쓸 수 있는 최소 높이를 지킨다", () => {
    expect(paneMaxHeight(700, { top: 0, height: 768 }, 48)).toBe(240);
  });
});

// iPadOS 27 Safari에서 잰 값: clientHeight 688, 키보드가 올라오면 보이는 높이 266, innerHeight는 688→420→581→284→558로 출렁인다.
describe("화상 키보드 (ADR 0040 7절)", () => {
  it("clientHeight와 견줘 판정하고, 두 손가락 확대는 키보드가 아니다", () => {
    expect(keyboardUp({ height: 266, scale: 1 }, 688)).toBe(true); // innerHeight가 284여도 같다
    expect(keyboardUp({ height: 688, scale: 1 }, 688)).toBe(false);
    expect(keyboardUp({ height: 344, scale: 2 }, 688)).toBe(false);
  });

  it("고정한 쓰기 칸은 offsetTop에 둔다: 화면에서는 top − offsetTop(0)에 보이고 아랫변이 보이는 높이 안이다", () => {
    const box = floatingPane({ offsetTop: 316, height: 266 }, 48);
    expect(box).toEqual({ top: 316, maxHeight: 258 });
    expect(box.top - 316 + box.maxHeight).toBeLessThanOrEqual(266);
  });

  it("보이는 영역이 첫 줄에 걸치면 첫 줄 아래에 둔다(Chromium)", () => {
    expect(floatingPane({ offsetTop: 0, height: 380 }, 48)).toEqual({ top: 48, maxHeight: 324 });
    // 키보드만 올라오고 윗변이 그대로일 때(offsetTop 0)도 아랫변이 보이는 높이 안이다
    expect(floatingPane({ offsetTop: 0, height: 266 }, 48)).toEqual({ top: 48, maxHeight: 210 });
  });
});
