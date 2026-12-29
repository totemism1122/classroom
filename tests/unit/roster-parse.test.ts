import { describe, expect, it } from "vitest";
import { MAX_NAME_LENGTH, MAX_ROSTER_ROWS, MAX_STUDENT_NUMBER, parseRosterText, suggestStudentNumber } from "@/modules/courses/roster-parse";

const BOM = String.fromCharCode(0xfeff);

describe("붙여넣기 명단 파서", () => {
  it("탭으로 나뉜 번호·이름을 읽는다 (엑셀 복사)", () => {
    expect(parseRosterText("1\t김하늘\n2\t이도윤\n")).toEqual({
      rows: [
        { number: 1, name: "김하늘" },
        { number: 2, name: "이도윤" },
      ],
      issues: [],
    });
  });

  it("쉼표(전각 쉼표 포함)와 큰따옴표로 감싼 칸을 읽는다", () => {
    const { rows, issues } = parseRosterText('1,김하늘\n2，이도윤\n"3","박서연"');
    expect(issues).toEqual([]);
    expect(rows.map((r) => [r.number, r.name])).toEqual([
      [1, "김하늘"],
      [2, "이도윤"],
      [3, "박서연"],
    ]);
  });

  it("구분자가 공백뿐이면 첫 공백에서 번호와 이름을 나눈다 (이름 속 공백은 하나로)", () => {
    const { rows } = parseRosterText("1 김하늘\n2   남궁   민수");
    expect(rows).toEqual([
      { number: 1, name: "김하늘" },
      { number: 2, name: "남궁 민수" },
    ]);
  });

  it("빈 줄과 공백뿐인 줄, CRLF, BOM을 무시한다", () => {
    const { rows, issues } = parseRosterText(`${BOM}\r\n1\t김하늘\r\n\r\n   \r\n2\t이도윤\r\n\r\n`);
    expect(issues).toEqual([]);
    expect(rows.map((r) => r.number)).toEqual([1, 2]);
  });

  it("첫 내용 줄의 머리글(번호/순번/No/#)은 건너뛴다", () => {
    for (const header of ["번호\t이름", "순번,성명", "No.\tName", "#,이름", "번호 이름"]) {
      const { rows, issues } = parseRosterText(`${header}\n1\t김하늘`);
      expect(issues, header).toEqual([]);
      expect(rows, header).toEqual([{ number: 1, name: "김하늘" }]);
    }
  });

  it("머리글이 아닌 첫 줄(이름만 있는 줄 등)은 건너뛰지 않고 오류로 낸다", () => {
    const { rows, issues } = parseRosterText("김하늘\n2\t이도윤");
    expect(rows).toEqual([{ number: 2, name: "이도윤" }]);
    expect(issues).toEqual([{ line: 1, message: "번호와 이름 두 열이 필요합니다." }]);
  });

  it("머리글은 첫 내용 줄에서만 인정한다", () => {
    const { issues } = parseRosterText("1\t김하늘\n번호\t이름");
    expect(issues).toEqual([{ line: 2, message: "번호가 숫자가 아닙니다." }]);
  });

  it("전각 숫자 번호를 받는다", () => {
    const { rows } = parseRosterText("１\t김하늘\n１２,이도윤");
    expect(rows.map((r) => r.number)).toEqual([1, 12]);
  });

  it("오류는 줄 번호와 이유로 돌려주고 나머지 줄은 계속 읽는다 (이름은 메시지에 싣지 않는다)", () => {
    const text = ["1\t김하늘", "abc\t이도윤", "0\t박서연", "100\t최지우", "5\t", "6\t정​민준", `7\t${"가".repeat(MAX_NAME_LENGTH + 1)}`, "8\t한서진"].join("\n");
    const { rows, issues } = parseRosterText(text);
    expect(rows.map((r) => r.number)).toEqual([1, 8]);
    expect(issues.map((i) => i.line)).toEqual([2, 3, 4, 5, 6, 7]);
    for (const issue of issues) {
      expect(issue.message).not.toMatch(/이도윤|박서연|최지우|민준/);
    }
  });

  it("같은 번호가 두 번 나오면 뒤쪽을 오류로 낸다", () => {
    const { rows, issues } = parseRosterText("1\t김하늘\n2\t이도윤\n1\t박서연");
    expect(rows.map((r) => r.name)).toEqual(["김하늘", "이도윤"]);
    expect(issues).toEqual([{ line: 3, message: "번호 1이(가) 1줄과 중복됩니다." }]);
  });

  it("줄 수 상한을 넘으면 거기서 멈추고 오류를 낸다", () => {
    const text = Array.from({ length: MAX_ROSTER_ROWS + 1 }, (_, i) => `${(i % 99) + 1}\t이름`).join("\n");
    const { rows, issues } = parseRosterText(text);
    expect(rows.length).toBeLessThanOrEqual(MAX_ROSTER_ROWS);
    expect(issues.some((i) => /줄까지만/.test(i.message))).toBe(true);
  });

  it("칸이 3개 이상이고 3번째 이후에 내용이 있으면 오류로 알린다 (끝의 빈 칸은 허용)", () => {
    const text = ['1,"김, 가"', "2\t이도윤\t", "3\t박서연\t메모", "4,최지우,,"].join("\n");
    const { rows, issues } = parseRosterText(text);
    expect(rows.map((r) => r.number)).toEqual([2, 4]);
    expect(issues.map((i) => i.line)).toEqual([1, 3]);
    expect(JSON.stringify(issues)).not.toMatch(/김|박서연/);
  });

  it("빈 입력은 행도 오류도 없다 (호출하는 쪽이 빈 명단을 거절한다)", () => {
    expect(parseRosterText("")).toEqual({ rows: [], issues: [] });
    expect(parseRosterText("\n \n")).toEqual({ rows: [], issues: [] });
  });
});

describe("옮길 때 제안하는 번호", () => {
  it("지금 번호가 비어 있으면 그대로, 겹치면 가장 작은 빈 번호, 빈 번호가 없으면 없음", () => {
    expect(suggestStudentNumber([1, 2], 3)).toBe(3);
    expect(suggestStudentNumber([1, 2, 4], 2)).toBe(3);
    expect(suggestStudentNumber([2, 3], 2)).toBe(1);
    expect(suggestStudentNumber(Array.from({ length: MAX_STUDENT_NUMBER }, (_, i) => i + 1), 5)).toBeUndefined();
  });
});
