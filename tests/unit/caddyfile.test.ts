import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0012 보강: /api/auth/*는 8KB, 그 밖은 업로드를 위해 2GB. 로그인 경로가 2GB 한도를 받으면 app이 메모리로 읽다가 죽을 수 있다.
const caddyfile = readFileSync(join(import.meta.dirname, "..", "..", "Caddyfile"), "utf8").replace(/\r\n/g, "\n");

// 문법 검사는 CI의 `caddy validate`(docker 잡)가 맡는다. 여기서는 구조(어느 블록에 무엇이 있는지)만 본다.
// Caddyfile은 `{`가 줄 끝에, `}`가 줄 처음에 와야 하므로 줄 단위 깊이 계산으로 블록을 나눈다.
function handleBlocks(text: string) {
  const blocks: { matcher: string; body: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*handle(?:\s+(\S+))?\s*\{$/.exec(lines[i]);
    if (!open) continue;
    let depth = 1;
    const body: string[] = [];
    for (i++; i < lines.length; i++) {
      if (/\{$/.test(lines[i])) depth++;
      if (/^\s*\}$/.test(lines[i]) && --depth === 0) break;
      body.push(lines[i]);
    }
    blocks.push({ matcher: open[1] ?? "(default)", body: body.join("\n") });
  }
  return blocks;
}

describe("Caddyfile 문법 형태", () => {
  it("한 줄 블록(`name { ... }`)이 없다: Caddyfile은 `{` 뒤에 같은 줄 내용을 허용하지 않는다", () => {
    const code = caddyfile.split("\n").filter((line) => !line.trim().startsWith("#"));
    const oneLiners = code.filter((line) => /\{\s*\S/.test(line.replace(/\{\$\w+\}/g, "")));
    expect(oneLiners).toEqual([]);
  });
});

describe("Caddyfile 본문 크기 한도", () => {
  const blocks = handleBlocks(caddyfile);

  it("/api/auth/* 블록은 8KB 제한이다", () => {
    const auth = blocks.find((b) => b.matcher === "/api/auth/*");
    expect(auth, "handle /api/auth/* 블록").toBeDefined();
    expect(auth!.body).toMatch(/request_body \{\s*max_size 8KB\s*\}/);
    expect(auth!.body).toContain("reverse_proxy app:3000");
  });

  it("그 밖의 모든 경로는 2GB 제한을 그대로 둔다", () => {
    const rest = blocks.find((b) => b.matcher === "(default)");
    expect(rest, "기본 handle 블록").toBeDefined();
    expect(rest!.body).toMatch(/request_body \{\s*max_size 2GB\s*\}/);
    expect(rest!.body).toContain("reverse_proxy app:3000");
  });

  it("request_body는 handle 블록 안에만 있어 auth 한도를 전역 설정이 덮어쓰지 않는다", () => {
    const total = caddyfile.match(/request_body/g)?.length ?? 0;
    const inBlocks = blocks.reduce((n, b) => n + (b.body.match(/request_body/g)?.length ?? 0), 0);
    expect(total).toBe(2);
    expect(inBlocks).toBe(total);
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

  it("HSTS는 개통 초기 하루(86400) + includeSubDomains (확인 후 1년으로 올린다)", () => {
    expect(headers.get("strict-transport-security")).toBe("max-age=86400; includeSubDomains");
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
    const blocks = handleBlocks(caddyfile);
    expect(blocks.map((b) => b.matcher).sort()).toEqual(["(default)", "/api/auth/*"]);
    for (const block of blocks) expect(block.body, `handle ${block.matcher}`).toMatch(/^\s*import security_headers\s*$/m);
  });

  it("snippet은 사이트 블록 밖에 한 번만 정의된다", () => {
    expect(caddyfile.match(/^\(security_headers\)/gm)).toHaveLength(1);
  });
});
