// 학생의 표 쓰기(저장·제출·되돌리기·담기)를 탭 안(모듈 수준)에 센다. 뒤로 가기로 되살린 목록 화면(Next의 화면 캐시)이 보고 한 번 다시 읽는다(ADR 0040 5절).
// 학생·강좌마다 세어 남의 것·다른 과목의 것으로는 읽지 않는다. 문서를 새로 읽으면 사라진다(그때는 화면도 새 것이다).
// 교사 채점 화면(이슈 341)도 학생 id 자리에 TEACHER_WRITES를 넣어 함께 센다.

import { leaveCount } from "./leave-guard";

export const TEACHER_WRITES = "teacher";

/** overtaken: 떠나기로 한 뒤에 끝난 쓰기가 있다(다음에 처음 보는 읽기는 그 전에 읽혔을 수 있다) */
type Writes = { running: number; done: number; overtaken?: boolean };

const writes = new Map<string, Writes>();
/** 화면마다 마지막으로 반영한 done */
const seen = new Map<string, number>();
const listeners = new Set<() => void>();
/** 읽기(서버 렌더)마다 처음 보았을 때의 done */
const reads = new Map<string, number>();

function writesOf(studentId: string, courseId: string): Writes {
  const key = `${studentId}/${courseId}`;
  let found = writes.get(key);
  if (!found) writes.set(key, (found = { running: 0, done: 0 }));
  return found;
}

const notify = () => listeners.forEach((listener) => listener());

export function subscribeWrites(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** 바뀌면 다시 확인해야 하는 값 */
export function writeState(studentId: string, courseId: string): string {
  const { running, done } = writesOf(studentId, courseId);
  return `${running}:${done}`;
}

/** 서버 내용이 바뀌었다고 적는다. */
export function recordWrite(studentId: string, courseId: string): void {
  writesOf(studentId, courseId).done += 1;
  notify();
}

/**
 * 쓰기 요청 하나를 센다. 성공했거나 서버 내용이 이미 달라졌다는 답(제출됨·버전 충돌)이면 바뀐 것이다.
 * 답을 받지 못한 요청은 세지 않는다: 인터넷이 끊긴 채 다시 읽으면 화면을 잃는다.
 */
export async function trackWrite<T extends { ok: boolean; code?: string | null }>(studentId: string, courseId: string, request: Promise<T>): Promise<T> {
  const state = writesOf(studentId, courseId);
  const left = leaveCount();
  state.running += 1;
  notify();
  try {
    const result = await request;
    if (result.ok || result.code === "entry_locked" || result.code === "version_conflict") state.done += 1;
    return result;
  } finally {
    state.running -= 1;
    if (leaveCount() !== left) state.overtaken = true;
    notify();
  }
}

/** 이 화면이 아직 반영하지 않은 쓰기가 있고 가는 중인 것이 없으면 true(한 번만). */
export function takeUnseenWrites(studentId: string, courseId: string, screen: string): boolean {
  const { running, done } = writesOf(studentId, courseId);
  const key = `${studentId}/${courseId}/${screen}`;
  if (running > 0 || done === (seen.get(key) ?? 0)) return false;
  seen.set(key, done);
  return true;
}

/**
 * 이 읽기(readId)의 내용이 그 뒤의 쓰기를 담지 못했는가. 처음 보는 읽기는 지금까지의 쓰기를 담은 것으로 적는다.
 * null은 가는 중인 쓰기가 있어 끝난 뒤에 다시 물어야 한다는 뜻이다. 화면이 떠 있는 동안 자기가 한 쓰기는 묻지 않는다.
 */
export function staleRead(who: string, courseId: string, readId: string): boolean | null {
  const state = writesOf(who, courseId);
  const { running, done } = state;
  if (!reads.has(readId)) {
    reads.set(readId, running > 0 || state.overtaken ? done - 1 : done);
    state.overtaken = false;
  }
  return running > 0 ? null : done > reads.get(readId)!;
}
