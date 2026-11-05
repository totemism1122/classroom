import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { API_CSP, buildCsp, createNonce, withApiCsp } from "@/lib/csp";
import { errorResponse } from "@/lib/errors";
import { config, proxy } from "@/proxy";

// ADR 0019: CSP는 Next의 src/proxy.ts가 요청마다 nonce를 붙여 정한다. 정책 문자열은 src/lib/csp.ts 한 곳에서만 만든다.

/** "a 'x' b; c d" → { a: ["'x'", "b"], c: ["d"] }. 지시문이 겹치면 실패시킨다(브라우저는 첫 번째만 쓴다). */
function parse(policy: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const part of policy.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name === "") continue;
    expect(out[name], `지시문 ${name} 중복`).toBeUndefined();
    out[name] = values;
  }
  return out;
}

const NONCE = "bm9uY2UtZm9yLXRlc3Q=";
const prod = parse(buildCsp({ nonce: NONCE, dev: false }));
const dev = parse(buildCsp({ nonce: NONCE, dev: true }));

describe("buildCsp", () => {
  it("frame-src 허용 목록은 정확히 세 호스트다(ADR 0018 4절)", () => {
    expect(prod["frame-src"]).toEqual(["https://www.youtube-nocookie.com", "https://player.vimeo.com", "https://docs.google.com"]);
  });

  it("script-src는 'self'·nonce·'strict-dynamic'이고 'unsafe-inline'·호스트·와일드카드가 없다", () => {
    expect(prod["script-src"]).toEqual(["'self'", `'nonce-${NONCE}'`, "'strict-dynamic'"]);
  });

  it("운영 정책에는 'unsafe-eval'이 없고 개발 정책에만 더해진다", () => {
    expect(JSON.stringify(prod)).not.toContain("unsafe-eval");
    expect(dev["script-src"]).toContain("'unsafe-eval'");
    expect({ ...dev, "script-src": prod["script-src"] }).toEqual(prod); // 그 밖의 지시문은 같다
  });

  it("나머지 지시문은 ADR 0019의 정책 그대로다", () => {
    expect(prod).toMatchObject({
      "default-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'"],
      "img-src": ["'self'", "blob:"],
      "font-src": ["'self'", "data:"],
      "connect-src": ["'self'"],
      "worker-src": ["'self'", "blob:"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
  });

  it("와일드카드(*)·http: 출처가 없고 빈 지시문이 없다", () => {
    expect(buildCsp({ nonce: NONCE, dev: false })).not.toMatch(/(^|\s)\*|http:|;\s*;|;\s*$/);
  });
});

describe("createNonce", () => {
  it("base64 문자만 쓰는 16바이트 이상 값이고 호출마다 다르다", () => {
    const nonces = new Set(Array.from({ length: 50 }, () => createNonce()));
    expect(nonces.size).toBe(50);
    for (const n of nonces) {
      expect(n).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
      expect(Buffer.from(n, "base64").length).toBeGreaterThanOrEqual(16);
    }
  });
});

describe("proxy", () => {
  const call = () => proxy(new NextRequest("https://example.test/login"));
  const nonceOf = (csp: string) => /'nonce-([^']+)'/.exec(csp)?.[1];

  it("응답에 CSP 헤더를 하나 붙이고, 같은 값을 Next가 읽는 요청 헤더로도 넘긴다(Next가 이 헤더에서 nonce를 뽑아 자기 스크립트에 붙인다)", () => {
    const res = call();
    const csp = res.headers.get("content-security-policy");
    expect(csp).toBeTruthy();
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
    expect(res.headers.get("x-middleware-override-headers")?.split(",")).toContain("content-security-policy");
    expect(nonceOf(csp!)).toBeTruthy();
  });

  it("요청마다 nonce가 다르다", () => {
    expect(nonceOf(call().headers.get("content-security-policy")!)).not.toBe(nonceOf(call().headers.get("content-security-policy")!));
  });

  it("들어온 요청의 CSP 헤더는 믿지 않고 덮어쓴다", () => {
    const res = proxy(new NextRequest("https://example.test/", { headers: { "content-security-policy": "script-src 'nonce-evil'" } }));
    expect(res.headers.get("x-middleware-request-content-security-policy")).not.toContain("evil");
  });

  it("/api/ 요청에는 nonce 없는 고정 정책을 붙이고, 들어온 CSP 헤더는 Next로 넘기지 않는다", () => {
    for (const path of ["/api/health", "/api/no-such", "/api"]) {
      const res = proxy(new NextRequest(`https://example.test${path}`, { headers: { "content-security-policy": "script-src 'nonce-evil'" } }));
      expect(res.headers.get("content-security-policy"), path).toBe(API_CSP);
      expect(res.headers.get("x-middleware-request-content-security-policy"), path).toBeNull();
      expect(res.headers.get("x-middleware-override-headers")?.split(",") ?? [], path).not.toContain("content-security-policy");
    }
    expect(API_CSP).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  });

  it("/apix 같은 이름은 API가 아니라 페이지 정책을 받는다", () => {
    expect(proxy(new NextRequest("https://example.test/apix")).headers.get("content-security-policy")).toContain("'strict-dynamic'");
  });

  it("미리 가져오기 헤더(next-router-prefetch)가 붙은 요청에도 페이지 정책이 붙는다", () => {
    const res = proxy(new NextRequest("https://example.test/login", { headers: { "next-router-prefetch": "1" } }));
    expect(res.headers.get("content-security-policy")).toContain("'nonce-");
  });

  it("matcher는 빌드가 만든 정적 파일만 빼고 API·favicon·없는 경로를 포함해 모두 잡는다", () => {
    expect(config.matcher).toHaveLength(1);
    const re = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/login", "/admin/login", "/no-such-page", "/api/health", "/api/no-such", "/favicon.ico"]) expect(re.test(path), path).toBe(true);
    for (const path of ["/_next/static/chunks/a.js", "/_next/image"]) expect(re.test(path), path).toBe(false);
  });

  // 파일 경로는 proxy에서 뺀다: 업로드는 Next가 proxy를 지나는 본문을 메모리에 복사해 10MB에서 자르기 때문(node_modules/next/dist/server/body-streams.js),
  // 읽기는 proxy의 헤더가 라우트의 파일용 CSP(sandbox)를 덮어쓰기 때문이다(E2E tests/e2e/files.spec.ts로 확인).
  const ID = "0b7e1a52-8f6c-4d0e-9a53-2f1c3d4e5f60";
  const matched = (path: string) => new RegExp(`^${config.matcher[0]}$`).test(path);

  it("matcher는 파일 경로(업로드·자료 파일 읽기·문항 그림 읽기)를 proxy에서 뺀다", () => {
    for (const path of [
      `/api/admin/courses/${ID}/files`,
      `/api/admin/courses/${ID}/problem-images`,
      `/api/admin/courses/${ID}/materials/${ID}/files`,
      `/api/admin/files/${ID}`,
      `/api/courses/${ID}/files/${ID}`,
      `/api/admin/problems/${ID}/images/${ID}`,
      `/api/courses/${ID}/problems/${ID}/images/${ID}`,
    ]) {
      expect(matched(path), path).toBe(false);
    }
  });

  it("그 밖의 /api는 계속 proxy가 잡는다 (비슷한 경로·하위 경로·다른 리소스 포함)", () => {
    for (const path of [
      "/api/health",
      "/api/me",
      "/api/admin/courses",
      `/api/admin/courses/${ID}`,
      `/api/admin/courses/${ID}/students`,
      `/api/admin/courses/${ID}/files/extra`,
      `/api/admin/courses/${ID}/files-x`,
      `/api/admin/courses/${ID}/materials/${ID}`,
      `/api/admin/courses/${ID}/materials/${ID}/files/extra`,
      `/api/admin/courses/${ID}/materials/files`,
      "/api/admin/files",
      `/api/admin/files/${ID}/extra`,
      `/api/courses/${ID}/files`,
      `/api/courses/${ID}/files/${ID}/extra`,
      `/api/courses/${ID}/problems/${ID}`,
      `/api/courses/${ID}/problems/${ID}/images`,
      `/api/courses/${ID}/problems/${ID}/answer`,
      `/api/auth/student`,
      `/x/api/admin/courses/${ID}/files`,
      `/files/${ID}`,
    ]) {
      expect(matched(path), path).toBe(true);
    }
  });
});

describe("withApiCsp·errorResponse (proxy를 거치지 않는 업로드 경로용)", () => {
  it("withApiCsp는 CSP가 없는 응답에 API_CSP를 붙이고, 이미 있으면 덮어쓰지 않는다 (CSP는 언제나 하나)", () => {
    expect(withApiCsp(Response.json({})).headers.get("content-security-policy")).toBe(API_CSP);
    const file = new Response("x", { headers: { "content-security-policy": "sandbox; default-src 'none'" } });
    expect(withApiCsp(file).headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
  });

  it("오류 응답에는 기본으로 API_CSP가 붙고, 호출자가 정한 CSP가 있으면 그것이 이긴다", () => {
    expect(errorResponse(403, "forbidden", "x").headers.get("content-security-policy")).toBe(API_CSP);
    expect(errorResponse(416, "x", "x", { "Content-Security-Policy": "sandbox" }).headers.get("content-security-policy")).toBe("sandbox");
  });
});
