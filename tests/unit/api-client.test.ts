import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteRequest, getJson, patchJson, postBytes, postEmpty, postJson, postJsonKeepalive, putJson } from "@/lib/api-client";

afterEach(() => vi.unstubAllGlobals());

const stubFetch = (res: Response | Error) => {
  const fetchMock = vi.fn(async () => {
    if (res instanceof Error) throw res;
    return res;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

describe("postJson", () => {
  it("JSON으로 보내고 성공 본문을 돌려준다", async () => {
    const fetchMock = stubFetch(Response.json({ courseId: "c1", remember: true }));
    const result = await postJson("/api/auth/student", { code: "ABCD2345" });
    expect(result).toEqual({ ok: true, status: 200, data: { courseId: "c1", remember: true } });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/student",
      expect.objectContaining({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "ABCD2345" }) }),
    );
  });

  it("signal을 fetch에 넘기고, 끊긴 요청은 network 실패로 돌아온다", async () => {
    const controller = new AbortController();
    const fetchMock = stubFetch(new DOMException("aborted", "AbortError"));
    expect(await postJson("/x", {}, controller.signal)).toEqual({ ok: false, status: 0, code: "network", message: null, retryAfter: null });
    expect(fetchMock).toHaveBeenCalledWith("/x", expect.objectContaining({ signal: controller.signal }));
  });

  it("204는 본문 없이 성공", async () => {
    stubFetch(new Response(null, { status: 204 }));
    expect(await postJson("/api/auth/logout")).toEqual({ ok: true, status: 204, data: null });
  });

  it("오류 본문의 code·message와 Retry-After를 꺼낸다", async () => {
    stubFetch(Response.json({ error: { code: "too_many_attempts", message: "많음" } }, { status: 429, headers: { "Retry-After": "900" } }));
    expect(await postJson("/x")).toEqual({ ok: false, status: 429, code: "too_many_attempts", message: "많음", retryAfter: 900 });
  });

  it("JSON이 아닌 오류 응답(프록시 502 등)도 던지지 않는다", async () => {
    stubFetch(new Response("bad gateway", { status: 502 }));
    expect(await postJson("/x")).toEqual({ ok: false, status: 502, code: null, message: null, retryAfter: null });
  });

  it("네트워크 오류는 status 0", async () => {
    stubFetch(new TypeError("Failed to fetch"));
    expect(await postJson("/x")).toEqual({ ok: false, status: 0, code: "network", message: null, retryAfter: null });
  });
});

describe("getJson·patchJson·postEmpty·postBytes", () => {
  it("GET은 본문·Content-Type 없이 보내고 같은 결과 모양을 돌려준다", async () => {
    const fetchMock = stubFetch(Response.json({ students: [] }));
    expect(await getJson("/api/admin/courses/c1/students")).toEqual({ ok: true, status: 200, data: { students: [] } });
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/courses/c1/students", expect.objectContaining({ method: "GET", headers: undefined, body: undefined }));
  });

  it("PATCH는 JSON으로 보낸다", async () => {
    const fetchMock = stubFetch(Response.json({ student: {} }));
    await patchJson("/x", { status: "inactive" });
    expect(fetchMock).toHaveBeenCalledWith("/x", expect.objectContaining({ method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "inactive" }) }));
  });

  it("PUT은 JSON으로 보내고, DELETE는 본문·Content-Type 없이 보내 204를 성공으로 본다", async () => {
    const put = stubFetch(Response.json({ ok: true }));
    expect(await putJson("/x/order", { ids: ["a"] })).toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(put).toHaveBeenCalledWith("/x/order", expect.objectContaining({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: ["a"] }) }));
    const del = stubFetch(new Response(null, { status: 204 }));
    expect(await deleteRequest("/x/1")).toEqual({ ok: true, status: 204, data: null });
    expect(del).toHaveBeenCalledWith("/x/1", expect.objectContaining({ method: "DELETE", headers: undefined, body: undefined }));
  });

  it("본문 없는 POST는 Content-Type도 보내지 않는다", async () => {
    const fetchMock = stubFetch(Response.json({ released: true }));
    expect(await postEmpty("/x/release")).toEqual({ ok: true, status: 200, data: { released: true } });
    expect(fetchMock).toHaveBeenCalledWith("/x/release", expect.objectContaining({ method: "POST", headers: undefined, body: undefined }));
  });

  it("바이트 POST는 주어진 Content-Type으로 그대로 보낸다", async () => {
    const fetchMock = stubFetch(Response.json({ mode: "preview" }));
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    await postBytes("/x?mode=preview", bytes, "application/octet-stream");
    expect(fetchMock).toHaveBeenCalledWith("/x?mode=preview", expect.objectContaining({ method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes }));
  });

  it("postBytes는 고른 파일(Blob)도 복사 없이 그대로 보낸다", async () => {
    const fetchMock = stubFetch(Response.json({ file: {} }, { status: 201 }));
    const file = new File([new Uint8Array([1, 2, 3])], "a.pdf");
    expect(await postBytes("/x?name=a.pdf", file, "application/octet-stream")).toEqual({ ok: true, status: 201, data: { file: {} } });
    expect(fetchMock).toHaveBeenCalledWith("/x?name=a.pdf", expect.objectContaining({ method: "POST", headers: { "content-type": "application/octet-stream" }, body: file }));
  });

  it("DELETE는 본문·Content-Type 없이 보낸다", async () => {
    const fetchMock = stubFetch(Response.json({ ok: true }));
    expect(await deleteRequest("/api/admin/courses/c1/materials/m1")).toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/courses/c1/materials/m1", expect.objectContaining({ method: "DELETE", headers: undefined, body: undefined }));
  });

  it("오류 응답은 실패 모양으로 돌려준다", async () => {
    stubFetch(Response.json({ error: { code: "read_only", message: "읽기 전용" } }, { status: 409 }));
    expect(await patchJson("/x", {})).toEqual({ ok: false, status: 409, code: "read_only", message: "읽기 전용", retryAfter: null });
  });

  it("성공 응답에 Date 헤더가 있으면 serverDate로 돌려준다(서버 시각 표시용), 없으면 필드가 없다", async () => {
    const date = "Wed, 21 Oct 2026 01:52:00 GMT";
    stubFetch(new Response(JSON.stringify({ a: 1 }), { headers: { date } }));
    expect(await getJson("/x")).toEqual({ ok: true, status: 200, data: { a: 1 }, serverDate: date });
    stubFetch(Response.json({ a: 1 }));
    expect(await getJson("/x")).toEqual({ ok: true, status: 200, data: { a: 1 } });
  });
});

describe("postJsonKeepalive", () => {
  it("JSON으로 keepalive fetch를 보내고 기다리지 않는다(페이지를 떠나도 요청이 끝까지 간다)", () => {
    const fetchMock = stubFetch(Response.json({ ok: true }));
    expect(postJsonKeepalive("/api/courses/c1/problems/p1/view", { dwellMs: 1200 })).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/courses/c1/problems/p1/view",
      expect.objectContaining({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dwellMs: 1200 }), keepalive: true }),
    );
  });

  it("실패(네트워크 오류·429)는 던지지도 처리되지 않은 거부로 남기지도 않는다", async () => {
    stubFetch(new TypeError("Failed to fetch"));
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      expect(() => postJsonKeepalive("/x", {})).not.toThrow();
      stubFetch(Response.json({ error: { code: "too_many_views" } }, { status: 429 }));
      expect(() => postJsonKeepalive("/x", {})).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
  });
});
