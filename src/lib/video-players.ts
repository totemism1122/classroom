// 영상 재생 위치 추적(ADR 0018 5절, ADR 0019 "열어 둔 것"): 유튜브 IFrame API·Vimeo Player SDK로 위치를 읽어 localStorage에 5초마다 쓴다.
// 이 파일은 브라우저 전용이다(서버 렌더 중에는 부르지 않는다). 두 외부 스크립트는 CSP `'strict-dynamic'` 아래에서 우리 청크(nonce)가 만든 <script>로 들어온다.
// 불러오지 못하면(차단·오프라인·시간 초과) 던진다: 부르는 쪽은 이어보기만 포기하고 재생은 그대로 둔다.

import { RESUME_INTERVAL_MS, clearResume, saveResume, type ResumeStorage } from "./video-resume";

const YOUTUBE_API_SRC = "https://www.youtube.com/iframe_api";
const VIMEO_API_SRC = "https://player.vimeo.com/api/player.js";
/** 플레이어를 직접 만들 때의 호스트(기본 www.youtube.com은 CSP frame-src에 없다). 이미 있는 nocookie iframe에 붙일 때도 같은 값을 준다. */
export const YOUTUBE_PLAYER_HOST = "https://www.youtube-nocookie.com";
const LOAD_TIMEOUT_MS = 15_000;

// ---- 외부 API의 최소 모양(필요한 것만) ----
type YouTubePlayer = { getCurrentTime(): number; getDuration(): number; getPlayerState(): number };
type YouTubeApi = {
  Player: new (
    target: HTMLIFrameElement,
    options: { host: string; events: { onReady?: () => void; onStateChange?: (event: { data: number }) => void } },
  ) => YouTubePlayer;
  PlayerState: { ENDED: number; PLAYING: number; PAUSED: number };
};
type VimeoTimeData = { seconds: number; duration: number };
type VimeoPlayer = { on(event: string, callback: (data: VimeoTimeData) => void): void; off(event: string, callback?: (data: VimeoTimeData) => void): void };
type VimeoApi = { Player: new (target: HTMLIFrameElement) => VimeoPlayer };
type ApiWindow = Window & { YT?: Partial<YouTubeApi>; onYouTubeIframeAPIReady?: () => void; Vimeo?: Partial<VimeoApi> };
const apiWindow = () => window as ApiWindow;

/**
 * 이 문서의 CSP nonce. 브라우저는 nonce 속성을 DOM에서 지우지만(값 유출 방지) 요소의 nonce 프로퍼티는 남는다.
 * 로더 <script>에 같은 nonce를 붙인다. (strict-dynamic이라 nonce가 없어도 우리 스크립트가 만든 <script>는 허용되지만, 허용 근거를 요청의 nonce로 분명히 한다.)
 */
