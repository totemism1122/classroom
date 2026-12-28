import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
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
    // 자리표시자(`{$이름}`, `{err.status_code}`)는 블록이 아니다.
    const oneLiners = code.filter((line) => /\{\s*\S/.test(line.replace(/\{(\$\w+|\w+(\.\w+)+)\}/g, "")));
    expect(oneLiners).toEqual([]);
  });
});

// compose는 UDP 443을 열지 않는다. Caddy 기본값은 HTTP/3을 켜고 alt-svc로 알리므로 전역 설정에서 끈다(이슈 182).
describe("Caddyfile 전역 설정", () => {
  it("맨 앞의 전역 블록에서 HTTP/1.1·2만 켠다", () => {
    const code = caddyfile.split("\n").filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    expect(code.slice(0, 4)).toEqual(["{", "  servers {", "    protocols h1 h2", "  }"]);
  });

  // ADR 0029: 접근 로그를 켜지 않아도 Caddy 로그(그림 중단 warn, 오류)에는 요청 주소·헤더가 남는다. 장애 추적에 필요 없는 식별값은 가린다:
  // 문항 id·그림 id(문항 열람 흔적), 학생·엔트리·첨부·스레드·메모 id와 첨부 파일 이름·목록 cursor(학생을 지운 뒤에도 IP와 이어진다, ADR 0028).
  const PATTERN = "(/problems/|/images/|[?&](?:problemId|name|cursor)=)[^/?&]+|(/(?:students|entries|attachments|threads|notes)/)[0-9a-fA-F]+-[0-9a-fA-F-]+";
  const FILTER = [
    "    format filter {",
    `      request>uri regexp "${PATTERN}" "$1$2-"`,
    `      request>headers>Referer regexp "${PATTERN}" "$1$2-"`,
    "      request>headers>X-Student-Id delete",
    "    }",
  ];
  const global = /^\{\n([\s\S]*?)\n\}$/m.exec(caddyfile)?.[1] ?? "";

  it("기본 로그가 요청 주소·Referer의 식별값을 가리고 X-Student-Id를 지운다", () => {
    expect(global).toContain(["  log default {", ...FILTER, "  }"].join("\n"));
    const masked = (uri: string) => uri.replace(new RegExp(PATTERN, "g"), "$1$2-");
    const id = "44444444-4444-4444-8444-444444444444";
    expect(masked("/api/courses/c1/problems/p1/images/b1?x=1")).toBe("/api/courses/c1/problems/-/images/-?x=1");
    expect(masked("/api/courses/c1/ai/threads/mine?problemId=p1&x=1")).toBe("/api/courses/c1/ai/threads/mine?problemId=-&x=1");
    expect(masked(`/api/admin/courses/c1/students/${id}/reissue`)).toBe("/api/admin/courses/c1/students/-/reissue");
    expect(masked(`/api/courses/c1/entries/${id}/attachments/${id}`)).toBe("/api/courses/c1/entries/-/attachments/-");
    expect(masked(`/api/courses/c1/entries/${id}/attachments?column=c&name=1%EB%B2%88.jpg`)).toBe("/api/courses/c1/entries/-/attachments?column=c&name=-");
    expect(masked(`/api/admin/courses/c1/ai/threads/${id}`)).toBe("/api/admin/courses/c1/ai/threads/-");
    expect(masked(`/api/admin/courses/c1/entries/${id}/notes/${id}`)).toBe("/api/admin/courses/c1/entries/-/notes/-");
    expect(masked("/api/admin/courses/c1/ai/threads?cursor=abc&limit=2")).toBe("/api/admin/courses/c1/ai/threads?cursor=-&limit=2");
    // 식별값이 아닌 경로 조각은 남긴다(어느 기능의 장애인지 알아야 한다)
    for (const uri of ["/api/admin/courses/c1/students/roster?mode=commit", "/api/courses/c1/entries/mine", "/api/courses/c1/units/u1/problems?difficulty=low"]) {
      expect(masked(uri)).toBe(uri);
    }
  });

  // 이슈 204: handle_errors가 있으면 Caddy는 502·413 오류를 debug로 낮춰 적어 기본 로그에서 빠진다. 그 로거만 debug까지 받는다.
  it("오류 로거가 http.log.error를 debug까지 남기고 같은 필터를 쓴다", () => {
    expect(global).toContain(["  log errors {", "    level DEBUG", "    include http.log.error", ...FILTER, "  }"].join("\n"));
  });

  it("접근 로그를 켜지 않는다: log 지시문은 전역 블록의 둘뿐이다", () => {
    expect(caddyfile.split("\n").filter((line) => /^\s*log(\s|$)/.test(line))).toEqual(["  log default {", "  log errors {"]);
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

  it("교수 자료 업로드 경로는 51MiB 제한이다 (앱 한도 50MiB보다 조금 크게: 넘으면 Caddy가 413)", () => {
    const upload = blocks.find((b) => b.matcher === "/api/admin/courses/*/files");
    expect(upload, "handle /api/admin/courses/*/files 블록").toBeDefined();
    expect(upload!.body).toMatch(/request_body \{\s*max_size 51MiB\s*\}/);
    expect(upload!.body).toContain("reverse_proxy app:3000");
  });

  it("request_body는 handle 블록 안에만 있어 auth 한도를 전역 설정이 덮어쓰지 않는다", () => {
    const total = caddyfile.match(/request_body/g)?.length ?? 0;
    const inBlocks = blocks.reduce((n, b) => n + (b.body.match(/request_body/g)?.length ?? 0), 0);
    expect(total).toBe(3);
    expect(inBlocks).toBe(total);
  });
});

// 보안 헤더(#10). 헤더 정의는 (security_headers) snippet 하나에 두고 handle 블록들이 import한다.
// CSP는 여기 없고 Next가 정한다(ADR 0019).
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

  it("nosniff, Referrer-Policy를 보낸다", () => {
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  // ADR 0019: CSP는 Next의 src/proxy.ts만 내보낸다. Caddy도 내보내면 브라우저가 두 정책의 교집합을 적용해 원인 추적이 어렵고,
  // Caddy는 요청마다 달라지는 nonce를 알 수 없어 `>`(덮어쓰기)로 쓰면 Next의 nonce 정책을 지운다.
  it("Content-Security-Policy를 내보내지 않는다(Next src/proxy.ts가 nonce와 함께 정한다)", () => {
    const code = caddyfile.split("\n").filter((line) => !line.trim().startsWith("#"));
    expect(code.filter((line) => /content-security-policy/i.test(line))).toEqual([]);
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

  it("모든 handle 블록이 snippet을 import한다", () => {
    const blocks = handleBlocks(caddyfile);
    expect(blocks.map((b) => b.matcher).sort()).toEqual(["(default)", "/api/admin/courses/*/files", "/api/auth/*"]);
    for (const block of blocks) expect(block.body, `handle ${block.matcher}`).toMatch(/^\s*import security_headers\s*$/m);
  });

  // 502(앱 정지)·413(본문 초과)은 Caddy가 오류 경로로 직접 만든다. 이 경로는 handle의 `>`(지연) 헤더를 거치지 않아
  // handle_errors에서 다시 가져와야 한다(이슈 182, 실제 응답으로 확인).
  it("Caddy가 만드는 오류 응답에도 snippet을 걸고 상태 코드를 그대로 돌려준다", () => {
    const block = /^ {2}handle_errors \{\n([\s\S]*?)\n {2}\}$/m.exec(caddyfile)?.[1];
    expect(block, "handle_errors 블록").toBeDefined();
    expect(block).toMatch(/^\s*import security_headers\s*$/m);
    // 인자 하나짜리 respond는 그 값을 본문으로 내보낸다. 본문은 비우고 상태 코드만 돌려준다.
    expect(block).toMatch(/^\s*respond "" \{err\.status_code\}\s*$/m);
  });

  it("snippet은 사이트 블록 밖에 한 번만 정의된다", () => {
    expect(caddyfile.match(/^\(security_headers\)/gm)).toHaveLength(1);
  });
});

// Caddyfile의 {$이름}은 caddy 컨테이너의 환경변수다. compose가 넘기지 않으면 빈 값이 되어 사이트 블록이 전역 옵션으로 읽히고
// caddy가 시작하지 못한다(이슈 182). CI의 `caddy validate`는 -e로 값을 직접 주므로 이것을 잡지 못한다.
describe("Caddyfile 환경변수", () => {
  const compose = parse(readFileSync(join(import.meta.dirname, "..", "..", "docker-compose.yml"), "utf8")) as {
    services: { caddy: { environment?: Record<string, string> } };
  };
  const used = [...new Set([...caddyfile.matchAll(/\{\$(\w+)\}/g)].map((m) => m[1]))];

  it("쓰는 변수는 SITE_DOMAIN이다", () => {
    expect(used).toEqual(["SITE_DOMAIN"]);
  });

  it.each(used)("compose가 caddy에 %s를 넘기고, 값이 없으면 기동을 막는다", (name) => {
    expect(compose.services.caddy.environment?.[name]).toMatch(new RegExp(`^\\$\\{${name}:\\?[^}]+\\}$`));
  });
});
