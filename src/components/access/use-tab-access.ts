"use client";

import { useEffect, useMemo, useState } from "react";
import { nextCheckDelayMs, nextPhaseDelayMs, toSample, viewAt, type TabSample, type TabView } from "@/lib/access-clock";
import { AccessPoller } from "@/lib/access-poller";
import { getJson } from "@/lib/api-client";
import type { AccessTab } from "@/modules/access";
import type { StudentAccess } from "@/modules/access/settings";
import { announceLoginEnded } from "./login-ended-notice";

// 학생 화면이 서버의 `GET courses/:courseId/access`를 기준으로 탭의 열림·닫힘을 따라가는 훅(이슈 145, ADR 0024 6절).
// 판정은 서버가 한다: 화면은 서버가 준 now·경계 시각과 받은 순간의 단조 시계 차이로만 남은 시간을 어림하고(src/lib/access-clock.ts), 경계 직후와 주기마다 서버에 다시 묻는다.
// 열려 있을 때는 느리게, 닫혀 있을 때는 빠르게 묻는다(교사가 "지금 열기"를 누르면 곧 이어서 쓸 수 있게). 탭이 다시 보이거나 온라인으로 돌아오면 바로 묻는다.

const POLL_OPEN_MS = 30_000;
// 닫혀 있을 때: 다음 열림 시각을 알면 그 근처까지 30초 간격(경계 직전에는 nextCheckDelayMs가 당긴다), 모르면(8일 안에 열리지 않음) 교사의 "지금 열기"를 기다리므로 15초.
// 학생 30명×기기 수 기준 닫힌 탭 대기 요청은 초당 2~4건 이하다. 실패하면 AccessPoller가 2~60초 지수 백오프로 늦춘다.
const POLL_CLOSED_KNOWN_MS = 30_000;
const POLL_CLOSED_UNKNOWN_MS = 15_000;

/** 화면이 따라갈 수 있는 것: 탭 다섯 개와 AI를 막는 수행평가(ADR 0024 2절, 묶인 과목은 ADR 0038 7절) */
export type AccessKey = AccessTab | "aiBlock";
const statusOf = (data: StudentAccess, key: AccessKey) => (key === "aiBlock" ? data.aiBlock : data.tabs[key]);

/** failed는 마지막 확인이 실패해 data가 낡았을 수 있다는 뜻이다(모르면 보이지 않아야 하는 표시가 본다). */
export type AccessPoll = { data: StudentAccess | null; receivedAtMs: number; failed?: boolean };

/** 과제 마감을 "그 시각에 닫히는 탭"처럼 본 표본. 마감이 없으면 null. 판정은 서버가 하고 화면은 남은 시간만 어림한다. */
export function deadlineSample(data: StudentAccess, templateId: string, receivedAtMs: number): TabSample | null {
  const at = data.deadlines?.[templateId];
  if (at === undefined) return null;
  const sample = toSample(data.now, { open: true, closesAt: at, opensAt: null }, receivedAtMs);
  if (!sample) return null;
  return { ...sample, open: sample.closesAtMs !== null && sample.closesAtMs > sample.serverNowMs };
}

/** 다음에 서버에 묻기까지의 시간: 보는 탭(과 보는 과제의 마감) 중 가장 가까운 것 기준 */
export function delayFor(data: StudentAccess, tabs: readonly AccessKey[], receivedAtMs: number, templateId?: string): number {
  const due = templateId === undefined ? null : deadlineSample(data, templateId, receivedAtMs);
  return Math.min(
    due?.open ? nextCheckDelayMs(due, receivedAtMs, POLL_OPEN_MS) : Number.POSITIVE_INFINITY,
    ...tabs.map((tab) => {
      const sample = toSample(data.now, statusOf(data, tab), receivedAtMs);
      // 수행평가 진행 상태는 "진행 아님"이 평상시라 시작을 몰라도 느리게 묻는다(늦게 알아도 서버의 423이 막는다).
      const unknownPoll = tab === "aiBlock" ? POLL_CLOSED_KNOWN_MS : POLL_CLOSED_UNKNOWN_MS;
      if (!sample) return unknownPoll;
      const poll = sample.open ? POLL_OPEN_MS : sample.opensAtMs !== null ? POLL_CLOSED_KNOWN_MS : unknownPoll;
      return nextCheckDelayMs(sample, receivedAtMs, poll);
    }),
  );
}

type Watcher = { tabs: readonly AccessKey[]; templateId?: string; onPoll: (poll: AccessPoll) => void };
type Feed = { watchers: Set<Watcher>; poller: AccessPoller<AccessPoll>; stop: () => void };

// 강좌마다 확인 요청은 하나다(이슈 307): 메뉴의 자물쇠·안내·표 화면이 함께 보고, 다음에 묻는 시각은 가장 가까운 것이 정한다.
const feeds = new Map<string, Feed>();

