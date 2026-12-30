// 서버 시간표(`GET courses/:courseId/access`)를 반복해서 묻는 도구(이슈 145). React와 분리해 가짜 타이머로 시험한다.
// 성공하면 nextDelay가 정한 간격으로, 실패(네트워크·5xx)하면 지수 백오프(2초에서 시작해 최대 60초)로 다시 묻는다: 데이터가 있든 없든 쉬지 않고 두드리지 않는다.
// 401(세션 끝남)이면 재시도를 멈추고 onUnauthorized로 넘긴다.

export type PollOutcome<T> = { kind: "ok"; data: T } | { kind: "unauthorized" } | { kind: "error" };

export const BACKOFF_START_MS = 2_000;
export const BACKOFF_MAX_MS = 60_000;

/** 연속 실패 `failures`번째(1부터) 뒤의 대기 시간 */
export const backoffMs = (failures: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.max(0, failures - 1));

type Options<T> = {
  load: () => Promise<PollOutcome<T>>;
  onData: (data: T) => void;
  onUnauthorized: () => void;
  /** 네트워크 실패·5xx. 다시 묻는 것은 poller가 한다. */
  onError?: () => void;
  /** 성공한 응답 뒤 다음에 묻기까지의 시간 */
  nextDelay: (data: T) => number;
};

export class AccessPoller<T> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private stopped = true;
  private generation = 0;
  private inflight = false;
  private refreshQueued = false;

  constructor(private readonly o: Options<T>) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 탭 복귀·온라인 복귀 때: 대기 중인 다음 요청을 당겨 바로 묻는다(백오프도 처음으로). */
  refresh(): void {
    if (this.stopped) return;
    this.failures = 0;
    if (this.inflight) this.refreshQueued = true; // 요청이 겹치지 않게, 응답이 온 뒤 바로 한 번 더 묻는다
    else this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), delay);
  }

  private async run(): Promise<void> {
    this.timer = null;
    const generation = this.generation;
    this.inflight = true;
    const outcome = await this.o.load().finally(() => {
      this.inflight = false;
    });
    if (this.stopped || generation !== this.generation) return;
    const queued = this.refreshQueued;
    this.refreshQueued = false;
    if (outcome.kind === "unauthorized") {
      this.stop();
      this.o.onUnauthorized();
      return;
    }
    if (outcome.kind === "error") {
      this.failures++;
      this.o.onError?.();
      this.schedule(queued ? 0 : backoffMs(this.failures));
      return;
    }
    this.failures = 0;
    this.o.onData(outcome.data);
    this.schedule(queued ? 0 : this.o.nextDelay(outcome.data));
  }
}
