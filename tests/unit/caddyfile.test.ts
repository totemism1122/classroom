import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0012 보강: /api/auth/*는 8KB, 그 밖은 업로드를 위해 2GB. 로그인 경로가 2GB 한도를 받으면 app이 메모리로 읽다가 죽을 수 있다.
const caddyfile = readFileSync(join(import.meta.dirname, "..", "..", "Caddyfile"), "utf8").replace(/\r\n/g, "\n");

// handle 블록을 { matcher, body }로 쪼갠다 (중첩 중괄호 한 단계까지).
function handleBlocks(text: string) {
  const blocks: { matcher: string; body: string }[] = [];
  const re = /^\s*handle(?:\s+(\S+))?\s*\{\n([\s\S]*?)\n\s*\}\s*$/gm;
  for (const m of text.matchAll(re)) blocks.push({ matcher: m[1] ?? "(default)", body: m[2] });
  return blocks;
}

describe("Caddyfile 본문 크기 한도", () => {
  const blocks = handleBlocks(caddyfile.replace(/request_body \{ ([^}]*) \}/g, "request_body $1"));

  it("/api/auth/* 블록은 8KB 제한이다", () => {
    const auth = blocks.find((b) => b.matcher === "/api/auth/*");
    expect(auth, "handle /api/auth/* 블록").toBeDefined();
    expect(auth!.body).toMatch(/request_body\s+max_size 8KB/);
    expect(auth!.body).toContain("reverse_proxy app:3000");
  });

  it("그 밖의 모든 경로는 2GB 제한을 그대로 둔다", () => {
    const rest = blocks.find((b) => b.matcher === "(default)");
    expect(rest, "기본 handle 블록").toBeDefined();
    expect(rest!.body).toMatch(/request_body\s+max_size 2GB/);
    expect(rest!.body).toContain("reverse_proxy app:3000");
  });

  it("사이트 블록 바깥(전역)에 request_body가 따로 없어 auth 한도를 덮어쓰지 않는다", () => {
    const outside = caddyfile.replace(/handle[^{]*\{[\s\S]*?\n  \}/g, "");
    expect(outside).not.toContain("request_body");
  });
});

// 보안 헤더(#10). 헤더 정의는 (security_headers) snippet 하나에 두고 두 handle 블록이 import한다.
// CSP 본문 정책은 PDF.js·KaTeX·유튜브 임베드가 들어오는 2단계에서 정한다. 그때까지는 frame-ancestors만 둔다.
describe("Caddyfile 보안 헤더", () => {
  const snippet = /^\(security_headers\) \{\n([\s\S]*?)\n\}$/m.exec(caddyfile)?.[1];
  // `>이름 "값"`(응답 직전에 덮어쓰기) 또는 `이름 "값"` 형태를 { 이름: 값 }으로 푼다.
  const headers = new Map<string, string>();
  for (const line of (snippet ?? "").split("\n")) {
    const m = /^\s*>?([A-Za-z][\w-]*)\s+"([^"]*)"\s*$/.exec(line);
    if (m) headers.set(m[1].toLowerCase(), m[2]);
  }

  it("(security_headers) snippet이 있다", () => {
    expect(snippet, "(security_headers) { header { ... } }").toBeDefined();
    expect(snippet).toMatch(/^\s*header \{/m);
  });

  it("HSTS는 1년 + includeSubDomains", () => {
    expect(headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  });

  it("nosniff, Referrer-Policy, frame-ancestors를 보낸다", () => {
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("Permissions-Policy로 쓰지 않는 기능을 끈다", () => {
    expect(headers.get("permissions-policy")).toMatch(/camera=\(\)/);
    expect(headers.get("permissions-policy")).toMatch(/microphone=\(\)/);
  });

  it("업스트림이 같은 헤더를 보내도 한 번만 나가도록 응답 직전에 덮어쓴다(> 접두사)", () => {
    const deferred = (snippet ?? "").split("\n").filter((l) => /^\s*[A-Za-z]/.test(l) && !/^\s*header \{/.test(l));
    expect(deferred, "접두사 없는 헤더 줄").toEqual([]);
  });

  it("Server 헤더를 지운다", () => {
    expect(snippet).toMatch(/^\s*-Server\s*$/m);
  });

  it("두 handle 블록 모두 snippet을 import한다", () => {
    const blocks = handleBlocks(caddyfile.replace(/request_body \{ ([^}]*) \}/g, "request_body $1"));
    expect(blocks.map((b) => b.matcher).sort()).toEqual(["(default)", "/api/auth/*"]);
    for (const block of blocks) expect(block.body, `handle ${block.matcher}`).toMatch(/^\s*import security_headers\s*$/m);
  });

  it("snippet은 사이트 블록 밖에 한 번만 정의된다", () => {
    expect(caddyfile.match(/^\(security_headers\)/gm)).toHaveLength(1);
  });
});
