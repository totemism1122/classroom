import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { enqueueConvert } from "./convert-queue";
import { sanitizeFileName } from "./serve";
import { bufferSource, formatForExtension, sniffUpload, type ByteSource, type UploadFormat, type UploadKind } from "./sniff";
import { stripMetadata } from "./strip-metadata";
import { commitTemp, newStorageKey, newTempPath, pathForKey, removePath } from "./storage";

// 교수 자료 업로드(ADR 0018 3절). 본문은 원본 바이트 그대로이고 파일 이름은 쿼리(name)로 받는다.
// 순서: 확장자로 크기 한도를 정한다 → 임시 경로에 받으며 크기·sha256을 센다(넘으면 즉시 끊는다) → 확장자+매직바이트 판정 →
// 서버가 만든 키로 확정(rename)하고 file_blobs 행을 만든다. 어느 단계에서 실패해도 임시 파일·확정 파일은 남기지 않는다.
// 허용 밖 형식·확장자 위장·손상 파일은 415, 빈 파일은 400, 한도 초과는 413이다.

export type UploadedBlob = { id: string; name: string; kind: UploadKind; mime: string; size: number; status: "none" | "queued" };

const tooLarge = () => new HttpError(413, "파일이 너무 큽니다.", "payload_too_large");
const unsupported = (message: string) => new HttpError(415, message, "unsupported_media_type");

/** 받은 바이트를 세며 한도를 넘는 순간 끊는다. */
function meter(maxBytes: number, onChunk?: (chunk: Buffer) => void) {
  let size = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) return callback(tooLarge());
      onChunk?.(chunk);
      callback(null, chunk);
    },
  });
  return { stream, size: () => size };
}

async function withFileSource<T>(path: string, size: number, run: (source: ByteSource) => Promise<T>): Promise<T> {
  const handle = await open(path, "r");
  try {
    return await run({
      size,
      read: async (position, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        return buffer.subarray(0, bytesRead);
      },
    });
  } finally {
    await handle.close();
  }
}

/** 큐 등록을 기다리는 최대 시간. pg-boss 연결이 느려도 업로드 응답이 이만큼 이상 늦지 않게 한다. */
const ENQUEUE_TIMEOUT_MS = 3_000;

/**
 * docx·xlsx는 행이 만들어진 뒤 변환 큐에 넣는다. 큐 등록이 실패하거나 시간(3초)을 넘겨도 업로드는 성공이다: 행이 이미 queued이고
 * worker가 주기마다 queued인데 작업이 없는 blob을 다시 등록한다(worker/src/maintenance.ts).
 */
