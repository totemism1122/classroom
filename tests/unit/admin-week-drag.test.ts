import { describe, expect, it } from "vitest";
import { draggedWindow } from "@/components/admin/week-drag";

// 끌어서 시간 지정(이슈 310)의 계산. 위치는 하루 안의 분이다.
const base = { weekday: 1, start: "09:05", end: "10:05" };

describe("draggedWindow", () => {
  it("새로 만들기: 10분 단위로 맞추고, 어느 방향으로 끌어도 같다", () => {
    expect(draggedWindow("create", { weekday: 3, from: 541, to: 658 })).toEqual({ weekday: 3, start: "09:00", end: "11:00" });
    expect(draggedWindow("create", { weekday: 3, from: 658, to: 541 })).toEqual({ weekday: 3, start: "09:00", end: "11:00" });
  });

  it("새로 만들기: 길이가 0이면 만들지 않고, 하루 밖은 00:00~23:59에서 멈춘다", () => {
    expect(draggedWindow("create", { weekday: 1, from: 600, to: 603 })).toBeNull();
    expect(draggedWindow("create", { weekday: 1, from: -50, to: 2000 })).toEqual({ weekday: 1, start: "00:00", end: "23:59" });
  });

  it("옮기기: 길이와 분 단위를 지키고 다른 요일로 옮기며, 하루를 넘지 않는다", () => {
    expect(draggedWindow("move", { weekday: 4, from: 560, to: 621 }, base)).toEqual({ weekday: 4, start: "10:05", end: "11:05" });
    expect(draggedWindow("move", { weekday: 1, from: 560, to: 3000 }, base)).toEqual({ weekday: 1, start: "22:59", end: "23:59" });
    expect(draggedWindow("move", { weekday: 1, from: 560, to: -3000 }, base)).toEqual({ weekday: 1, start: "00:00", end: "01:00" });
  });

  it("늘이고 줄이기: 요일은 그대로이고 끝과 시작이 넘어서지 않게 10분은 남긴다", () => {
    expect(draggedWindow("end", { weekday: 5, from: 605, to: 722 }, base)).toEqual({ weekday: 1, start: "09:05", end: "12:00" });
    expect(draggedWindow("end", { weekday: 1, from: 605, to: 0 }, base)).toEqual({ weekday: 1, start: "09:05", end: "09:15" });
    expect(draggedWindow("start", { weekday: 1, from: 545, to: 481 }, base)).toEqual({ weekday: 1, start: "08:00", end: "10:05" });
    expect(draggedWindow("start", { weekday: 1, from: 545, to: 2000 }, base)).toEqual({ weekday: 1, start: "09:55", end: "10:05" });
  });
});
