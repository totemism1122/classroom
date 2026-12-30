"use client";

import { Printer, Trash2 } from "lucide-react";
import { BTN, BTN_PRIMARY } from "./ui";

// 인쇄용 코드 쪽지 (ADR 0016, 절대 규칙 5). 평문 코드는 부모 컴포넌트의 상태(메모리)로만 받아 그린다.
// 이 컴포넌트는 코드를 어디에도 저장하지 않는다: 새로고침하거나 화면을 떠나면 사라진다.
// 인쇄는 브라우저 인쇄(@media print)로만 한다. A4에 2열 × 5행(쪽지 95mm × 54mm), 자르기 선은 점선 테두리다.
// 인쇄할 때는 셸(사이드바·상단 바)과 이 구역 밖의 모든 것이 print:hidden으로 빠진다.

/** courseLabel: 함께 재발급한 묶인 과목의 쪽지만 채운다(ADR 0038). 없으면 이 화면의 강좌다. */
export type Slip = { number: number; name: string | null; code: string; courseLabel?: string };

type Props = { courseLabel: string; slips: Slip[]; onClear: () => void };

export function CodeSlips({ courseLabel, slips, onClear }: Props) {
  if (slips.length === 0) return null;
  const loginUrl = `${window.location.origin}/login`;

  return (
    <section id="code-slips" aria-label="인쇄용 코드 쪽지" className="mt-8">
      <div className="print:hidden">
        <h2 className="text-xl font-semibold">인쇄용 코드 쪽지 ({slips.length}장)</h2>
        <p role="status" className="mt-2 rounded border border-warning bg-bg-subtle p-3">
          이 코드는 지금 이 화면에만 있습니다. 새로고침하거나 다른 화면으로 이동하면 다시 볼 수 없으니, 지금 인쇄하거나 PDF로 저장하세요. 코드를 잃어버린 학생은 재발급해야 합니다.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => window.print()} className={BTN_PRIMARY}>
            <Printer aria-hidden className="size-5" />
            인쇄 · PDF로 저장
          </button>
          <button type="button" onClick={onClear} className={BTN}>
            <Trash2 aria-hidden className="size-5" />
            쪽지 지우기
          </button>
        </div>
      </div>
      <ol className="mt-4 grid grid-cols-1 md:grid-cols-2 print:mt-0 print:grid-cols-2">
        {slips.map((slip) => (
          <li
            key={`${slip.courseLabel ?? ""}-${slip.number}`}
            data-testid="code-slip"
            data-number={slip.number}
            className="flex h-[54mm] break-inside-avoid flex-col justify-between border border-dashed border-line-strong p-4 print:p-[4mm]"
          >
            <p className="text-head font-normal text-fg-muted">{slip.courseLabel ?? courseLabel}</p>
            <p className="text-cell font-semibold">
              <span data-testid="slip-number">{slip.number}번</span>
              {slip.name ? ` ${slip.name}` : ""}
            </p>
            <p data-testid="slip-code" className="font-mono text-2xl font-semibold tracking-widest">
              {slip.code}
            </p>
            <p className="text-head font-normal text-fg-muted">
              로그인 주소 <span className="font-mono">{loginUrl}</span>
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}
