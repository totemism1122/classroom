// 학생 화면의 서버 기준 시계(이슈 145). 열림·닫힘 판정은 서버(access 모듈)가 하고, 화면은 서버가 준 now·경계 시각으로 남은 시간만 어림한다.
// 기기 시계(Date.now·new Date())는 쓰지 않는다: 응답을 받은 순간의 단조 시계(performance.now) 값과 지금 값의 차이만 서버 now에 더한다.
// 경계를 지난 어림은 화면 전환용일 뿐이고, 호출부가 곧 서버에 다시 물어 확인한다(서버가 423으로 막는 것이 최종 판정이다).

/** 종료 경고를 띄우는 남은 시간 */
export const WARN_BEFORE_MS = 60_000;
/** 종료 전의 조용한 남은 시간 안내를 띄우는 남은 시간(이슈 256) */
export const NOTICE_BEFORE_MS = 5 * 60_000;
/** 탭에 남은 분을 보이기 시작하는 남은 시간(이슈 337) */
const TAB_COUNTDOWN_MS = 60 * 60_000;
/** 경계 직후 서버에 다시 묻기까지의 여유(서버 시각이 경계를 확실히 지난 뒤) */
const CHECK_SLACK_MS = 300;
const MIN_CHECK_MS = 1_000;
/** 화면 상태 타이머의 상한. setTimeout은 2^31ms(약 24.8일)를 넘는 지연을 즉시 실행해 끝없이 돌기 때문에, 먼 경계는 나눠 기다린다. */
const MAX_PHASE_DELAY_MS = 3_600_000;

export type TabStatusInput = { open: boolean; closesAt: string | null; opensAt: string | null };

export type TabSample = {
  serverNowMs: number;
  /** 응답을 받은 순간의 단조 시계(performance.now) */
  receivedAtMs: number;
  open: boolean;
  closesAtMs: number | null;
  opensAtMs: number | null;
};

export type TabView = {
  /** closing: 열려 있고 종료까지 WARN_BEFORE_MS 이하 */
  phase: "open" | "closing" | "closed";
  /** 열려 있을 때 종료까지 남은 시간(종료 시각을 모르면 null) */
  remainingMs: number | null;
  /** 닫혀 있을 때 다음에 열리는 순간(모르면 null) */
  opensAtMs: number | null;
};

const parse = (iso: string | null): number | null => {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** 서버 응답(now와 한 탭의 상태)을 표본으로. now를 읽을 수 없으면 null. */
export function toSample(serverNow: string, status: TabStatusInput, receivedAtMs: number): TabSample | null {
  const serverNowMs = parse(serverNow);
  if (serverNowMs === null) return null;
  return { serverNowMs, receivedAtMs, open: status.open, closesAtMs: parse(status.closesAt), opensAtMs: parse(status.opensAt) };
}

const estimatedNow = (sample: TabSample, monoNowMs: number) => sample.serverNowMs + (monoNowMs - sample.receivedAtMs);

export function viewAt(sample: TabSample, monoNowMs: number): TabView {
  const now = estimatedNow(sample, monoNowMs);
  if (sample.open) {
    if (sample.closesAtMs === null) return { phase: "open", remainingMs: null, opensAtMs: null };
    const remainingMs = Math.max(0, sample.closesAtMs - now);
    if (remainingMs === 0) return { phase: "closed", remainingMs: 0, opensAtMs: null };
    return { phase: remainingMs <= WARN_BEFORE_MS ? "closing" : "open", remainingMs, opensAtMs: null };
  }
  if (sample.opensAtMs !== null && now >= sample.opensAtMs) return { phase: "open", remainingMs: null, opensAtMs: null };
  return { phase: "closed", remainingMs: null, opensAtMs: sample.opensAtMs };
}

/**
 * 조용한 안내에 보일 남은 시간. 표본(탭·과제 마감) 가운데 먼저 끝나는 쪽이 NOTICE_BEFORE_MS 이하이고 WARN_BEFORE_MS보다 많이 남았을 때만 준다
 * (그 뒤는 종료 1분 전 경고가 맡는다). 어느 하나라도 닫혔으면 null.
 */
export function endingSoonMs(samples: readonly (TabSample | null)[], monoNowMs: number): number | null {
  // 초 표시 사이에 온 새 표본은 받기 전 시각으로 계산하지 않는다(남은 시간이 잠깐 늘어 안내가 사라졌다 다시 읽힌다).
  const views = samples.flatMap((sample) => (sample ? [viewAt(sample, Math.max(monoNowMs, sample.receivedAtMs))] : []));
  if (views.some((view) => view.phase === "closed")) return null;
  const remaining = Math.min(...views.flatMap((view) => (view.remainingMs === null ? [] : [view.remainingMs])));
  return remaining <= NOTICE_BEFORE_MS && remaining > WARN_BEFORE_MS ? remaining : null;
}

/** 탭에 보일 남은 분(올림). 열려 있고 TAB_COUNTDOWN_MS 안에 닫힐 때만, 아니면 null. */
export function minutesLeft(sample: TabSample | null, monoNowMs: number): number | null {
  if (!sample) return null;
  const { remainingMs } = viewAt(sample, Math.max(monoNowMs, sample.receivedAtMs));
  return remainingMs !== null && remainingMs > 0 && remainingMs <= TAB_COUNTDOWN_MS ? Math.ceil(remainingMs / 60_000) : null;
}

/** 화면 상태(phase)가 바뀌는 순간까지의 시간(상한이 있어 먼 경계는 다시 불러 계산한다). 더 바뀔 일이 없으면 null(다음 변화는 서버에 다시 물어야 안다). */
export function nextPhaseDelayMs(sample: TabSample, monoNowMs: number): number | null {
  const delay = untilPhaseChangeMs(sample, estimatedNow(sample, monoNowMs));
  return delay === null ? null : Math.min(delay, MAX_PHASE_DELAY_MS);
}

function untilPhaseChangeMs(sample: TabSample, now: number): number | null {
  if (sample.open) {
    if (sample.closesAtMs === null) return null;
    const warnAt = sample.closesAtMs - WARN_BEFORE_MS;
    if (now < warnAt) return warnAt - now;
    return now < sample.closesAtMs ? sample.closesAtMs - now : null;
  }
  return sample.opensAtMs !== null && now < sample.opensAtMs ? sample.opensAtMs - now : null;
}

/** 다음에 서버에 묻기까지의 시간: 주기 점검과 가까운 경계 직후 중 빠른 쪽(최소 1초). */
export function nextCheckDelayMs(sample: TabSample, monoNowMs: number, pollMs: number): number {
  const boundary = sample.open ? sample.closesAtMs : sample.opensAtMs;
  if (boundary === null) return pollMs;
  const untilBoundary = boundary - estimatedNow(sample, monoNowMs) + CHECK_SLACK_MS;
  return Math.max(MIN_CHECK_MS, Math.min(pollMs, untilBoundary));
}
