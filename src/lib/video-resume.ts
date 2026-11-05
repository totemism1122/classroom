// 영상 이어보기(ADR 0018 5절): 재생 위치는 이 기기의 localStorage에만 둔다. 서버에는 아무것도 보내지 않는다.
// 키에 학생 id를 넣어 기기를 나눠 쓰는 학생끼리 위치가 섞이지 않게 한다. 저장소 접근은 모두 try/catch다(막힌 브라우저에서도 화면은 동작하고 이어보기만 없다).

/** 재생 중 위치를 쓰는 간격(밀리초). */
export const RESUME_INTERVAL_MS = 5_000;
/** 끝에서 이 초 안이면 다 본 것으로 보고 위치를 지운다. */
export const RESUME_END_MARGIN_SECONDS = 5;
/** 이보다 앞(처음)이면 이어볼 가치가 없어 저장하지 않는다(이미 있는 기록은 그대로 둔다: 이어보기로 옮기기 직전의 0초가 기록을 지우면 안 된다). */
const RESUME_MIN_SECONDS = 3;
const RESUME_MAX_SECONDS = 24 * 60 * 60;

export type ResumeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const resumeKey = (studentId: string, fileId: string) => `classroom.video.${studentId}.${fileId}`;

/** 브라우저의 localStorage. 접근이 막혀 있으면(사생활 보호 모드·정책) null. */
export function browserStorage(): ResumeStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 저장된 위치(초). 없거나 숫자가 아니거나 범위 밖이면 null. */
export function loadResume(storage: ResumeStorage | null, key: string): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= RESUME_MIN_SECONDS && seconds <= RESUME_MAX_SECONDS ? seconds : null;
  } catch {
    return null;
  }
}

export function clearResume(storage: ResumeStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // 이어보기만 포기한다
  }
}

/**
 * 현재 위치(초)를 쓴다. 끝 5초 안이면 위치 대신 기록을 지운다(다 본 영상은 처음부터 다시 보게). 처음 몇 초는 쓰지도 지우지도 않는다.
 * duration을 모르면(0·NaN) 끝 판정은 건너뛴다.
 */
export function saveResume(storage: ResumeStorage | null, key: string, seconds: number, duration: number): void {
  if (!storage || !Number.isFinite(seconds)) return;
  const nearEnd = Number.isFinite(duration) && duration > 0 && seconds >= duration - RESUME_END_MARGIN_SECONDS;
  if (nearEnd) return clearResume(storage, key);
  if (seconds < RESUME_MIN_SECONDS) return;
  try {
    storage.setItem(key, String(Math.floor(seconds)));
  } catch {
    // 용량 초과·쓰기 금지: 이어보기만 포기한다
  }
}

/**
 * 서버가 만든 임베드 주소에 이어볼 위치(초)와 이 사이트의 origin을 더한다. 호스트·경로는 그대로 두고 쿼리·해시만 붙이므로 iframe이 열리는 곳은 달라지지 않는다.
 * 유튜브는 `start`(정수 초)와 `origin`(재생 위치 메시지를 받을 창, IFrame 프로토콜이 요구한다) 쿼리, Vimeo는 `#t=<초>s` 해시다.
 * 이동을 플레이어 명령(seekTo)으로 하지 않고 주소로 하는 이유: 명령은 아직 시작하지 않은 영상을 저절로 재생시킨다.
 */
export function embedUrlAt(embedUrl: string, provider: "youtube" | "vimeo", seconds: number | null, pageOrigin?: string): string {
  if (seconds === null && pageOrigin === undefined) return embedUrl;
  const url = new URL(embedUrl);
  if (provider === "youtube") {
    if (seconds !== null) url.searchParams.set("start", String(Math.floor(seconds)));
    if (pageOrigin !== undefined) url.searchParams.set("origin", pageOrigin);
  } else if (seconds !== null) url.hash = `t=${Math.floor(seconds)}s`;
  return url.toString();
}
