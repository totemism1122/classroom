"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { LoginEndedNotice } from "@/components/access/login-ended-notice";
import { useDialogFocus } from "@/components/sheets/use-dialog-focus";
import { announceEntryChange } from "@/lib/entry-channel";
import { createPortfolioAdder, httpPortfolioIo, type PortfolioAdder, type PortfolioState } from "@/modules/sheets/client/add-to-portfolio";

// 연습문제의 「포트폴리오에 담기」(ADR 0037): 안내와 고르는 창. 누름·저장 상태는 문항이 바뀌어도 남도록 부르는 쪽이 usePortfolioAdder로 쥔다.

const BTN = "inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted";

export function usePortfolioAdder(courseId: string, studentId: string | undefined): { adder: PortfolioAdder | null; state: PortfolioState | null } {
  const [adder] = useState(() =>
    studentId === undefined ? null : createPortfolioAdder(httpPortfolioIo(courseId, studentId), (templateId) => announceEntryChange({ studentId, templateId })),
  );
  const state = useSyncExternalStore(
    adder?.subscribe ?? (() => () => {}),
    () => adder?.getSnapshot() ?? null,
    () => adder?.getSnapshot() ?? null,
  );
  return { adder, state };
}

export function PortfolioStatus({ courseId, adder, state }: { courseId: string; adder: PortfolioAdder; state: PortfolioState }) {
  const { message, picker } = state;
  return (
    <>
      {message && (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          data-testid="portfolio-message"
          className={`mt-3 rounded border p-3 ${message.tone === "error" ? "border-danger text-danger" : "border-line bg-bg-subtle"}`}
        >
          {message.text}
          {message.templateId && (
            <Link href={`/courses/${courseId}/portfolio/${message.templateId}`} className="ml-3 inline-flex min-h-touch items-center text-accent underline">
              표 열기
            </Link>
          )}
        </p>
      )}
      {picker && <PortfolioPicker adder={adder} picker={picker} />}
    </>
  );
}

function PortfolioPicker({ adder, picker }: { adder: PortfolioAdder; picker: NonNullable<PortfolioState["picker"]> }) {
  const { sectionRef, onKeyDown } = useDialogFocus(adder.cancel);
  const title = `${picker.label} 문항을 담을 곳`;
  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="담을 곳 창 닫기" className="absolute inset-0 bg-fg/40" onClick={adder.cancel} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} className="absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg outline-none">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-semibold">{title}</h2>
          <button type="button" className={BTN} onClick={adder.cancel}>
            닫기
          </button>
        </div>
        <ul className="flex flex-col gap-2">
          {picker.options.map((option) => (
            <li key={`${option.templateId}:${option.key ?? ""}`}>
              <button type="button" className={`${BTN} w-full gap-3`} disabled={option.contained} onClick={() => void adder.choose(option)}>
                <span>{option.name}</span>
                {option.contained && <span>담겨 있음</span>}
              </button>
            </li>
          ))}
        </ul>
        <LoginEndedNotice inDialog />
      </section>
    </div>
  );
}