function openFeed(courseId: string): Feed {
  const watchers = new Set<Watcher>();
  let last: AccessPoll = { data: null, receivedAtMs: 0 };
  const publish = (next: AccessPoll) => {
    last = next;
    watchers.forEach((watcher) => watcher.onPoll(next));
  };
  const poller = new AccessPoller<AccessPoll>({
    load: async () => {
      const result = await getJson<StudentAccess>(`/api/courses/${courseId}/access`);
      if (result.ok) return { kind: "ok", data: { data: result.data, receivedAtMs: performance.now() } };
      return result.status === 401 ? { kind: "unauthorized" } : { kind: "error" };
    },
    onData: publish,
    onError: () => publish({ ...last, failed: true }),
    onUnauthorized: () => {
      publish({ ...last, failed: true }); // 더 확인하지 않으므로 낡은 표시를 거둔다
      feed.stop(); // 다음에 붙는 화면은 새로 묻는다
      announceLoginEnded(); // 세션이 끝났다: 더 묻지 않고 알린다(새로 고침으로 끼어들면 진행 중인 이동을 끊는다)
    },
    nextDelay: (next) => Math.min(...[...watchers].map((w) => delayFor(next.data!, w.tabs, next.receivedAtMs, w.templateId))),
  });
  const onVisible = () => document.visibilityState === "visible" && poller.refresh();
  window.addEventListener("online", onVisible);
  document.addEventListener("visibilitychange", onVisible);
  const feed: Feed = {
    watchers,
    poller,
    stop: () => {
      poller.stop();
      window.removeEventListener("online", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      if (feeds.get(courseId) === feed) feeds.delete(courseId);
    },
  };
  feeds.set(courseId, feed);
  poller.start();
  return feed;
}

/** 이 강좌의 access 응답을 받는다. 붙을 때마다 바로 한 번 묻는다. 돌려주는 함수로 뗀다. */
export function watchAccess(courseId: string, watcher: Watcher): () => void {
  const shared = feeds.get(courseId);
  const feed = shared ?? openFeed(courseId);
  feed.watchers.add(watcher);
  shared?.poller.refresh();
  return () => {
    feed.watchers.delete(watcher);
    if (feed.watchers.size === 0) feed.stop();
  };
}

/** 이 강좌의 access 응답을 따라간다. `tabs`(와 과제의 마감)는 경계 직후 다시 묻는 시점을 정한다(tabs가 비어 있으면 묻지 않는다). */
export function useAccessPoll(courseId: string, tabs: readonly AccessKey[], templateId?: string): AccessPoll {
  const [poll, setPoll] = useState<AccessPoll>({ data: null, receivedAtMs: 0 });
  const tabKey = tabs.join(",");

  useEffect(() => {
    if (tabKey === "") return;
    return watchAccess(courseId, { tabs: tabKey.split(",") as AccessKey[], templateId, onPoll: setPoll });
  }, [courseId, tabKey, templateId]);

  return poll;
}

export type TabAccess = {
  /** 서버 응답을 받기 전에는 unknown(막지 않는다: 쓰기 차단은 서버의 423이 맡는다) */
  phase: "unknown" | TabView["phase"];
  sample: TabSample | null;
  /** 닫혀 있을 때 다음에 열리는 순간(모르면 null) */
  opensAtMs: number | null;
};

/** 보는 과제의 마감 상태(ADR 0027). 마감이 없거나 모르면 null. */
export type DeadlineAccess = { phase: TabAccess["phase"]; sample: TabSample };

/** 표본의 화면 상태. 경계 순간에만 바뀐다(초마다 다시 그리지 않는다). */
function usePhase(sample: TabSample | null): TabView | null {
  const [view, setView] = useState<TabView | null>(null);

  useEffect(() => {
    if (!sample) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = () => {
      const now = performance.now();
      // 이미 지난 마감의 표본은 open=false·opensAt 없음이라 viewAt이 closed를 준다.
      const next = viewAt(sample, now);
      setView((prev) => (prev && prev.phase === next.phase && prev.opensAtMs === next.opensAtMs ? prev : next)); // 같은 상태면 다시 그리지 않는다
      const delay = nextPhaseDelayMs(sample, now);
      if (delay !== null) timer = setTimeout(apply, delay + 5);
    };
    apply();
    return () => clearTimeout(timer);
  }, [sample]);

  return sample ? view : null;
}

/** 한 탭(또는 AI를 막는 수행평가)의 서버 기준 상태. tab이 null이면 묻지 않고 unknown이다. templateId를 주면 그 과제의 마감도 따라간다. 표 화면은 phase가 바뀔 때만 다시 그려진다. */
export function useTabAccess(courseId: string, tab: AccessKey | null, templateId?: string): TabAccess & { deadline: DeadlineAccess | null; poll: AccessPoll } {
  const tabs = useMemo(() => (tab === null ? [] : [tab]), [tab]);
  const poll = useAccessPoll(courseId, tabs, templateId);
  const { data, receivedAtMs } = poll;
  const sample = useMemo(() => (data && tab !== null ? toSample(data.now, statusOf(data, tab), receivedAtMs) : null), [data, receivedAtMs, tab]);
  const dueSample = useMemo(() => (data && templateId !== undefined ? deadlineSample(data, templateId, receivedAtMs) : null), [data, receivedAtMs, templateId]);
  const view = usePhase(sample);
  const due = usePhase(dueSample);

  return {
    phase: view?.phase ?? "unknown",
    sample,
    opensAtMs: view?.opensAtMs ?? null,
    deadline: dueSample ? { phase: due?.phase ?? "unknown", sample: dueSample } : null,
    poll,
  };
}
