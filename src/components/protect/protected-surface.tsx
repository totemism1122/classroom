"use client";

import { useEffect, useRef } from "react";
import { guardWatermark, watermarkText, type WatermarkStudent } from "./watermark";

// 문항이 그려지는 면(ADR 0018 6절·이력 #54): 선택·길게 눌러 저장·인쇄를 막는 CSS(.protect-surface), 가려야 할 때의 흐림, 워터마크 층.
// 복사·단축키 막기는 화면 단위(useCaptureGuards)라 여기 없다.

type Props = {
  student: WatermarkStudent;
  /** 서버 시각 − 내 시계(밀리초). 워터마크의 시각을 서버 시각으로 맞춘다. */
  serverOffsetMs: number;
  /** 탭을 떠났거나 창이 비활성이면, 그리고 돌아온 뒤 유지 시간(HOLD_AFTER_RETURN_MS, 약 1초) 동안 true: 내용을 흐리게 한다(워터마크는 흐리지 않는다). */
  obscured: boolean;
  children: React.ReactNode;
};

/** 분 단위 문구라 몇 초마다 확인하면 충분하다 */
const TICK_MS = 10_000;

export function ProtectedSurface({ student, serverOffsetMs, obscured, children }: Props) {
  const slotRef = useRef<HTMLDivElement>(null);
  const { number, name } = student;

  // 분이 바뀌면 문구만 갈아 끼운다.
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const currentText = () => watermarkText({ number, name }, new Date(Date.now() + serverOffsetMs));
    const guard = guardWatermark(slot, currentText());
    const timer = setInterval(() => guard.setText(currentText()), TICK_MS);
    return () => {
      clearInterval(timer);
      guard.stop();
    };
  }, [number, name, serverOffsetMs]);

  return (
    <div data-testid="problem-surface" data-obscured={obscured ? "true" : "false"} className="protect-surface relative overflow-hidden rounded border border-line bg-bg">
      <div className={obscured ? "blur-md" : undefined} data-testid="problem-content">
        {children}
      </div>
      <div ref={slotRef} data-testid="watermark" aria-hidden="true" translate="no" />
    </div>
  );
}
