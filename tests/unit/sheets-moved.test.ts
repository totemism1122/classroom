// 반을 옮긴 학생의 기기에 남은 글(이슈 232).
import { describe, expect, it, vi } from "vitest";
import { MOVED_CLOSE_CONFIRM, movedNotice, movedValues } from "@/components/sheets/moved-values";
import { warningFor } from "@/components/sheets/sync-runner";
import { Autosaver, MESSAGES, type SaveTransport, type SendResult } from "@/modules/sheets/client/autosave";
import { addRow, emptyChanges, setCell } from "@/modules/sheets/client/changes";
import { createMemoryStore, PENDING_TTL_MS, purgeableFrom, type PendingRecord } from "@/modules/sheets/client/offline-store";
import { PendingSync } from "@/modules/sheets/client/sync";
import type { MyEntry } from "@/modules/sheets/entries";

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
    await sync.discard(S, await sync.elsewhere(S, NEW));
    expect(await store.get(S, "t1")).toBeNull();
    expect(await store.get("s2", "t1")).not.toBeNull();
  });

  it("탭마다의 행과 떼어 낸 글 행을 모두 보이고 지우되, 보여 준 뒤에 바뀐 행은 남긴다", async () => {
    const { sync, store } = await setup();
    await store.put({ studentId: S, courseId: OLD, templateId: "t1", writer: "w1", changes: setCell(emptyChanges(), "r1", "memo", "옛 반에서 쓴 글"), about, updatedAt: at });
    await store.put({ studentId: S, courseId: OLD, templateId: "t1", writer: "lost.1", changes: emptyChanges(), about, lost: { rowId: "r0", key: "x", label: "옛 열", text: "빠진 글", reason: "열이 없어졌습니다." }, updatedAt: at });
    const shown = await sync.elsewhere(S, NEW);
    expect(movedValues(shown).map((v) => v.text).sort()).toEqual(["빠진 글", "옛 반에서 쓴 글"]);
    await store.put({ studentId: S, courseId: OLD, templateId: "t1", writer: "w1", changes: setCell(emptyChanges(), "r1", "memo", "더 쓴 글"), about, updatedAt: at + 1 });
    await sync.discard(S, shown);
    expect((await store.listForStudent(S)).map((r) => r.writer)).toEqual(["w1"]);
  });

  it("옛 반의 글도 같은 7일 정리로 지워진다", async () => {
    const { sync, store } = await setup();
    await store.purgeOlderThan(at + 1);
    expect(await sync.elsewhere(S, NEW)).toEqual([]);
  });

  it("글·숫자만 과제·열 이름과 함께 보인다. 사진·문항·체크와 이름 모를 열 키는 내보이지 않는다", () => {
    let changes = addRow(emptyChanges(), "r2");
    for (const [key, value] of [["memo", "글"], ["score", 7], ["done", true], ["photo", ["a"]], ["ref", "0f8fad5b-d9cb-469f-a165-70867728950e"], ["empty", ""], ["cleared", null]] as const) changes = setCell(changes, "r2", key, value);
    const values = movedValues([
      { key: "k", studentId: S, courseId: OLD, templateId: "t1", changes, about, updatedAt: at },
    ]);
    expect(values.map((v) => [v.label, v.text])).toEqual([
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
    // about이 없는 저장기가 이어받아도 이름을 잃지 않는다
    const next = new Autosaver({ studentId: S, courseId: OLD, templateId: "t1", writer: "w2", confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: { createFirst: async () => ({ kind: "offline", message: "끊김" }), patch: async () => ({ kind: "offline", message: "끊김" }) }, store, checkDeadline: async () => ({ kind: "found", entry: { id: "e1", version: 1, status: "draft", rows: [] }, duePassed: false }) });
    await next.flush();
    await next.settled();
    expect((await store.get(S, "t1", "w2"))!.about).toEqual(about);
    next.dispose();
  });
});

describe("로그아웃 경고", () => {
  it("다시 보내는 것은 같은 반일 때뿐이라고 알린다", () => {
    for (const outcome of ["timeout", { remaining: 1, lost: 0, lostUnsaved: false, unstored: false, unknown: false, discarded: 0, sessionChanged: false }] as const) {
      expect(warningFor(outcome)).toContain("같은 반에 다시 로그인하면 다시 보냅니다. 반을 옮기면 보내지 않으니 먼저 복사해 두세요.");
      expect(warningFor(outcome)).not.toContain("같은 번호로");
    }
  });
});

