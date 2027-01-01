"use client";

import { Bell } from "lucide-react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { BTN } from "@/components/admin/ui";
import { BAND_BUTTON } from "@/components/shell/band";
import { getJson, postEmpty } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";

// 교사 화면 머리글의 알림 배지와 목록(ADR 0023 3절). 수와 목록은 서버가 범위를 정해 돌려준다.

type Item = { id: string; body: string; createdAt: string; readAt: string | null };
type Page = { items: Item[]; unreadCount: number };

const LIST_LIMIT = 20;
const when = (iso: string) => new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function NotificationBell() {
  const hydrated = useHydrated();
  const [count, setCount] = useState(0);
  const [items, setItems] = useState<Item[] | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const pathname = usePathname();
  const request = useRef(0); // refresh(열기·읽음 처리 뒤)의 번호. 그보다 먼저 보낸 조회의 늦은 응답은 버린다

  const refresh = useCallback(async () => {
    const mine = ++request.current;
    const res = await getJson<Page>(`/api/admin/notifications?limit=${LIST_LIMIT}`);
    if (mine !== request.current) return;
    if (!res.ok) {
      setError("알림을 불러오지 못했습니다.");
      return;
    }
    setError(null);
    setCount(res.data.unreadCount);
    setItems(res.data.items);
  }, []);

  useEffect(() => {
    // 마운트와 화면 이동 때 배지 수를 가져온다(외부 시스템 동기화). 머리글은 레이아웃에 있어 이동해도 다시 마운트되지 않는다.
    // 번호는 올리지 않는다: 진행 중인 목록 조회를 버리면 패널이 '불러오는 중'에 남는다. 앞선 이동의 조회는 alive로 버린다.
    let alive = true;
    const seen = request.current;
    void getJson<Page>("/api/admin/notifications?limit=0").then((res) => {
      if (alive && seen === request.current && res.ok) setCount(res.data.unreadCount);
    });
    return () => {
      alive = false;
    };
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    const onPointer = (event: PointerEvent) => rootRef.current && !rootRef.current.contains(event.target as Node) && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) void refresh();
  };

  const act = async (path: string) => {
    const res = await postEmpty(path);
    if (!res.ok) {
      setError("읽음 처리하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    await refresh();
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        disabled={!hydrated}
        aria-expanded={open}
        aria-controls={open ? "notification-panel" : undefined}
        aria-label={count > 0 ? `알림, 읽지 않은 알림 ${count}건` : "알림"}
        className={`${BAND_BUTTON} relative`}
      >
        <Bell aria-hidden className="size-5" />
        {count > 0 && (
          <span data-testid="notification-badge" className="absolute right-0 top-1 min-w-5 rounded bg-danger px-1 text-center text-head text-white">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>
      {open && (
        <section id="notification-panel" aria-label="알림 목록" className="absolute right-0 top-full z-30 mt-1 w-80 rounded border border-line bg-bg p-3 text-fg shadow-lg max-md:fixed max-md:inset-x-2 max-md:top-12 max-md:w-auto">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">알림</h2>
            <button type="button" onClick={() => void act("/api/admin/notifications/read-all")} disabled={count === 0} className={BTN}>
              모두 읽음
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-2 text-danger">
              {error}
            </p>
          )}
          {items === null ? (
            <p className="mt-2 text-fg-muted">불러오는 중…</p>
          ) : items.length === 0 ? (
            <p className="mt-2 text-fg-muted">알림이 없습니다.</p>
          ) : (
            <ul className="mt-2 flex max-h-96 flex-col gap-2 overflow-y-auto">
              {items.map((item) => (
                <li key={item.id} data-testid="notification-item" data-read={item.readAt !== null} className={`rounded border border-line p-2 ${item.readAt ? "text-fg-muted" : "bg-accent-soft"}`}>
                  <p className="text-cell">{item.body}</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <time dateTime={item.createdAt} className="text-head font-normal text-fg-muted">
                      {when(item.createdAt)}
                    </time>
                    {item.readAt === null && (
                      <button type="button" onClick={() => void act(`/api/admin/notifications/${item.id}/read`)} className={BTN}>
                        읽음
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