function pageNonce(): string | undefined {
  for (const script of document.querySelectorAll<HTMLScriptElement>("script[nonce]")) {
    if (script.nonce) return script.nonce;
  }
  return undefined;
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    const nonce = pageNonce();
    if (nonce) script.nonce = nonce;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`스크립트를 불러오지 못했습니다: ${src}`));
    document.head.append(script);
  });
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}을(를) 시간 안에 불러오지 못했습니다.`)), LOAD_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

let youtubeApi: Promise<YouTubeApi> | null = null;
let vimeoApi: Promise<VimeoApi> | null = null;

// 실패하면 캐시를 비워 다음 호출이 다시 시도하게 한다.
export function loadYouTubeApi(): Promise<YouTubeApi> {
  youtubeApi ??= withTimeout(
    new Promise<YouTubeApi>((resolve, reject) => {
      const w = apiWindow();
      if (w.YT?.Player) return resolve(w.YT as YouTubeApi);
      const previous = w.onYouTubeIframeAPIReady;
      w.onYouTubeIframeAPIReady = () => {
        previous?.();
        resolve(w.YT as YouTubeApi);
      };
      loadScript(YOUTUBE_API_SRC).catch(reject);
    }),
    "유튜브 플레이어 API",
  ).catch((error: unknown) => {
    youtubeApi = null;
    throw error;
  });
  return youtubeApi;
}

export function loadVimeoApi(): Promise<VimeoApi> {
  vimeoApi ??= withTimeout(
    (async () => {
      if (!apiWindow().Vimeo?.Player) await loadScript(VIMEO_API_SRC);
      const api = apiWindow().Vimeo;
      if (!api?.Player) throw new Error("Vimeo 플레이어 SDK가 올바르게 불러와지지 않았습니다.");
      return api as VimeoApi;
    })(),
    "Vimeo 플레이어 SDK",
  ).catch((error: unknown) => {
    vimeoApi = null;
    throw error;
  });
  return vimeoApi;
}

export type ResumeTarget = { storage: ResumeStorage; key: string };

/**
 * 이미 화면에 있는 영상 iframe에 붙어 재생 위치를 쓴다: 재생 중 5초마다, 일시정지·끝·화면을 떠날 때.
 * 끝 5초 안이면 기록을 지운다(saveResume). 돌려주는 함수가 감시를 멈춘다(iframe은 건드리지 않는다: 지우는 것은 React다).
 */
export async function trackYouTube(iframe: HTMLIFrameElement, { storage, key }: ResumeTarget): Promise<() => void> {
  const YT = await loadYouTubeApi();
  let player: YouTubePlayer | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  // 화면을 떠나는 중에는 iframe이 이미 사라져 플레이어가 응답하지 못할 수 있다(그때는 쓰지 않는다).
  const save = (onlyWhilePlaying: boolean) => {
    if (!player) return;
    try {
      if (onlyWhilePlaying && player.getPlayerState() !== YT.PlayerState.PLAYING) return;
      saveResume(storage, key, player.getCurrentTime(), player.getDuration());
    } catch {
      // 이어보기만 포기한다
    }
  };
  const onHide = () => save(true);

  // 이미 있는 nocookie iframe(enablejsapi=1)에 붙는다. host를 같이 주어 API가 기본 호스트(www.youtube.com)로 말을 걸지 않게 한다.
  const created = new YT.Player(iframe, {
    host: YOUTUBE_PLAYER_HOST,
    events: {
      onReady: () => {
        if (stopped) return;
        player = created;
        timer = setInterval(() => save(true), RESUME_INTERVAL_MS);
      },
      onStateChange: ({ data }) => {
        if (data === YT.PlayerState.PAUSED || data === YT.PlayerState.ENDED) save(false);
      },
    },
  });
  window.addEventListener("pagehide", onHide);

  return () => {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener("pagehide", onHide);
    onHide();
  };
}

export async function trackVimeo(iframe: HTMLIFrameElement, { storage, key }: ResumeTarget): Promise<() => void> {
  const Vimeo = await loadVimeoApi();
  const player = new Vimeo.Player(iframe);
  let last: VimeoTimeData | null = null;
  let lastSavedAt = 0;

  const onTime = (data: VimeoTimeData) => {
    last = data;
    const now = Date.now();
    if (now - lastSavedAt < RESUME_INTERVAL_MS) return;
    lastSavedAt = now;
    saveResume(storage, key, data.seconds, data.duration);
  };
  const flush = () => {
    if (last) saveResume(storage, key, last.seconds, last.duration);
  };
  const onEnded = () => {
    last = null; // 끝난 뒤 화면을 떠날 때 flush가 예전 위치를 다시 쓰지 않게 한다
    clearResume(storage, key);
  };

  player.on("timeupdate", onTime);
  player.on("pause", flush);
  player.on("ended", onEnded);
  window.addEventListener("pagehide", flush);

  return () => {
    player.off("timeupdate", onTime);
    player.off("pause", flush);
    player.off("ended", onEnded);
    window.removeEventListener("pagehide", flush);
    flush();
  };
}
