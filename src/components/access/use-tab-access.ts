"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { nextCheckDelayMs, nextPhaseDelayMs, toSample, viewAt, type TabSample, type TabView } from "@/lib/access-clock";
import { getJson } from "@/lib/api-client";
import type { AccessTab } from "@/modules/access";
import type { StudentAccess } from "@/modules/access/settings";

// 학생 화면이 서버의 `GET courses/:courseId/access`를 기준으로 탭의 열림·닫힘을 따라가는 훅(이슈 145, ADR 0024 6절).
// 판정은 서버가 한다: 화면은 서버가 준 now·경계 시각과 받은 순간의 단조 시계 차이로만 남은 시간을 어림하고(src/lib/access-clock.ts), 경계 직후와 주기마다 서버에 다시 묻는다.
// 열려 있을 때는 느리게, 닫혀 있을 때는 빠르게 묻는다(교사가 "지금 열기"를 누르면 곧 이어서 쓸 수 있게). 탭이 다시 보이거나 온라인으로 돌아오면 바로 묻는다.

const POLL_OPEN_MS = 30_000;
const POLL_CLOSED_MS = 10_000;

export type AccessPoll = { data: StudentAccess | null; receivedAtMs: number };

/** 이 강좌의 access 응답을 따라간다. `tabs`는 경계 직후 다시 묻는 시점을 정할 탭들이다. */
export function useAccessPoll(courseId: string, tabs: readonly AccessTab[]): AccessPoll {
  const [poll, setPoll] = useState<AccessPoll>({ data: null, receivedAtMs: 0 });
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async () => {
    const result = await getJson<StudentAccess>(`/api/courses/${courseId}/access`);
    if (result.ok) setPoll({ data: result.data, receivedAtMs: performance.now() });
    else setAttempt((n) => n + 1); // 실패하면 같은 간격으로 다시 시도한다
  }, [courseId]);

  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && void load();
    window.addEventListener("online", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const tabKey = tabs.join(",");
  useEffect(() => {
    const { data, receivedAtMs } = poll;
    let delay = POLL_CLOSED_MS;
    if (data) {
      const delays = tabKey.split(",").map((tab) => {
        const sample = toSample(data.now, data.tabs[tab as AccessTab], receivedAtMs);
        return sample ? nextCheckDelayMs(sample, performance.now(), sample.open ? POLL_OPEN_MS : POLL_CLOSED_MS) : POLL_CLOSED_MS;
      });
      delay = Math.min(...delays);
    }
    const timer = setTimeout(() => void load(), data ? delay : 0); // 처음에는 바로 묻는다
    return () => clearTimeout(timer);
  }, [poll, attempt, tabKey, load]);

  return poll;
}

export type TabAccess = {
  /** 서버 응답을 받기 전에는 unknown(막지 않는다: 쓰기 차단은 서버의 423이 맡는다) */
  phase: "unknown" | TabView["phase"];
  sample: TabSample | null;
  /** 닫혀 있을 때 다음에 열리는 순간(모르면 null) */
  opensAtMs: number | null;
};

/** 한 탭의 서버 기준 상태. phase는 경계 순간에만 바뀌어(초마다 다시 그리지 않는다) 표 화면이 그때만 다시 그려진다. */
export function useTabAccess(courseId: string, tab: AccessTab): TabAccess {
  const tabs = useMemo(() => [tab], [tab]);
  const { data, receivedAtMs } = useAccessPoll(courseId, tabs);
  const sample = useMemo(() => (data ? toSample(data.now, data.tabs[tab], receivedAtMs) : null), [data, receivedAtMs, tab]);
  const [view, setView] = useState<TabView | null>(null);

  useEffect(() => {
    if (!sample) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      const now = performance.now();
      const next = viewAt(sample, now);
      setView((prev) => (prev && prev.phase === next.phase && prev.opensAtMs === next.opensAtMs ? prev : next)); // 같은 상태면 다시 그리지 않는다
      const delay = nextPhaseDelayMs(sample, now);
      if (delay !== null) timer = setTimeout(apply, delay + 5);
    };
    apply();
    return () => clearTimeout(timer);
  }, [sample]);

  return { phase: view?.phase ?? "unknown", sample, opensAtMs: view?.opensAtMs ?? null };
}
