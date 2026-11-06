// 영상 재생 위치 추적(ADR 0018 5절, ADR 0019): 유튜브·Vimeo iframe과 postMessage로 직접 말해 재생 위치를 읽고 localStorage에 5초마다 쓴다.
// 외부 SDK 스크립트(YouTube IFrame API·Vimeo Player SDK)는 불러오지 않는다: `strict-dynamic` 아래의 외부 스크립트는 이 앱의 출처 권한으로 돌아
// 학생 쿠키로 같은 출처 API를 부를 수 있다. 이어보기에 필요한 것은 위치 읽기뿐이라 메시지 프로토콜로 충분하다.
// 메시지는 보낸 곳이 이 iframe의 contentWindow이고 origin이 정확히 그 영상 호스트일 때만 받고, 값은 video-messages.ts가 모양을 검사한다.
// 브라우저 전용이다(서버 렌더 중에는 부르지 않는다). 프로토콜이 바뀌거나 응답이 없으면 이어보기만 안 되고 재생은 그대로다.

import { VIMEO_ORIGIN, YOUTUBE_ORIGIN, YOUTUBE_STATE, parseVimeoMessage, parseYouTubeMessage } from "./video-messages";
import { RESUME_INTERVAL_MS, clearResume, saveResume, type ResumeStorage } from "./video-resume";

export type ResumeTarget = { storage: ResumeStorage; key: string };

const HANDSHAKE_INTERVAL_MS = 1_000;
const HANDSHAKE_MAX_TRIES = 30;

/** iframe 쪽으로 보낸다. 대상 origin을 지정하므로 iframe이 다른 곳으로 이동했다면 전달되지 않는다. 유튜브는 JSON 문자열을, Vimeo는 객체를 받는다(trackVimeo). */
function sendTo(iframe: HTMLIFrameElement, origin: string, message: object, asJson: boolean): void {
  iframe.contentWindow?.postMessage(asJson ? JSON.stringify(message) : message, origin);
}

/** 이 iframe의 이 호스트에서 온 메시지만 통과시킨다. */
function listen(iframe: HTMLIFrameElement, origin: string, handle: (data: unknown) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== origin || event.source !== iframe.contentWindow) return;
    handle(event.data);
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

/** 응답이 올 때까지 인사를 되풀이한다(iframe이 아직 로드 중이면 첫 메시지는 사라진다). 첫 응답이 오면 멈춘다. */
function handshake(iframe: HTMLIFrameElement, hello: () => void): { heard: () => void; stop: () => void } {
  let tries = 0;
  const timer = setInterval(() => {
    if (++tries > HANDSHAKE_MAX_TRIES) return stop();
    hello();
  }, HANDSHAKE_INTERVAL_MS);
  const stop = () => clearInterval(timer);
  iframe.addEventListener("load", hello);
  hello();
  return {
    heard: stop,
    stop: () => {
      stop();
      iframe.removeEventListener("load", hello);
    },
  };
}

/**
 * 유튜브 임베드(`enablejsapi=1`, `origin=<이 사이트>`)에 붙는다: `listening` 인사를 보내면 플레이어가 `infoDelivery`(currentTime·duration·playerState)를 보낸다.
 * 재생 중 5초마다, 일시정지·끝·화면을 떠날 때 쓴다. 끝 5초 안이면 기록을 지운다(saveResume). 돌려주는 함수가 감시를 멈춘다.
 */
export function trackYouTube(iframe: HTMLIFrameElement, { storage, key }: ResumeTarget): () => void {
  let time = 0;
  let duration = 0;
  let state = -1;
  let seen = false; // 위치를 한 번이라도 받았다(받기 전의 0초를 쓰지 않는다)

  const save = (onlyWhilePlaying: boolean) => {
    if (!seen || (onlyWhilePlaying && state !== YOUTUBE_STATE.PLAYING)) return;
    saveResume(storage, key, time, duration);
  };

  const shake = handshake(iframe, () => {
    sendTo(iframe, YOUTUBE_ORIGIN, { event: "listening", id: 1, channel: "widget" }, true);
    sendTo(iframe, YOUTUBE_ORIGIN, { event: "command", func: "addEventListener", args: ["onStateChange"], id: 1, channel: "widget" }, true);
  });
  const unlisten = listen(iframe, YOUTUBE_ORIGIN, (data) => {
    const update = parseYouTubeMessage(data);
    if (!update) return;
    shake.heard();
    if (update.time !== undefined) {
      time = update.time;
      seen = true;
    }
    if (update.duration !== undefined) duration = update.duration;
    if (update.state !== undefined) {
      const changed = update.state !== state;
      state = update.state;
      if (changed && (state === YOUTUBE_STATE.PAUSED || state === YOUTUBE_STATE.ENDED)) save(false);
    }
  });
  const timer = setInterval(() => save(true), RESUME_INTERVAL_MS);
  const onHide = () => save(true);
  window.addEventListener("pagehide", onHide);

  return () => {
    onHide();
    clearInterval(timer);
    window.removeEventListener("pagehide", onHide);
    unlisten();
    shake.stop();
  };
}

/**
 * Vimeo 플레이어: `addEventListener`로 timeupdate·pause·ended를 구독한다. timeupdate는 5초 간격으로만 쓴다(첫 이벤트는 바로).
 * 구독은 공식 SDK처럼 객체로 보낸다. JSON 문자열로 보내면 Vimeo가 옛 이름(`playProgress`·`finish`)으로 답해 위치가 저장되지 않았다(#84).
 */
export function trackVimeo(iframe: HTMLIFrameElement, { storage, key }: ResumeTarget): () => void {
  let last: { seconds: number; duration: number } | null = null;
  let lastSavedAt = 0;

  const flush = () => {
    if (last) saveResume(storage, key, last.seconds, last.duration);
  };
  const subscribe = () => {
    for (const value of ["timeupdate", "pause", "ended"]) sendTo(iframe, VIMEO_ORIGIN, { method: "addEventListener", value }, false);
  };

  const shake = handshake(iframe, subscribe);
  const unlisten = listen(iframe, VIMEO_ORIGIN, (data) => {
    const event = parseVimeoMessage(data);
    if (!event) return;
    shake.heard();
    if (event.kind === "ready") return subscribe();
    if (event.kind === "pause") return flush();
    if (event.kind === "ended") {
      last = null; // 끝난 뒤 화면을 떠날 때 flush가 예전 위치를 다시 쓰지 않게 한다
      return clearResume(storage, key);
    }
    last = { seconds: event.seconds, duration: event.duration };
    const now = Date.now();
    if (now - lastSavedAt < RESUME_INTERVAL_MS) return;
    lastSavedAt = now;
    flush();
  });
  window.addEventListener("pagehide", flush);

  return () => {
    flush();
    window.removeEventListener("pagehide", flush);
    unlisten();
    shake.stop();
  };
}