async function requestConversion(blobId: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const pending = enqueueConvert(blobId);
    pending.catch(() => undefined); // 시간 초과 뒤에 늦게 실패해도 처리되지 않은 거절이 되지 않게 한다
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${ENQUEUE_TIMEOUT_MS}ms 안에 등록하지 못했습니다`)), ENQUEUE_TIMEOUT_MS);
    });
    await Promise.race([pending, timeout]);
  } catch (error) {
    console.error("변환 큐 등록 실패(worker가 다시 등록한다)", blobId, error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 이 업로드 경로가 받는 형식을 좁힌다(예: 문항 그림은 image만). 밖이면 본문을 읽기 전에 415.
 * contentMessage: 확장자는 맞는데 내용이 어긋날 때(위장·손상)의 안내를 경로가 정한다(학생 사진의 HEIC 안내).
 */
export type UploadRestriction = { kinds: readonly UploadKind[]; message: string; contentMessage?: string };

export type ReceivedUpload = { name: string; format: UploadFormat; size: number; sha256: string; tempPath: string };

/** 본문을 읽기 전의 검사: 이름, 형식(경로의 제한 포함), 선언 길이. */
function admitBody(req: Request, rawName: string | null, restriction?: UploadRestriction) {
  if (!rawName || rawName.trim() === "") throw new HttpError(400, "파일 이름(name)이 필요합니다.");
  const name = sanitizeFileName(rawName);
  const format = formatForExtension(name);
  if (!format) throw unsupported(restriction?.message ?? "올릴 수 없는 파일 형식입니다. pdf·docx·xlsx·hwp·hwpx·png·jpg·webp만 받습니다.");
  if (restriction && !restriction.kinds.includes(format.kind)) throw unsupported(restriction.message);
  if (Number(req.headers.get("content-length")) > format.maxBytes) throw tooLarge();
  if (!req.body) throw new HttpError(400, "빈 파일은 올릴 수 없습니다.");
  return { name, format, body: Readable.fromWeb(req.body as never) };
}

/** 확장자+매직바이트 판정. 빈 파일 400, 어긋남 415. */
async function sniffedFormat(name: string, source: ByteSource, restriction?: UploadRestriction): Promise<UploadFormat> {
  const sniffed = await sniffUpload(name, source);
  if (sniffed.ok) return sniffed.format;
  if (sniffed.reason === "empty") throw new HttpError(400, "빈 파일은 올릴 수 없습니다.");
  throw unsupported(restriction?.contentMessage ?? "파일 내용이 확장자와 맞지 않습니다.");
}

/**
 * 요청 본문을 임시 파일로 받아 크기·sha256을 세고 확장자+매직바이트를 판정한다(ADR 0018 3절). 성공하면 임시 파일을 호출자에게 넘기고 호출자가 지운다.
 * 실패하면 임시 파일은 이미 지워져 있다.
 */
export async function receiveUpload(req: Request, rawName: string | null, restriction?: UploadRestriction): Promise<ReceivedUpload> {
  const { name, format, body } = admitBody(req, rawName, restriction);
  const tempPath = await newTempPath();
  try {
    const hash = createHash("sha256");
    const counter = meter(format.maxBytes, (chunk) => hash.update(chunk));
    await pipeline(body, counter.stream, createWriteStream(tempPath));
    const size = counter.size();
    const sha256 = hash.digest("hex");

    const sniffed = await withFileSource(tempPath, size, (source) => sniffedFormat(name, source, restriction));
    return { name, format: sniffed, size, sha256, tempPath };
  } catch (error) {
    await removePath(tempPath);
    throw error;
  }
}

/** 사진 본문을 다 받기까지의 시간(ADR 0031). 멈춘 연결이 동시 수신 자리를 오래 잡지 못하게 한다. */
export const PHOTO_RECEIVE_TIMEOUT_MS = 120_000;

/**
 * 사진 전용(ADR 0031): 본문을 메모리로만 받아 촬영 정보를 지운 결과만 임시 파일에 쓴다. 원본은 디스크에 닿지 않는다.
 * size·sha256은 저장할 결과의 것이다. 지우지 못하면 415.
 */
export async function receivePhoto(req: Request, rawName: string | null, restriction: UploadRestriction): Promise<ReceivedUpload> {
  const { name, format, body } = admitBody(req, rawName, restriction);
  const chunks: Buffer[] = [];
  const collect = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const signal = AbortSignal.timeout(PHOTO_RECEIVE_TIMEOUT_MS);
  try {
    await pipeline(body, meter(format.maxBytes).stream, collect, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new HttpError(408, "사진을 보내는 데 시간이 너무 오래 걸려 멈췄습니다. 인터넷 연결을 확인하고 다시 올려 주세요.", "upload_timeout");
  }
  const original = Buffer.concat(chunks);
  chunks.length = 0;
  await sniffedFormat(name, bufferSource(original), restriction);
  const clean = stripMetadata(format.mime, original);
  if (!clean) throw unsupported("사진 속 촬영 정보를 지울 수 없어 저장하지 않았습니다. 파일이 손상되었을 수 있습니다. 다시 찍거나 다른 사진을 골라 주세요.");

  const tempPath = await newTempPath();
  try {
    await writeFile(tempPath, clean);
  } catch (error) {
    await removePath(tempPath);
    throw error;
  }
  return { name, format, size: clean.length, sha256: createHash("sha256").update(clean).digest("hex"), tempPath };
}

export async function storeUpload(teacherId: string, req: Request, rawName: string | null, restriction?: UploadRestriction): Promise<UploadedBlob> {
  const { name, format, size, sha256, tempPath } = await receiveUpload(req, rawName, restriction);
  try {
    const storageKey = newStorageKey();
    await commitTemp(tempPath, storageKey);
    let blob;
    try {
      blob = await db.fileBlob.create({
        data: { storageKey, originalName: name, mime: format.mime, size, sha256, status: format.status, createdByTeacherId: teacherId },
      });
    } catch (error) {
      await removePath(pathForKey(storageKey));
      throw error;
    }
    if (blob.status === "queued") await requestConversion(blob.id);
    return { id: blob.id, name, kind: format.kind, mime: blob.mime, size, status: format.status };
  } finally {
    await removePath(tempPath); // 확정됐으면 이미 없다
  }
}
