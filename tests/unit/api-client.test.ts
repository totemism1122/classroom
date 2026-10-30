import { afterEach, describe, expect, it, vi } from "vitest";
import { postJson } from "@/lib/api-client";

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
