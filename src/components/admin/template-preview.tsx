import type { EditorState } from "@/modules/sheets/draft";
import type { ColumnType } from "@/modules/sheets/types";
import { TD, TH } from "./ui";

// 편집기의 미리보기: 학생 그리드의 모양을 읽기 전용 표로 흉내 낸다(실제 입력 그리드는 이슈 108). 열 순서·너비·필수 표시·행 수를 보여 준다.
// 교사 전용 열은 학생에게 정의도 값도 보이지 않으므로(ADR 0022 결정 L) 표에서 빼고 아래에 따로 적는다.

const SAMPLE_ROWS = 5;
const TYPE_HINT: Record<ColumnType, string> = {
  text: "글",
  long_text: "긴 글",
  number: "숫자",
  date: "날짜",
  select: "선택",
  checkbox: "체크",
  image: "사진",
  problem_ref: "연습문제",
};

export function TemplatePreview({ state }: { state: EditorState }) {
  const fixed = state.rowMode === "fixed";
  const total = Number(state.rowCount);
  const rows = fixed ? Math.min(Number.isInteger(total) && total > 0 ? total : 0, SAMPLE_ROWS) : 2;
  const more = fixed && Number.isInteger(total) && total > SAMPLE_ROWS ? total - SAMPLE_ROWS : 0;
  const studentColumns = state.columns.filter((c) => !c.teacherOnly);
  const teacherColumns = state.columns.filter((c) => c.teacherOnly);

  return (
    <section aria-label="미리보기" data-testid="template-preview" className="mt-6">
      <h2 className="text-lg font-semibold">미리보기</h2>
      <p className="mt-1 text-fg-muted">
        학생 화면의 표 모양입니다(입력은 되지 않습니다). 교사 전용 열은 학생 화면에 보이지 않습니다.
      </p>
      {studentColumns.length === 0 ? (
        <p className="mt-2 rounded border border-line bg-bg-subtle p-3 text-fg-muted">
          {state.columns.length === 0 ? "열을 추가하면 여기에 표가 보입니다." : "학생이 쓰는 열이 없는 관찰기록 표는 학생에게 보이지 않습니다."}
        </p>
      ) : (
        <div className="mt-2 overflow-x-auto rounded border border-line">
          <table className="border-collapse text-cell">
            <thead>
              <tr>
                <th scope="col" className={`${TH} w-12 text-center`}>
                  #
                </th>
                {studentColumns.map((c) => (
                  <th key={c.key} scope="col" className={TH} style={{ minWidth: Number(c.width) > 0 ? Number(c.width) : 140 }}>
                    {c.label.trim() || <span className="text-fg-muted">(이름 없음)</span>}
                    {c.required && state.mode !== "portfolio" && <span aria-label="필수" className="ml-1 text-danger">*</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: rows }, (_, r) => (
                <tr key={r} className="h-row">
                  <td className={`${TD} text-center text-fg-muted`}>{r + 1}</td>
                  {studentColumns.map((c) => (
                    <td key={c.key} className={`${TD} text-fg-muted`}>
                      {c.type === "problem_ref" && c.presets[`r${r + 1}`] !== undefined ? "지정한 문항" : TYPE_HINT[c.type]}
                    </td>
                  ))}
                </tr>
              ))}
              {more > 0 && (
                <tr>
                  <td colSpan={studentColumns.length + 1} className={`${TD} text-center text-fg-muted`}>
                    … 외 {more}행
                  </td>
                </tr>
              )}
              {!fixed && (
                <tr>
                  <td colSpan={studentColumns.length + 1} className={`${TD} text-fg-muted`}>
                    + 행 추가 (학생이 행을 늘려 씁니다)
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {teacherColumns.length > 0 && (
        <p data-testid="teacher-columns" className="mt-2 text-fg-muted">
          교사 전용 열(학생에게 보이지 않음, 교사 화면·내보내기에만 나옵니다): {teacherColumns.map((c) => c.label.trim() || "(이름 없음)").join(" · ")}
        </p>
      )}
    </section>
  );
}
