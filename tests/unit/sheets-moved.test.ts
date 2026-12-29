// 반을 옮긴 학생의 기기에 남은 글(이슈 232).
import { describe, expect, it, vi } from "vitest";
import { movedValues } from "@/components/sheets/moved-values";
import { warningFor } from "@/components/sheets/sync-runner";
import { Autosaver, type SaveTransport } from "@/modules/sheets/client/autosave";
import { addRow, emptyChanges, setCell } from "@/modules/sheets/client/changes";
import { createMemoryStore, PENDING_TTL_MS } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";

const S = "s1";
const OLD = "old-course";
const NEW = "new-course";
const at = 10 * PENDING_TTL_MS;
const about = { title: "탐구 보고서", labels: { memo: "소감" } };

async function setup() {
  const store = createMemoryStore();
  await store.put({ studentId: S, courseId: OLD, templateId: "t1", changes: setCell(emptyChanges(), "r1", "memo", "옛 반에서 쓴 글"), about, updatedAt: at });
  await store.put({ studentId: "s2", courseId: OLD, templateId: "t1", changes: setCell(emptyChanges(), "r1", "memo", "남의 글"), updatedAt: at });
  const fetchEntries = vi.fn(async () => ({ kind: "ok" as const, entries: [] }));
  const sync = new PendingSync({ store, transportFor: () => ({}) as SaveTransport, fetchEntries, now: () => at });
  return { store, sync, fetchEntries };
}

describe("옛 강좌의 보관분", () => {
  it("이 학생의 것만 찾고, 서버에 묻거나 보내지 않으며, 못 보낸 것으로 세지 않는다", async () => {
    const { sync, fetchEntries } = await setup();
    expect(await sync.flushAll(S, NEW)).toMatchObject({ remaining: 0, unknown: false });
    expect(fetchEntries).not.toHaveBeenCalled();
    expect((await sync.elsewhere(S, NEW)).map((r) => r.templateId)).toEqual(["t1"]);
    expect(await sync.elsewhere(S, OLD)).toEqual([]);
    expect(await sync.elsewhere("s3", NEW)).toEqual([]);
  });

  it("닫으면 그 학생의 그 보관분만 지운다", async () => {
    const { sync, store } = await setup();
    await sync.discard(S, ["t1"]);
    expect(await store.get(S, "t1")).toBeNull();
    expect(await store.get("s2", "t1")).not.toBeNull();
  });

  it("글·숫자와 이미 떼어 낸 값만 과제·열 이름과 함께 보인다. 사진·문항·체크와 이름 모를 열 키는 내보이지 않는다", () => {
    let changes = addRow(emptyChanges(), "r2");
    for (const [key, value] of [["memo", "글"], ["score", 7], ["done", true], ["photo", ["a"]], ["ref", "0f8fad5b-d9cb-469f-a165-70867728950e"], ["empty", ""], ["cleared", null]] as const) changes = setCell(changes, "r2", key, value);
    const values = movedValues([
      { key: "k", studentId: S, courseId: OLD, templateId: "t1", changes, about, dropped: [{ rowId: "r0", key: "x", label: "옛 열", text: "먼저 빠진 글", reason: "열이 없어졌습니다." }], updatedAt: at },
    ]);
    expect(values.map((v) => [v.label, v.text])).toEqual([
      ["탐구 보고서 · 옛 열", "먼저 빠진 글"],
      ["탐구 보고서 · 소감", "글"],
      ["탐구 보고서 · 적은 값", "7"],
    ]);
  });

  it("저장기는 과제·열 이름을 보관분에 함께 둔다", async () => {
    const store = createMemoryStore();
    const saver = new Autosaver({ studentId: S, courseId: OLD, templateId: "t1", about, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: {} as SaveTransport, store });
    saver.edit((p) => setCell(p, "r1", "memo", "글"));
    await saver.settled();
    expect((await store.get(S, "t1"))!.about).toEqual(about);
    saver.dispose();
  });
});

describe("로그아웃 경고", () => {
  it("다시 보내는 것은 같은 반일 때뿐이라고 알린다", () => {
    for (const outcome of ["timeout", { remaining: 1, unknown: false, discarded: 0, sessionChanged: false }] as const) {
      expect(warningFor(outcome)).toContain("반을 옮기면");
      expect(warningFor(outcome)).not.toContain("같은 번호로");
    }
  });
});
