import type { TabAccess } from "@/components/access/use-tab-access";

// 시간표에 따른 표 입력의 열고 닫기(이슈 145). 닫히면 저장이 끝나기를 기다리지 않고 바로 잠그고(와이파이가 멈춰도 입력이 계속되지 않는다)
// 저장은 그와 함께 시도한다(서버가 423을 주면 저장기가 기기에 보관한다). 다시 열리면 언제나 보관분을 보낸다.

export type TimeGate = {
  locked: () => boolean;
  apply: (phase: TabAccess["phase"]) => void;
};

export function createTimeGate(saver: { flush: () => Promise<void>; retry: () => Promise<void> }, onLock: (locked: boolean) => void): TimeGate {
  let locked = false;
  return {
    locked: () => locked,
    apply(phase) {
      if (phase === "closing") void saver.flush(); // 종료 1분 전에 한 번 저장해 둔다
      if (phase === "closed" && !locked) {
        locked = true;
        onLock(true);
        void saver.flush();
      }
      if ((phase === "open" || phase === "closing") && locked) {
        locked = false;
        onLock(false);
        void saver.retry();
      }
    },
  };
}

/** 탭의 시간(시간표)과 과제 마감(ADR 0027)을 합친 상태. 마감이 없으면 null이다. 어느 쪽이든 닫히면 닫힌다. */
export function combinePhase(tab: TabAccess["phase"], deadline: TabAccess["phase"] | null): TabAccess["phase"] {
  if (tab === "closed" || deadline === "closed") return "closed";
  return tab === "closing" || deadline === "closing" ? "closing" : tab;
}
