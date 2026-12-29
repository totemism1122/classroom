import { STORE_TIMEOUT_MS, within } from "./offline-store";

// 저장기가 살아 있는지를 Web Locks로 안다(ADR 0022, 이슈 237). 탭이 닫히거나 새로 고쳐지면 브라우저가 잠금을 푼다.

const PREFIX = "sheet-draft:";

export type WriterLocks = {
  /** 저장기의 잠금을 잡는다. held는 잡은 뒤 이행한다(그 전에는 행을 쓰지 않는다: 쓴 행을 주인이 끝난 것으로 보지 않게). */
  hold(writer: string): { held: Promise<void>; release: () => void };
  /** 살아 있는 저장기들. 시간 안에 알 수 없으면 거부한다. */
  alive(): Promise<Set<string>>;
};

/** Web Locks가 없으면 null: 남의 행은 모두 주인이 끝난 것으로 본다. */
export function browserWriterLocks(manager: LockManager | null | undefined = globalThis.navigator?.locks, ms = STORE_TIMEOUT_MS): WriterLocks | null {
  if (!manager) return null;
  return {
    hold(writer) {
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      const held = new Promise<void>((granted) => {
        void manager
          .request(PREFIX + writer, () => {
            granted();
            return released;
          })
          .catch(() => granted()); // 잠금을 못 써도 보관은 한다
      });
      return { held: within(held, ms).catch(() => {}), release }; // 잠금이 늦어도 저장은 한다
    },
    async alive() {
      const locks = (await within(manager.query(), ms)).held ?? [];
      return new Set(locks.flatMap((lock) => (lock.name?.startsWith(PREFIX) ? [lock.name.slice(PREFIX.length)] : [])));
    },
  };
}
