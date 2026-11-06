// 영상 iframe이 부모 창에 보내는 postMessage의 해석(ADR 0018 5절, ADR 0019). 순수 함수라 서버·시험에서도 돈다.
// 이어보기는 재생 위치를 읽을 뿐이라 유튜브·Vimeo의 SDK 스크립트를 이 앱의 출처에서 실행하지 않고, iframe과 postMessage 프로토콜로 직접 말한다.
// 이 파일은 "받은 값이 믿을 만한 모양인가"만 판정한다. 보낸 곳(origin·source)의 확인은 부르는 쪽(video-players.ts)이 먼저 한다.

export const YOUTUBE_ORIGIN = "https://www.youtube-nocookie.com";
export const VIMEO_ORIGIN = "https://player.vimeo.com";

/** 재생 위치로 받아들이는 값의 범위(초). 24시간을 넘거나 음수·NaN은 버린다. */
const MAX_SECONDS = 24 * 60 * 60;

export const isSeconds = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS;

/** 유튜브 플레이어 상태(IFrame API의 PlayerState와 같은 값). */
export const YOUTUBE_STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2 } as const;

export type YouTubeUpdate = { time?: number; duration?: number; state?: number };

function parseJson(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string" || data.length > 10_000) return null;
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isState = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= -1 && value <= 5;

/**
 * 유튜브 임베드의 메시지. `infoDelivery`는 info에 currentTime·duration·playerState가 일부 또는 전부 들어 있고,
 * `onStateChange`는 info가 상태 숫자다. 모양이 다른 값은 모두 무시한다(null). 값마다 따로 검사하므로 한 필드가 틀려도 나머지는 받는다.
 */
export function parseYouTubeMessage(data: unknown): YouTubeUpdate | null {
  const message = parseJson(data);
  if (!message) return null;
  if (message.event === "onStateChange") return isState(message.info) ? { state: message.info } : null;
  if (message.event !== "infoDelivery") return null;
  const info = message.info;
  if (typeof info !== "object" || info === null) return null;
  const { currentTime, duration, playerState } = info as Record<string, unknown>;
  const update: YouTubeUpdate = {};
  if (isSeconds(currentTime)) update.time = currentTime;
  if (isSeconds(duration)) update.duration = duration;
  if (isState(playerState)) update.state = playerState;
  return Object.keys(update).length > 0 ? update : null;
}

export type VimeoEvent = { kind: "ready" } | { kind: "timeupdate"; seconds: number; duration: number } | { kind: "pause" } | { kind: "ended" };

/**
 * Vimeo는 보낸 쪽의 형식을 따라 답한다(실제 플레이어로 확인, #84): 객체로 말 걸면 객체로 `timeupdate`·`pause`·`ended`를, JSON 문자열로 말 걸면
 * 문자열로 옛 이름(`playProgress`·`finish`)을 보낸다. 우리는 객체로 말 걸므로 객체를 받는다. `ready`만 항상 문자열이다.
 * 객체는 직렬화하지 않고 `event`와 `data`의 값만 직접 읽는다: postMessage로 온 값은 구조화 복제본이라 getter·함수가 없고, 읽는 필드가 정해져 있어 크기 상한이 필요 없다
 * (큰 값을 JSON으로 바꾸면 오히려 지연된다). 문자열은 10,000자 상한 안에서 JSON으로 해석한다.
 */
function parseVimeoRecord(data: unknown): Record<string, unknown> | null {
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : parseJson(data);
}

/** Vimeo 플레이어의 메시지: ready·timeupdate(data.seconds·duration)·pause·ended만 받는다. */
export function parseVimeoMessage(data: unknown): VimeoEvent | null {
  const message = parseVimeoRecord(data);
  if (!message) return null;
  switch (message.event) {
    case "ready":
      return { kind: "ready" };
    case "pause":
      return { kind: "pause" };
    case "ended":
      return { kind: "ended" };
    case "timeupdate": {
      const payload = message.data;
      if (typeof payload !== "object" || payload === null) return null;
      const { seconds, duration } = payload as Record<string, unknown>;
      return isSeconds(seconds) ? { kind: "timeupdate", seconds, duration: isSeconds(duration) ? duration : 0 } : null;
    }
    default:
      return null;
  }
}
