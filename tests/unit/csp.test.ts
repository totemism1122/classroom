import * as pageStaticInfo from "next/dist/build/analysis/get-page-static-info";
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

// Next가 matcher를 컴파일하는 내부 함수(공개 타입에는 없다). 시험은 서버가 실제로 쓰는 정규식으로 matcher를 확인하려고 쓴다. next를 올릴 때 이 시험이 깨지면 이 함수의 이름·서명을 다시 본다.
const { getMiddlewareMatchers } = pageStaticInfo as unknown as {
  getMiddlewareMatchers(matchers: string[], nextConfig: Record<string, unknown>): { regexp: string }[];
};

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
      "img-src": ["'self'", "https://i.ytimg.com", "https://i.vimeocdn.com"],
      "font-src": ["'self'"],
      "connect-src": ["'self'"],
      "worker-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
  });

  it("img-src는 같은 출처·영상 썸네일 두 호스트뿐이다: data:·blob:·와일드카드가 없다(ADR 0019, #83, #89)", () => {
    expect(prod["img-src"]).toEqual(["'self'", "https://i.ytimg.com", "https://i.vimeocdn.com"]);
    expect(prod["img-src"]).not.toContain("data:");
    expect(prod["img-src"]).not.toContain("blob:");
    expect(prod["img-src"].some((value) => value.includes("*"))).toBe(false);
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
  // 라우트가 실제로 있는 경로만 뺀다(라우트 없는 경로를 빼면 앱의 404 HTML이 CSP 없이 나간다). 새 파일 경로는 proxy.ts의 matcher와 아래 EXCLUDED에 함께 더한다.
  // 시험은 Next가 matcher를 컴파일하는 함수(getMiddlewareMatchers)가 만든 정규식으로 한다: `.json`·`.rsc` 접미사 같은 Next의 덧붙임까지 반영된다.
  const ID = "0b7e1a52-8f6c-4d0e-9a53-2f1c3d4e5f60";
  const regexps = getMiddlewareMatchers(config.matcher, {}).map((m) => new RegExp(m.regexp));
  const matched = (path: string) => regexps.some((re) => re.test(path));

  const EXCLUDED = [
    `/api/admin/courses/${ID}/files`, // 교수 자료 업로드
    `/api/admin/courses/${ID}/materials/${ID}/files`, // 자료 첨부 업로드
    `/api/admin/courses/${ID}/problem-images`, // 문항 그림 업로드
    `/api/admin/files/${ID}`, // 교사 자료 파일 읽기
    `/api/courses/${ID}/files/${ID}`, // 학생 자료 파일 읽기
    `/api/admin/problems/${ID}/images/${ID}`, // 교사 문항 그림 읽기
    `/api/courses/${ID}/problems/${ID}/images/${ID}`, // 학생 문항 그림 읽기
    `/api/courses/${ID}/entries/${ID}/attachments`, // 학생 첨부 업로드
    `/api/courses/${ID}/entries/${ID}/attachments/${ID}`, // 학생 첨부 읽기·삭제
    `/api/admin/courses/${ID}/entries/${ID}/attachments/${ID}`, // 교사 첨부 읽기
    `/api/courses/${ID}/templates/${ID}/entry/attachments`, // 엔트리 없을 때 학생 첨부 업로드
  ];
  const UPLOADS = [...EXCLUDED.slice(0, 3), EXCLUDED[7], EXCLUDED[10]];
  const READS = [...EXCLUDED.slice(3, 7), EXCLUDED[8], EXCLUDED[9]];

  // 이슈 193: proxy를 거치는 요청은 본문을 다 받은 뒤에 라우트가 돈다. 빠지면 본문을 늦게 보내 시간 검사를 먼저 통과해 두고 평가 중에 질문을 보낼 수 있다.
  it("AI 질문 경로(ai/ask)는 proxy를 거친다", () => {
    const regexps = getMiddlewareMatchers(config.matcher, {}).map((m) => new RegExp(m.regexp));
    expect(regexps.some((re) => re.test("/api/courses/11111111-1111-1111-1111-111111111111/ai/ask"))).toBe(true);
  });

  it("matcher는 라우트가 있는 파일 경로만 proxy에서 뺀다", () => {
    for (const path of EXCLUDED) expect(matched(path), path).toBe(false);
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
      "/api/admin/files",
      `/api/admin/files/${ID}/extra`,
      `/api/courses/${ID}/files`,
      `/api/courses/${ID}/files/${ID}/extra`,
      `/api/admin/courses/${ID}/materials`,
      `/api/admin/courses/${ID}/materials/${ID}`,
      `/api/admin/courses/${ID}/materials/${ID}/files/extra`,
      `/api/admin/courses/${ID}/materials/${ID}/files/${ID}`,
      `/api/admin/courses/${ID}/materials/${ID}/files/${ID}/recheck`,
      `/api/courses/${ID}/materials`,
      `/api/courses/${ID}/problems/${ID}`,
      `/api/courses/${ID}/problems/${ID}/answer`,
      `/api/courses/${ID}/problems/${ID}/images`,
      `/api/courses/${ID}/problems/${ID}/images/${ID}/extra`,
      `/api/admin/problems/${ID}/images/${ID}/extra`,
      `/api/admin/courses/${ID}/problem-images/extra`,
      `/api/admin/courses/${ID}/units`,
      `/api/courses/${ID}/entries/${ID}`,
      `/api/courses/${ID}/templates/${ID}/entry`,
      `/api/courses/${ID}/templates/${ID}/entry/attachments/extra`,
      `/api/courses/${ID}/entries/${ID}/submit`,
      `/api/courses/${ID}/entries/${ID}/attachments/${ID}/extra`,
      `/api/admin/courses/${ID}/entries/${ID}`,
      `/api/admin/courses/${ID}/entries/${ID}/attachments`,
      `/api/auth/student`,
      `/x/api/admin/courses/${ID}/files`,
      `/files/${ID}`,
    ]) {
      expect(matched(path), path).toBe(true);
    }
  });

  it("끝 `/`가 붙은 경로는 제외되지 않는다 (Next가 슬래시 없는 주소로 보내므로 안전한 쪽으로 기운다)", () => {
    for (const path of EXCLUDED) expect(matched(`${path}/`), `${path}/`).toBe(true);
  });

  it("`.json`·`.rsc` 접미사가 붙은 변형: 제외가 아닌 경로와 업로드 경로는 proxy가 잡고, id 조각으로 끝나는 읽기 경로는 id 조각이 접미사를 삼켜 제외된 채 라우트가 받는다", () => {
    for (const path of ["/api/health", "/login", "/api/admin/courses", ...UPLOADS]) {
      for (const suffix of [".json", ".rsc"]) expect(matched(`${path}${suffix}`), `${path}${suffix}`).toBe(true); // 업로드 변형은 라우트가 없어 404가 나가므로 CSP가 붙는 쪽이 안전하다
    }
    // 읽기 경로의 `<id>.json`은 라우트가 fileId로 받아 id 형식 오류로 거절한다. 그 오류 응답에는 앱이 API_CSP를 붙인다(tests/db/files.test.ts).
    for (const path of READS) for (const suffix of [".json", ".rsc"]) expect(matched(`${path}${suffix}`), `${path}${suffix}`).toBe(false);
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
