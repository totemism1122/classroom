// 양식이 바뀌어 떼어 낸 글 되찾기(이슈 207, ADR 0022 결정 P의 구체화).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DroppedValues } from "@/components/sheets/dropped-values";
import type { MyEntry } from "@/modules/sheets/entries";
import { Autosaver, type Confirmed, type DroppedValue, type Revalidated, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { emptyChanges, setCell, type PendingChanges } from "@/modules/sheets/client/changes";
import { createMemoryStore, PENDING_TTL_MS, type PendingRecord } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";

const S = "s1";
const C = "c1";
const T = "t1";
const LONG = "긴 글 ".repeat(200);
const entry = (over: Partial<Confirmed> = {}): Confirmed => ({ id: "e1", version: 1, status: "draft", rows: [], ...over });
const invalid: SendResult = { kind: "invalid_cells", message: "x" };
const ok: SendResult = { kind: "ok", entry: entry({ version: 2 }) };

/** "gone"으로 시작하는 열을 떼어 내는 재검사 */
const revalidate = async (changes: PendingChanges): Promise<Revalidated> => {
  const kept = emptyChanges();
  const dropped: DroppedValue[] = [];
  for (const [rowId, row] of Object.entries(changes.cells))
    for (const [key, value] of Object.entries(row)) {
      if (key.startsWith("gone")) dropped.push({ rowId, key, label: key, text: String(value), reason: "열이 없어졌습니다." });
      else kept.cells[rowId] = { ...kept.cells[rowId], [key]: value };
    }
  return { changes: kept, dropped };
};

function make(results: SendResult[], options: { store?: ReturnType<typeof createMemoryStore>; revalidate?: typeof revalidate | null; stored?: PendingRecord | null } = {}) {
  const store = options.store ?? createMemoryStore();
  const calls: unknown[] = [];
  const send = async (body: unknown) => {
    calls.push(body);
    return results.shift() ?? ok;
  };
  const transport: SaveTransport = { createFirst: (_t, body) => send(body), patch: (_id, _v, body) => send(body) };
  const saver = new Autosaver({
    studentId: S,
    courseId: C,
    templateId: T,
    confirmed: entry(),
    pending: options.stored?.changes,
    stored: options.stored ?? undefined,
    transport,
    store,
    revalidate: options.revalidate === null ? undefined : (options.revalidate ?? revalidate),
  });
  return { saver, store, calls };
}

async function write(saver: Autosaver, key: string, value: string) {
  saver.edit((p) => setCell(p, "r1", key, value));
  await saver.flush();
  await saver.settled();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("떼어 낸 값", () => {
  it("닫을 때까지 전문이 남고, 새 저장기(새로 고침)에도 보이며, 닫으면 기기에서도 지운다", async () => {
    const first = make([invalid]);
    await write(first.saver, "gone", LONG);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.saver.getSnapshot().dropped).toMatchObject([{ key: "gone", text: LONG }]);

    const record = await first.store.get(S, T);
    expect(record).toMatchObject({ changes: emptyChanges(), dropped: [{ text: LONG }] });
    const again = make([], { store: first.store, stored: record });
    expect(again.saver.getSnapshot()).toMatchObject({ unsaved: false, dropped: [{ text: LONG }] });
    await write(again.saver, "a", "다음 글");
    expect(again.saver.getSnapshot().dropped).toHaveLength(1);

    again.saver.closeDropped();
    await again.saver.settled();
    expect(again.saver.getSnapshot().dropped).toEqual([]);
    expect(await first.store.get(S, T)).toBeNull();
  });

  it("여러 번 떼어 낸 값은 모두 남고, 같은 칸을 이어 쓴 것은 긴 것 하나로 둔다", async () => {
    const { saver } = make([invalid, invalid, invalid]);
    await write(saver, "gone1", "하나");
    await write(saver, "gone2", "둘");
    await write(saver, "gone1", "하나 더");
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["둘", "하나 더"]);
    saver.setAside({ rowId: "r1", key: "gone1", label: "소감", text: "전혀 다른 글", reason: "열이 없어졌습니다." });
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["둘", "하나 더", "전혀 다른 글"]);
  });

  it("없어진 열은 키만 남아도 먼저 알던 이름을 잇는다", () => {
    const { saver } = make([]);
    saver.setAside({ rowId: "r1", key: "gone", label: "소감", text: "글", reason: "열이 없어졌습니다." });
    saver.setAside({ rowId: "r1", key: "gone", label: "gone", text: "글 더", reason: "열이 없어졌습니다." });
    expect(saver.getSnapshot().dropped).toMatchObject([{ label: "소감", text: "글 더" }]);
  });

  it("다시 읽는 동안 없어진 열에 더 써도 멈추지 않고 떼어 낸 뒤 나머지를 보낸다", async () => {
    let release = () => {};
    let held = false;
    const slow = async (changes: PendingChanges) => {
      if (!held) {
        held = true;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return revalidate(changes);
    };
    const { saver, calls } = make([invalid, invalid], { revalidate: slow });
    saver.edit((p) => setCell(setCell(p, "r1", "a", "남는 글"), "r1", "gone1", "하나"));
    const done = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    saver.edit((p) => setCell(p, "r1", "gone2", "둘"));
    release();
    await done;
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", unsaved: false });
    expect(saver.getSnapshot().dropped.map((d) => d.text)).toEqual(["하나", "둘"]);
    expect(calls).toHaveLength(3);
  });

  it("제출된 것을 알아도 떼어 낸 값은 남는다", async () => {
    const { saver } = make([invalid]);
    await write(saver, "gone", "글");
    saver.setConfirmed(entry({ version: 3, status: "submitted" }));
    await saver.settled();
    expect(saver.getSnapshot()).toMatchObject({ state: "locked", dropped: [{ text: "글" }] });
  });

  it("화면 없는 전송이 만든 저장기도 화면이 재검사를 붙이면 풀린다", async () => {
    const { saver } = make([invalid, invalid], { revalidate: null });
    await write(saver, "gone", "글");
    expect(saver.getSnapshot().state).toBe("rejected");
    saver.attach({ revalidate });
    await saver.flush();
    expect(saver.getSnapshot()).toMatchObject({ state: "saved", dropped: [{ text: "글" }] });
  });
});

