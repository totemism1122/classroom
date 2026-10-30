import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";

const SITE = "https://school.test";

function req(init: { headers?: Record<string, string>; body?: BodyInit | null; json?: boolean } = {}) {
  const headers: Record<string, string> = { origin: SITE, ...init.headers };
  if (init.json !== false && !("content-type" in headers)) headers["content-type"] = "application/json";
  return new Request(`${SITE}/api/auth/x`, { method: "POST", headers, body: init.body ?? "{}", duplex: "half" } as RequestInit);
}

async function failure(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, code: error.code };
    throw error;
  }
  throw new Error("거부되지 않았습니다");
}

describe("readAuthJson", () => {
  it("JSON 객체를 돌려준다 (Content-Type의 파라미터·대소문자·공백은 허용)", async () => {
    expect(await readAuthJson(req({ body: '{"code":"ABCD2345","remember":true}' }))).toEqual({ code: "ABCD2345", remember: true });
    for (const contentType of ["application/json; charset=utf-8", "Application/JSON", " application/json ;charset=UTF-8"]) {
      expect(await readAuthJson(req({ headers: { "content-type": contentType } })), contentType).toEqual({});
    }
  });

  it("출처 검사: Origin이 요청 Host와 다르거나 Sec-Fetch-Site가 cross-site면 403 (same-origin·same-site·none·Origin 없음은 통과)", async () => {
    expect(await failure(readAuthJson(req({ headers: { origin: "https://evil.example" } })))).toMatchObject({ status: 403 });
    expect(await failure(readAuthJson(req({ headers: { "sec-fetch-site": "cross-site" } })))).toMatchObject({ status: 403 });
    for (const site of ["same-origin", "same-site", "none"]) {
      expect(await readAuthJson(req({ headers: { "sec-fetch-site": site } })), site).toEqual({});
    }
    const noOrigin = new Request(`${SITE}/api/auth/x`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await readAuthJson(noOrigin)).toEqual({});
  });

  it("Content-Type이 application/json이 아니면(없음 포함) 415", async () => {
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx"]) {
      expect(await failure(readAuthJson(req({ headers: { "content-type": contentType } }))), contentType).toEqual({
        status: 415,
        code: "unsupported_media_type",
      });
    }
    expect(await failure(readAuthJson(req({ json: false })))).toMatchObject({ status: 415 });
  });

  it("본문이 4KB를 넘으면 413 (선언만 큰 경우는 읽지 않고, chunked는 읽는 도중 끊는다). 4KB 이하는 통과", async () => {
    expect(await failure(readAuthJson(req({ body: JSON.stringify({ pad: "x".repeat(5000) }) })))).toEqual({ status: 413, code: "payload_too_large" });
    expect(await failure(readAuthJson(req({ headers: { "content-length": "999999" } })))).toMatchObject({ status: 413 });

    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 100) return controller.close();
        pulled++;
        controller.enqueue(chunk);
      },
    });
    expect(await failure(readAuthJson(req({ body: stream })))).toMatchObject({ status: 413 });
    expect(pulled).toBeLessThan(20);

    expect(await readAuthJson(req({ body: JSON.stringify({ pad: "z".repeat(3000) }) }))).toEqual({ pad: "z".repeat(3000) });
  });

  it("maxBytes를 주면 그 한도로 읽는다 (4KB를 넘는 본문 허용, 새 한도를 넘으면 413)", async () => {
    const big = JSON.stringify({ text: "가".repeat(3000) }); // 9KB 안팎
    expect(await failure(readAuthJson(req({ body: big })))).toEqual({ status: 413, code: "payload_too_large" });
    expect(await readAuthJson(req({ body: big }), { maxBytes: 16 * 1024 })).toEqual({ text: "가".repeat(3000) });
    expect(await failure(readAuthJson(req({ body: big }), { maxBytes: 1024 }))).toEqual({ status: 413, code: "payload_too_large" });
  });

  it("JSON 객체가 아니면 400 invalid_request (깨진 JSON·null·배열·숫자·문자열·빈 본문)", async () => {
    for (const body of ["not json", "null", "[]", '["ABCD2345"]', "12", '"x"', ""]) {
      expect(await failure(readAuthJson(req({ body }))), JSON.stringify(body)).toEqual({ status: 400, code: "invalid_request" });
    }
  });

  it("allowEmpty: 빈 본문(공백 포함)은 {}로 받고, 그 밖의 검사는 그대로다", async () => {
    expect(await readAuthJson(req({ body: "" }), { allowEmpty: true })).toEqual({});
    expect(await readAuthJson(req({ body: "  \n" }), { allowEmpty: true })).toEqual({});
    expect(await readAuthJson(req({ body: '{"anything":1}' }), { allowEmpty: true })).toEqual({ anything: 1 });
    for (const body of ["not json", "null", "[]", "12"]) {
      expect(await failure(readAuthJson(req({ body }), { allowEmpty: true })), body).toMatchObject({ status: 400 });
    }
    expect(await failure(readAuthJson(req({ body: "", json: false }), { allowEmpty: true }))).toMatchObject({ status: 415 });
  });

  it("검사 순서: 출처(403) → Content-Type(415) → 크기(413) → 형식(400)", async () => {
    const big = "x".repeat(5000);
    const bad = { origin: "https://evil.example", "content-type": "text/plain" };
    expect(await failure(readAuthJson(req({ headers: bad, body: big })))).toMatchObject({ status: 403 });
    expect(await failure(readAuthJson(req({ headers: { "content-type": "text/plain" }, body: big })))).toMatchObject({ status: 415 });
    expect(await failure(readAuthJson(req({ body: big })))).toMatchObject({ status: 413 });
    expect(await failure(readAuthJson(req({ body: "not json" })))).toMatchObject({ status: 400 });
  });
});
