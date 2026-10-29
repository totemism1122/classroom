import { describe, expect, it, vi } from "vitest";
import { HttpError, apiRoute, errorResponse, toErrorResponse } from "@/lib/errors";

async function body(res: Response) {
  return (await res.json()) as unknown;
}

describe("오류 형식 {error:{code,message}}", () => {
  it("HttpError는 상태별 기본 코드를 가진다", () => {
    const codes = ([400, 401, 403, 404, 409, 413, 415, 423, 429, 503] as const).map((s) => new HttpError(s, "m").code);
    expect(codes).toEqual(["bad_request", "unauthorized", "forbidden", "not_found", "conflict", "payload_too_large", "unsupported_media_type", "locked", "rate_limited", "unavailable"]);
  });

  it("HttpError의 headers(예: Retry-After)가 응답에 실린다", async () => {
    const res = toErrorResponse(new HttpError(503, "busy", "busy", { "Retry-After": "2" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await body(res)).toEqual({ error: { code: "busy", message: "busy" } });
  });

  it("코드를 직접 지정할 수 있다", () => {
    const e = new HttpError(409, "버전 충돌", "version_conflict");
    expect(e).toMatchObject({ status: 409, code: "version_conflict", message: "버전 충돌" });
  });

  it("errorResponse는 상태와 JSON 본문을 만든다", async () => {
    const res = errorResponse(403, "forbidden", "권한 없음");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await body(res)).toEqual({ error: { code: "forbidden", message: "권한 없음" } });
  });

  it("알 수 없는 오류는 500으로 바꾸고 내부 메시지를 숨긴다", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = toErrorResponse(new Error("password=hunter2 leaked"));
      expect(res.status).toBe(500);
      const text = JSON.stringify(await body(res));
      expect(text).not.toContain("hunter2");
      expect(JSON.parse(text)).toEqual({ error: { code: "internal", message: "서버 오류가 발생했습니다." } });
    } finally {
      spy.mockRestore();
    }
  });

  it("apiRoute는 throw된 HttpError를 응답으로 바꾸고 정상 응답은 그대로 둔다", async () => {
    const denied = apiRoute(async () => {
      throw new HttpError(401, "로그인이 필요합니다.");
    });
    const res = await denied();
    expect(res.status).toBe(401);
    expect(await body(res)).toEqual({ error: { code: "unauthorized", message: "로그인이 필요합니다." } });

    const ok = apiRoute(async (_req: Request, id: string) => Response.json({ id }));
    expect(await body(await ok(new Request("http://localhost/x"), "7"))).toEqual({ id: "7" });
  });
});
