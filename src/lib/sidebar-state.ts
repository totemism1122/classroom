// 사이드바 접힘 상태를 기기에 기억한다(localStorage). 저장소는 막혀 있거나 던질 수 있으므로(사생활 보호 모드, 사이트 데이터 차단)
// 읽기·쓰기를 모두 try/catch로 감싸고, 저장하지 못해도 이 탭 안에서는 값을 유지한다.
// useSyncExternalStore용 구독을 함께 둔다: 같은 탭의 여러 컴포넌트와 다른 탭의 변경(storage 이벤트)이 모두 반영된다.

export type SidebarPref = "expanded" | "collapsed" | null;

export const SIDEBAR_KEY = "classroom.sidebar";

let memory: SidebarPref = null;
const listeners = new Set<() => void>();

const isPref = (value: unknown): value is "expanded" | "collapsed" => value === "expanded" || value === "collapsed";

/** null이면 저장된 선택이 없다는 뜻이다(화면 폭에 따른 기본값을 쓴다). */
export function readSidebarPref(): SidebarPref {
  try {
    const stored = localStorage.getItem(SIDEBAR_KEY);
    if (isPref(stored)) return stored;
  } catch {
    /* 저장소를 쓸 수 없으면 이 탭의 값만 쓴다 */
  }
  return memory;
}

export function writeSidebarPref(pref: SidebarPref): void {
  memory = pref;
  try {
    if (pref === null) localStorage.removeItem?.(SIDEBAR_KEY);
    else localStorage.setItem(SIDEBAR_KEY, pref);
  } catch {
    /* 저장하지 못해도 memory에는 남아 있다 */
  }
  for (const listener of listeners) listener();
}

export function subscribeSidebarPref(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === SIDEBAR_KEY || event.key === null) listener();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
