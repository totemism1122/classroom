import { seoulParts } from "@/lib/time";

// 워터마크(ADR 0018 6절·이력 #54): 문항 위에 반투명 대각선 문구를 반복해 겹친다. 스크린샷·촬영은 못 막으므로 유출 시 출처를 식별하는 것이 목적이다.
// 문구는 `번호 이름 MM-DD HH:mm`(이름이 없으면 번호만). 시각은 서버 시각이다: 클라이언트 시계를 믿지 않고 서버 응답의 Date 헤더로 보정한다
// (serverOffsetMs). 이것은 표시용 포맷이다. 열림·닫힘 판정(access.isOpen, 절대 규칙 3)이 아니라 시간대 비교 로직과 무관하다.

export type WatermarkStudent = { number: number; name: string | null };

const pad = (value: number) => String(value).padStart(2, "0");

/** 예: `07 홍길동 10-21 10:52`. 시각은 Asia/Seoul. */
export function watermarkText(student: WatermarkStudent, at: Date): string {
  const p = seoulParts(at);
  const stamp = `${p.date.slice(5)} ${pad(p.hour)}:${pad(p.minute)}`;
  return [pad(student.number), student.name, stamp].filter((part) => part !== null && part !== "").join(" ");
}

/** 서버 응답의 Date 헤더(초 단위)와 내 시계의 차이. 헤더가 없거나 읽을 수 없으면 null(보정하지 않는다). */
export function serverOffsetMs(serverDate: string | undefined, clientNow: number): number | null {
  if (!serverDate) return null;
  const server = Date.parse(serverDate);
  return Number.isNaN(server) ? null : server - clientNow;
}

const TILES = 240;
// 슬롯과 층의 모양은 클래스로만 정한다(색·간격은 tailwind 토큰). 지워지면 observer가 같은 값으로 되돌린다.
const SLOT_CLASS = "pointer-events-none absolute inset-0 z-10 overflow-hidden";
const LAYER_CLASS = "absolute left-1/2 top-1/2 flex w-[300%] -translate-x-1/2 -translate-y-1/2 -rotate-[30deg] flex-wrap gap-x-12 gap-y-10 text-cell font-semibold text-fg opacity-10";

function build(slot: HTMLElement, text: string): void {
  const doc = slot.ownerDocument;
  const layer = doc.createElement("div");
  layer.className = LAYER_CLASS;
  layer.setAttribute("aria-hidden", "true");
  for (let i = 0; i < TILES; i++) {
    const tile = doc.createElement("span");
    tile.className = "whitespace-nowrap";
    tile.textContent = text;
    layer.append(tile);
  }
  slot.className = SLOT_CLASS;
  slot.removeAttribute("style");
  slot.setAttribute("translate", "no"); // 번역 도구가 문구(번호·이름·시각)를 바꾸지 못하게
  slot.replaceChildren(layer);
}

export type WatermarkGuard = { setText(text: string): void; stop(): void };

/**
 * slot(React가 그리는 빈 div)에 워터마크를 그리고 지켜 준다. 슬롯 안이 바뀌거나 슬롯의 class·style이 바뀌면 되살리고,
 * 슬롯이 부모에서 빠지면 다시 붙인다. 층은 React가 아니라 이 함수가 만든 DOM이라, 개발자 도구로 지워도 React의 재조정이 깨지지 않는다.
 * 한계: 개발자 도구에서 이 감시를 멈추거나 CSS를 덮어쓰면 지울 수 있다(6절: 편집으로 지울 수 있으나 번거롭다).
 */
export function guardWatermark(slot: HTMLElement, initialText: string): WatermarkGuard {
  const parent = slot.parentElement;
  let text = initialText;
  const restore = () => {
    if (parent && !slot.isConnected) parent.append(slot);
    build(slot, text);
  };
  const observer = new MutationObserver((records) => {
    // 이 함수가 만든 변경은 observer를 멈추고 하므로 records에는 바깥의 변경만 있다. 부모의 변경은 슬롯이 빠진 것만 본다(React가 문항을 바꾸는 것은 무시).
    const tampered = records.some((record) => record.target !== parent || [...record.removedNodes].includes(slot));
    if (!tampered) return;
    observer.disconnect();
    restore();
    watch();
  });
  const watch = () => {
    observer.observe(slot, { childList: true, subtree: true, attributes: true, characterData: true });
    if (parent) observer.observe(parent, { childList: true });
  };

  build(slot, text);
  watch();
  return {
    setText(next) {
      if (next === text) return;
      text = next;
      observer.disconnect();
      build(slot, text);
      watch();
    },
    stop() {
      observer.disconnect();
    },
  };
}