describe("옛 반 글의 안내", () => {
  const record = (over: Partial<PendingRecord> = {}): PendingRecord => ({ key: "k", studentId: S, courseId: OLD, templateId: "t1", changes: setCell(emptyChanges(), "r1", "memo", "글"), about, updatedAt: at, ...over });
  // 2026-12-28T15:30Z에 고친 행은 7일 뒤인 서울 1월 5일 0시 30분부터 지워진다
  const edited = Date.parse("2026-12-28T15:30:00Z");

  it("남은 기간이 아니라 지워질 수 있는 날짜를 가장 이른 행 기준으로 말하고, 저장 여부를 단정하지 않는다", () => {
    const { message } = movedNotice([record({ updatedAt: edited + PENDING_TTL_MS }), record({ updatedAt: edited })]);
    expect(message).toContain("1월 5일부터 지워질 수 있습니다. 지금 복사하세요.");
    expect(message).toContain("저장됐는지 확인하지 못한 글입니다.");
    expect(message).not.toContain("7일");
    expect(movedValues([record()])[0].reason).not.toContain("저장하지 못");
  });

  it("그 날짜는 실제로 지우는 계산과 같다", async () => {
    const { store, sync } = await setup();
    const purged = async (now: number) => {
      await store.put(record({ updatedAt: edited }));
      await new PendingSync({ store, transportFor: () => ({}) as SaveTransport, fetchEntries: async () => ({ kind: "ok", entries: [] }), now: () => now }).purgeExpired();
      return (await sync.elsewhere(S, NEW)).every((r) => r.updatedAt !== edited);
    };
    expect(await purged(purgeableFrom(edited))).toBe(false);
    expect(await purged(purgeableFrom(edited) + 1)).toBe(true);
  });

  it("사진·체크·문항만 남은 행도 상자를 보이고 여기 보이지 않는다고 말한다", () => {
    const only = record({ changes: setCell(emptyChanges(), "r1", "photo", ["a"]) });
    expect(movedNotice([only])).toMatchObject({ values: [], shown: [only], hidden: true });
    expect(movedNotice([record()]).hidden).toBe(false);
    expect(movedNotice([record({ changes: setCell(emptyChanges(), "r1", "memo", null) })]).shown).toEqual([]);
  });

  it("글 없이 사진·체크만 남은 상자는 따로 말하고, 닫기 확인은 보이지 않는 것도 지워진다고 말한다", () => {
    const { message } = movedNotice([record({ changes: setCell(emptyChanges(), "r1", "done", true) })]);
    expect(message).toBe("이전 반에서 넣은 사진, 체크 표시, 고른 문항이 저장됐는지 확인하지 못했습니다. 선생님께 말하세요.");
    expect(MOVED_CLOSE_CONFIRM).toContain("보이지 않는 사진·체크 표시도 함께 지워집니다");
  });

  it("과제 제목에 가운뎃점이 있어도 행 번호는 열 이름 앞에 붙는다", () => {
    const changes = setCell(setCell(emptyChanges(), "a", "memo", "하나"), "b", "memo", "둘");
    const dotted = { ...about, title: "탐구 · 보고서" };
    expect(movedValues([record({ changes, about: dotted, rowNumbers: { a: 1, b: 2 } })]).map((v) => v.label)).toEqual(["탐구 · 보고서 · 1번째 행 소감", "탐구 · 보고서 · 2번째 행 소감"]);
  });

  it("같은 열의 여러 행은 행 번호를 붙인다", () => {
    const changes = setCell(setCell(emptyChanges(), "a", "memo", "하나"), "b", "memo", "둘");
    expect(movedValues([record({ changes, rowNumbers: { a: 2, b: 3 } })]).map((v) => v.label)).toEqual(["탐구 보고서 · 2번째 행 소감", "탐구 보고서 · 3번째 행 소감"]);
    expect(movedValues([record({ rowNumbers: { r1: 1 } })])[0].label).toBe("탐구 보고서 · 소감");
  });

  it("저장기는 행 번호를 함께 둔다(고정 행은 id의 번호, 늘리는 행은 화면 순서)", async () => {
    const store = createMemoryStore();
    const saver = new Autosaver({ studentId: S, courseId: OLD, templateId: "t1", confirmed: { id: "e1", version: 1, status: "draft", rows: [{ id: "u1", cells: {} }] }, transport: {} as SaveTransport, store });
    saver.edit((p) => setCell(setCell(addRow(p, "u2"), "u2", "memo", "글"), "r3", "memo", "글"));
    await saver.settled();
    expect((await store.get(S, "t1"))!.rowNumbers).toEqual({ u2: 2, r3: 3 });
    saver.dispose();
  });

  it("떼어 낸 글의 행에도, 화면 없는 전송이 쓴 행에도 과제·열 이름이 있다", async () => {
    const store = createMemoryStore();
    const offline = async (): Promise<SendResult> => ({ kind: "offline", message: "끊김" });
    const saver = new Autosaver({ studentId: S, courseId: OLD, templateId: "t1", about, confirmed: { id: "e1", version: 1, status: "draft", rows: [] }, transport: {} as SaveTransport, store });
    saver.setAside({ rowId: "r1", key: "x", label: "옛 열", text: "글", reason: "열이 없어졌습니다." });
    await saver.settled();
    expect((await store.listForStudent(S))[0]).toMatchObject({ lost: { text: "글" }, about });
    saver.dispose();

    const headless = createMemoryStore();
    await headless.put({ studentId: S, courseId: OLD, templateId: "t1", changes: setCell(emptyChanges(), "r1", "memo", "글"), updatedAt: at });
    const entry = { template: { id: "t1", title: about.title, columns: [{ key: "memo", label: "소감" }] }, entry: { id: "e1", templateId: "t1", version: 1, status: "draft", data: { rows: [] }, teacher: {}, notes: [] }, duePassed: false } as unknown as MyEntry;
    await new PendingSync({ store: headless, transportFor: () => ({ createFirst: offline, patch: offline }), fetchEntries: async () => ({ kind: "ok", entries: [entry] }), now: () => at }).flushAll(S, OLD);
    expect((await headless.listForStudent(S))[0].about).toEqual(about);
  });

  it("닫기 확인은 원래 반으로 돌아가도 보낼 수 없다고 말하고, 옮겨진 것을 모르는 문구는 양쪽 다 맞다", () => {
    expect(MOVED_CLOSE_CONFIRM).toContain("닫으면 원래 반으로 돌아가도 보낼 수 없습니다");
    for (const message of [MESSAGES.loggedOut, MESSAGES.loggedOutHeld]) expect(message).toContain("같은 반에 다시 로그인하면");
    expect(MESSAGES.loggedOut).toContain("반이 바뀌었으면");
  });
});

