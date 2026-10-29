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