describe("화면 없는 전송과 떼어 낸 값이 있는 보관분", () => {
  const dropped: DroppedValue[] = [{ rowId: "r1", key: "gone", label: "gone", text: "글", reason: "열이 없어졌습니다." }];
  const found = (status: "draft" | "submitted") => ({ template: { id: T }, duePassed: false, entry: { id: "e1", templateId: T, version: 2, status, data: { rows: [] }, teacher: {}, notes: [] } }) as unknown as MyEntry;

  async function run(changes: PendingChanges, status: "draft" | "submitted") {
    const store = createMemoryStore();
    await store.put({ studentId: S, courseId: C, templateId: T, changes, dropped, updatedAt: 10 * PENDING_TTL_MS });
    const fetchEntries = vi.fn(async () => ({ kind: "ok" as const, entries: [found(status)] }));
    const sync = new PendingSync({ store, transportFor: () => ({ createFirst: vi.fn(), patch: vi.fn(async () => ok) }) as unknown as SaveTransport, fetchEntries, now: () => 10 * PENDING_TTL_MS });
    return { out: await sync.flushAll(S, C), store, fetchEntries };
  }

  it("못 보낸 것으로 세지 않고 서버에 묻지 않는다", async () => {
    const { out, store, fetchEntries } = await run(emptyChanges(), "draft");
    expect(out.remaining).toBe(0);
    expect(fetchEntries).not.toHaveBeenCalled();
    expect((await store.get(S, T))!.dropped).toHaveLength(1);
  });

  it("제출된 엔트리의 보낼 변경은 버려도 떼어 낸 값은 남긴다", async () => {
    const { out, store } = await run(setCell(emptyChanges(), "r1", "a", "A"), "submitted");
    expect(out).toMatchObject({ discarded: 1, remaining: 0 });
    expect(await store.get(S, T)).toMatchObject({ changes: emptyChanges(), dropped });
  });
});

describe("떼어 낸 값 안내", () => {
  it("전문을 읽기 전용 상자에 보이고 복사·닫기가 있다", () => {
    const html = renderToStaticMarkup(createElement(DroppedValues, { values: [{ rowId: "r1", key: "memo", label: "소감", text: LONG, reason: "열이 없어졌습니다." }], onClose: () => {} }));
    expect(html).toContain("템플릿이 바뀌어 표에서 빠진 값");
    expect(html).toContain(`${LONG}</textarea>`);
    expect(html).toContain("readOnly");
    expect(html).toContain("복사");
    expect(html).toContain("닫기");
  });
});
