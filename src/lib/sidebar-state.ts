// 사이드바 접힘 상태를 기기에 기억한다(localStorage). 저장소는 막혀 있거나 던질 수 있으므로(사생활 보호 모드, 사이트 데이터 차단)
// 읽기·쓰기를 모두 try/catch로 감싸고, 저장하지 못해도 이 탭 안에서는 값을 유지한다.
// useSyncExternalStore용 구독을 함께 둔다: 같은 탭의 여러 컴포넌트와 다른 탭의 변경(storage 이벤트)이 모두 반영된다.

export type SidebarPref = "expanded" | "collapsed" | null;

export const SIDEBAR_KEY = "classroom.sidebar";

let memory: SidebarPref = null;
// 화면이 잠깐 정하는 값(그리드 진입 시 자동 접기). 저장하지 않으므로 사용자가 저장한 선택을 바꾸지 않고, 사용자가 직접 접기·펼치기를 하면 사라진다.
let override: SidebarPref = null;
const listeners = new Set<() => void>();

const isPref = (value: unknown): value is "expanded" | "collapsed" => value === "expanded" || value === "collapsed";

/** null이면 저장된 선택이 없다는 뜻이다(화면 폭에 따른 기본값을 쓴다). 화면이 정한 임시 값이 있으면 그것이 먼저다. */
export function readSidebarPref(): SidebarPref {
  if (override) return override;
  try {
    const stored = localStorage.getItem(SIDEBAR_KEY);
    if (isPref(stored)) return stored;
  } catch {
    /* 저장소를 쓸 수 없으면 이 탭의 값만 쓴다 */
  }
  return memory;
}

/** 이 화면에 있는 동안만 사이드바를 접어 둔다(저장하지 않는다). null로 되돌린다. 사용자가 직접 고르면 writeSidebarPref가 이 값을 지운다. */
export function setSidebarOverride(pref: SidebarPref): void {
  if (override === pref) return;
  override = pref;
  for (const listener of listeners) listener();
}

export function writeSidebarPref(pref: SidebarPref): void {
  override = null;
  memory = pref;
  try {
    if (pref === null) localStorage.removeItem(SIDEBAR_KEY);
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
