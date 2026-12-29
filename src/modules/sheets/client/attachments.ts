// 학생 사진 첨부의 클라이언트 쪽 도우미(ADR 0022 2절 이슈 109). UI와 분리해 시험한다: 고르기 전 검사, 이름 정리, 업로드(XHR: 진행률), 삭제.
// 사진 바이트는 기기에 보관하지 않는다(오프라인이면 올리지 않고 안내). 판정은 서버이고 여기 검사는 헛된 업로드를 줄이려는 것이다.
import type { AttachmentView } from "../attachments";
import type { EntryView } from "../entries";
import { deleteRequest } from "@/lib/api-client";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const OFFLINE_MESSAGE = "인터넷 연결 후 올릴 수 있습니다.";

const EXTENSION_OF_TYPE: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const HEIC_HINT = "HEIC 사진은 올릴 수 없습니다. JPEG로 바꿔 올려 주세요.";

export const attachmentUrl = (courseId: string, entryId: string, attachmentId: string) => `/api/courses/${courseId}/entries/${entryId}/attachments/${attachmentId}`;
/** 업로드 경로: 엔트리가 있으면 엔트리 아래, 아직 없으면 템플릿 아래(서버가 형식 검사 뒤에 엔트리를 만든다). */
export const uploadPath = (courseId: string, target: { entryId: string } | { templateId: string }) =>
  "entryId" in target ? `/api/courses/${courseId}/entries/${target.entryId}/attachments` : `/api/courses/${courseId}/templates/${target.templateId}/entry/attachments`;

export type PreparedPhoto = { ok: true; name: string } | { ok: false; message: string };

/**
 * 고른 파일을 올리기 전에 본다: HEIC·큰 파일·사진이 아닌 파일은 올리지 않고 이유를 알린다.
 * `File.type`이 알려진 사진 형식(png·jpeg·webp)이면 이름의 확장자를 그 형식에 맞춘다(Safari가 JPEG로 바꿔 준 파일의 이름이 .heic로 남는 경우가 있다).
 */
export function preparePhoto(file: { name: string; type: string; size: number }): PreparedPhoto {
  const type = file.type.toLowerCase();
  if (/heic|heif/.test(type) || (/\.(heic|heif)$/i.test(file.name) && !EXTENSION_OF_TYPE[type])) return { ok: false, message: HEIC_HINT };
  if (file.size === 0) return { ok: false, message: "빈 파일입니다. 다른 사진을 골라 주세요." };
  if (file.size > MAX_PHOTO_BYTES) return { ok: false, message: "사진이 5MB보다 큽니다. 더 작은 사진을 골라 주세요." };
  const extension = EXTENSION_OF_TYPE[type];
  if (!extension && type !== "") return { ok: false, message: "JPEG·PNG·WebP 사진만 올릴 수 있습니다." };
  const base = file.name.replace(/\.[^./\\]*$/, "") || "photo";
  return { ok: true, name: extension ? `${base}.${extension}` : file.name };
}

export type UploadResult = { kind: "ok"; attachment: AttachmentView; /** 엔트리를 새로 만든 업로드(템플릿 경로)에만 */ entry?: EntryView } | { kind: "error"; message: string; code: string | null; status: number };

type UploadInput = {
  /** uploadPath의 결과 */
  path: string;
  studentId: string;
  column: string;
  row: string;
  name: string;
  file: Blob;
  onProgress?: (fraction: number) => void;
  /** 서버가 바빠 다시 보내기를 기다리기 시작하고(true) 끝낼 때(false) */
  onWaiting?: (waiting: boolean) => void;
  signal?: AbortSignal;
};

/** 서버 오류를 학생에게 보일 문장으로. 서버 메시지가 이미 안내문이면 그대로 쓴다. */
function failure(status: number, code: string | null, message: string | null): Extract<UploadResult, { kind: "error" }> {
  const text = (() => {
    if (code === "timeout") return "사진을 보내는 데 시간이 너무 오래 걸려 멈췄습니다. 인터넷 연결을 확인하고 다시 올려 주세요.";
    if (status === 0) return "인터넷 연결이 끊겨 올리지 못했습니다. 연결 후 다시 올려 주세요.";
    if (status === 401) return "로그인이 끝났습니다. 다시 로그인한 뒤 올려 주세요.";
    if (status === 429) return message ?? "잠시 뒤에 다시 올려 주세요.";
    if (status === 413) return "사진이 5MB보다 큽니다. 더 작은 사진을 골라 주세요.";
    if (code === "deadline_passed") return "과제 마감이 지났습니다.";
    if (status === 423) return "지금은 작성할 수 있는 시간이 아닙니다.";
    if (status >= 500) return "서버에 문제가 있어 올리지 못했습니다. 잠시 뒤 다시 올려 주세요.";
    return message ?? "사진을 올리지 못했습니다.";
  })();
  return { kind: "error", message: text, code, status };
}

type UploadBody = { attachment?: AttachmentView; entry?: EntryView; error?: { code?: string; message?: string } };
function parseBody(text: string): UploadBody | null {
  try {
    return JSON.parse(text) as UploadBody;
  } catch {
    return null;
  }
}

/** 서버가 전체 상한으로 바쁠 때(429 `upload_busy`) 스스로 다시 보내기 전에 기다리는 시간. 다른 429는 다시 보내지 않는다. */
const BUSY_RETRY_MS = [3_000, 6_000];
/** 응답이 이만큼 없으면 끝낸다. 서버의 받는 시간 제한(120초)보다 길게 둔다. */
const UPLOAD_TIMEOUT_MS = 150_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 사진 한 장 올리기. 서버가 바쁘면 두 번까지 다시 보낸다(ADR 0031). */
export async function uploadAttachment(input: UploadInput, wait: (ms: number) => Promise<void> = sleep): Promise<UploadResult> {
  for (const delay of BUSY_RETRY_MS) {
    const result = await sendAttachment(input);
    if (result.kind === "ok" || result.code !== "upload_busy" || input.signal?.aborted) return result;
    input.onWaiting?.(true);
    await wait(delay);
    input.onWaiting?.(false);
  }
  return sendAttachment(input);
}

/** 한 번 보내기. fetch는 업로드 진행률을 주지 못해 XMLHttpRequest를 쓴다. */
function sendAttachment({ path, studentId, column, row, name, file, onProgress, signal }: UploadInput): Promise<UploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const query = new URLSearchParams({ column, row, name });
    xhr.open("POST", `${path}?${query.toString()}`);
    xhr.setRequestHeader("X-Student-Id", studentId);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    xhr.onerror = () => resolve(failure(0, "network", null));
    xhr.onabort = () => resolve(failure(0, "aborted", null));
    xhr.ontimeout = () => resolve(failure(0, "timeout", null));
    xhr.onload = () => {
      const body = parseBody(xhr.responseText);
      if (xhr.status === 201 && body?.attachment) return resolve({ kind: "ok", attachment: body.attachment, entry: body.entry });
      resolve(failure(xhr.status, body?.error?.code ?? null, body?.error?.message ?? null));
    };
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/** 셀에 붙이지 못한 업로드를 취소한다(서버가 셀에서도 빼고 현재 엔트리를 돌려준다). 실패는 호출자가 무시해도 된다(worker가 24시간 뒤 정리). */
export async function deleteAttachment(courseId: string, studentId: string, entryId: string, attachmentId: string): Promise<EntryView | null> {
  const result = await deleteRequest<{ entry: EntryView }>(`/api/courses/${courseId}/entries/${entryId}/attachments/${attachmentId}`, { headers: { "X-Student-Id": studentId } });
  return result.ok ? result.data.entry : null;
}
