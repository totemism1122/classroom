import { Readable } from "node:stream";
import { HttpError, errorResponse } from "@/lib/errors";
import { parseRange } from "./range";
import { SERVABLE_MIMES } from "./sniff";
import { fileSize, openStored } from "./storage";

// 파일 응답(학생 자료·교사 미리보기·문항 그림 공용). /api/* 응답에는 proxy의 문서 CSP가 붙지 않으므로 보안 헤더는 여기서 정한다(ADR 0019).
//  - Content-Type: 업로드 헤더가 아니라 서버가 판정해 저장한 mime. 허용 형식 표에 없으면 octet-stream(HTML·SVG·JS로는 나가지 않는다).
//  - X-Content-Type-Options: nosniff, Content-Security-Policy: sandbox; default-src 'none': 어떤 경로로 열려도 스크립트·자원을 실행·로드하지 못한다.
//    PDF.js는 fetch로 받으므로 sandbox가 영향을 주지 않는다.
//  - Content-Disposition: inline은 pdf와 png·jpeg·webp뿐이고 나머지는 attachment. 이름은 RFC 5987(filename*) + ASCII 대체 이름.
//  - Cache-Control: private(공유 캐시에 남기지 않는다).

export const FILE_CSP = "sandbox; default-src 'none'";
const INLINE_MIMES = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp"]);
const MAX_NAME_LENGTH = 200;

/** 이름이 200자(코드 포인트)를 넘으면 뒤의 확장자(.pdf 등)를 남기고 앞을 자른다. 서로게이트 쌍을 가르지 않는다(가르면 인코딩이 URIError). */
function truncateName(name: string): string {
  if (Array.from(name).length <= MAX_NAME_LENGTH) return name;
  const extension = /\.[^.\s]{1,16}$/.exec(name)?.[0] ?? "";
  const stem = Array.from(name.slice(0, name.length - extension.length));
  return stem.slice(0, MAX_NAME_LENGTH - Array.from(extension).length).join("").trim() + extension;
}

/** 표시용 파일 이름 정리: 제어 문자·경로 구분자·글자 방향 조작 문자를 지운다. 경로·헤더에는 이 값도 그대로 쓰지 않고 아래에서 인코딩한다. */
export function sanitizeFileName(name: string): string {
  const cleaned = truncateName(
    name.replace(/[\u0000-\u001f\u007f-\u009f/\\\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim(),
  ).trim();
  return cleaned === "" || /^\.+$/.test(cleaned) ? "file" : cleaned;
}

// RFC 5987 attr-char 밖은 퍼센트 인코딩한다. encodeURIComponent가 남기는 ! ' ( ) *도 인코딩한다.
const encodeRfc5987 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function contentDisposition(inline: boolean, name: string): string {
  const safe = sanitizeFileName(name);
  const ascii = safe.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/** cacheControl: 기본은 private. 공용 기기에 남기지 않을 학생 사진은 경로가 no-store를 준다. */
export type ServedFile = { storageKey: string; mime: string; name: string; cacheControl?: string };

function baseHeaders(file: ServedFile): Headers {
  const mime = SERVABLE_MIMES.has(file.mime) ? file.mime : "application/octet-stream";
  const inline = INLINE_MIMES.has(mime);
  return new Headers({
    "Content-Type": mime,
    "Content-Disposition": contentDisposition(inline, file.name),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": FILE_CSP,
    "Cache-Control": file.cacheControl ?? "private",
    "Accept-Ranges": "bytes",
  });
}

/** 저장 파일을 Range를 존중해 스트리밍한다. 파일이 디스크에 없으면 404. */
export async function fileResponse(req: Request, file: ServedFile): Promise<Response> {
  let size: number;
  try {
    size = await fileSize(file.storageKey);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.error("DB에는 있으나 디스크에 없는 저장 파일", file.storageKey);
      throw new HttpError(404, "파일을 찾을 수 없습니다.");
    }
    throw error;
  }

  const headers = baseHeaders(file);
  const range = parseRange(req.headers.get("range"), size);
  if (range.kind === "unsatisfiable") {
    return errorResponse(416, "range_not_satisfiable", "요청한 범위를 줄 수 없습니다.", {
      "Content-Range": `bytes */${size}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": FILE_CSP,
    });
  }

  const span = range.kind === "partial" ? { start: range.start, end: range.end } : undefined;
  const length = span ? span.end - span.start + 1 : size;
  headers.set("Content-Length", String(length));
  if (span) headers.set("Content-Range", `bytes ${span.start}-${span.end}/${size}`);
  const body = Readable.toWeb(openStored(file.storageKey, span)) as ReadableStream<Uint8Array>;
  return new Response(body, { status: span ? 206 : 200, headers });
}
