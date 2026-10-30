import { HttpError } from "@/lib/errors";

const tooLarge = () => new HttpError(413, "요청 본문이 너무 큽니다.", "payload_too_large");

/**
 * 요청 본문을 maxBytes까지만 읽어 바이트로 돌려준다. 넘으면 413.
 * Content-Length가 이미 넘으면 읽지 않고, 없거나 거짓인 chunked 전송은 읽는 도중 한도를 넘는 순간 끊는다.
 */
export async function readLimitedBytes(req: Request, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers.get("content-length"));
  if (declared > maxBytes) throw tooLarge();
  if (!req.body) return Buffer.alloc(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** readLimitedBytes의 UTF-8 문자열 판. */
export async function readLimitedText(req: Request, maxBytes: number): Promise<string> {
  return (await readLimitedBytes(req, maxBytes)).toString("utf8");
}
