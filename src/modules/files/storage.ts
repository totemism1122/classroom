import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

// 저장 파일은 FILES_DIR 아래에 서버가 만든 키로만 둔다(ADR 0018 3절). 원본 이름·교사 입력은 경로에 들어가지 못한다.
// 키는 `ab/ab12…`(uuid 앞 두 글자 폴더 + uuid, 확장자 없음)이고 정규식으로 검증한다. `..`·절대경로는 이 검증에서 걸린다.
// 업로드는 같은 볼륨의 .tmp에 받아 검사한 뒤 rename으로 확정한다(같은 파일 시스템이라 원자적).

const UUID_PART = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const STORAGE_KEY = new RegExp(`^[0-9a-f]{2}/${UUID_PART}$`);
// 학생 첨부(ADR 0022 4절)는 같은 볼륨의 `entry/` 아래에 둔다. 교수 자료 정리(worker)는 루트의 2자리 폴더만 훑으므로 서로 건드리지 않는다.
export const ENTRY_DIR = "entry";
const ENTRY_STORAGE_KEY = new RegExp(`^${ENTRY_DIR}/[0-9a-f]{2}/${UUID_PART}$`);
const TMP_DIR = ".tmp";

/** 교수 자료 키(`ab/<uuid>`). 학생 첨부 키는 isEntryStorageKey. */
export const isStorageKey = (value: string) => STORAGE_KEY.test(value);
export const isEntryStorageKey = (value: string) => ENTRY_STORAGE_KEY.test(value);

export function newStorageKey(): string {
  const id = randomUUID();
  return `${id.slice(0, 2)}/${id}`;
}

export function newEntryStorageKey(): string {
  return `${ENTRY_DIR}/${newStorageKey()}`;
}

/** 파일 볼륨 루트. 환경변수가 없으면 설정 오류이므로 조용히 기본값을 쓰지 않는다. */
export function filesRoot(): string {
  const root = process.env.FILES_DIR;
  if (!root) throw new Error("FILES_DIR가 설정되지 않았습니다.");
  return root;
}

/** 저장 키(교수 자료 또는 학생 첨부)의 실제 경로. 키 형식이 아니면 던진다(경로 조작 방어). */
export function pathForKey(key: string): string {
  if (!isStorageKey(key) && !isEntryStorageKey(key)) throw new Error("저장 키 형식이 올바르지 않습니다.");
  return join(filesRoot(), key);
}

/** 업로드를 받을 임시 경로(폴더는 만들어 둔다). */
export async function newTempPath(): Promise<string> {
  const dir = join(filesRoot(), TMP_DIR);
  await mkdir(dir, { recursive: true });
  return join(dir, randomUUID());
}

/** 임시 파일을 키 위치로 옮겨 확정한다. */
export async function commitTemp(tempPath: string, key: string): Promise<void> {
  const target = pathForKey(key);
  await mkdir(dirname(target), { recursive: true });
  await rename(tempPath, target);
}

export async function fileSize(key: string): Promise<number> {
  return (await stat(pathForKey(key))).size;
}

/** 저장 파일을 [start, end](양끝 포함) 범위로 읽는 스트림. 범위를 생략하면 전체. */
export function openStored(key: string, range?: { start: number; end: number }) {
  return createReadStream(pathForKey(key), range);
}

/** 임시·저장 경로의 파일을 지운다. 없어도 오류가 아니다. */
export async function removePath(path: string): Promise<void> {
  await rm(path, { force: true });
}

/**
 * 저장 파일 삭제. DB 행을 지운 트랜잭션이 커밋된 뒤에 부른다(ADR 0018 해제 절차).
 * 실패해도 행이 이미 없어 끊긴 참조는 생기지 않으므로 오류는 기록만 하고 던지지 않는다.
 */
export async function removeStored(keys: (string | null)[]): Promise<void> {
  for (const key of keys) {
    if (!key) continue;
    try {
      await removePath(pathForKey(key));
    } catch (error) {
      console.error("저장 파일 삭제 실패", key, error);
    }
  }
}
