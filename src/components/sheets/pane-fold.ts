// 「표만 보기」(쓰기 칸 접기, ADR 0040 7절)를 이 기기에 기억한다. localStorage를 못 쓰면 이 화면이 열려 있는 동안만 기억한다.

export const PANE_FOLD_KEY = "classroom.sheetPaneFolded";

export function createPaneFold(storage: () => Pick<Storage, "getItem" | "setItem">) {
  let chosen: boolean | null = null;
  const listeners = new Set<() => void>();
  return {
    read(): boolean {
      if (chosen !== null) return chosen;
      try {
        return storage().getItem(PANE_FOLD_KEY) === "1";
      } catch {
        return false;
      }
    },
    write(folded: boolean) {
      chosen = folded;
      try {
        storage().setItem(PANE_FOLD_KEY, folded ? "1" : "0");
      } catch {
        // 저장소가 막혔거나 가득 찼다: 이 화면에서는 chosen이 기억한다
      }
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export const paneFold = createPaneFold(() => window.localStorage);
