import { readdirSync, readFileSync } from "node:fs";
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

  // ADR 0029: 접근 로그를 켜지 않아도 Caddy 로그(그림 중단 warn, 오류)에는 요청이 남는다. 요청 헤더는 통째로 지운다(Next-Url·
  // Next-Router-State-Tree·Referer·X-Student-Id에 id가 실린다). 주소는 문항·학생을 알 수 있는 값만 가리고 기능 이름은 남긴다.
  const PATTERN = "([?&](?:problemId|name|cursor|blob|row)=)[^/?&]+|(/(?:problems|images|students|entries|attachments|threads|notes|extensions|versions)/)[0-9a-fA-F]+-[0-9a-fA-F-]+";
  const FILTER = ["    format filter {", "      request>headers delete", `      request>uri regexp "${PATTERN}" "$1$2-"`, "    }"];
  const global = /^\{\n([\s\S]*?)\n\}$/m.exec(caddyfile)?.[1] ?? "";
  const masked = (uri: string) => uri.replace(new RegExp(PATTERN, "g"), "$1$2-");
  const ID = "44444444-4444-4444-8444-444444444444";

  it("기본 로그가 요청 헤더를 지우고 주소의 식별값을 가린다", () => {
    expect(global).toContain(["  log default {", ...FILTER, "  }"].join("\n"));
    expect(masked(`/api/courses/c1/problems/${ID}/images/${ID}?x=1`)).toBe("/api/courses/c1/problems/-/images/-?x=1");
    expect(masked(`/api/courses/c1/ai/threads/mine?problemId=${ID}&x=1`)).toBe("/api/courses/c1/ai/threads/mine?problemId=-&x=1");
    expect(masked(`/api/courses/c1/entries/${ID}/attachments?column=c&row=${ID}&name=1%EB%B2%88.jpg`)).toBe("/api/courses/c1/entries/-/attachments?column=c&row=-&name=-");
    expect(masked(`/api/admin/courses/c1/problem-images?blob=${ID}`)).toBe("/api/admin/courses/c1/problem-images?blob=-");
    expect(masked("/api/admin/courses/c1/ai/threads?cursor=abc&limit=2")).toBe("/api/admin/courses/c1/ai/threads?cursor=-&limit=2");
    expect(masked(`/api/admin/courses/c1/templates/t1/extensions/${ID}`)).toBe("/api/admin/courses/c1/templates/t1/extensions/-");
    expect(masked(`/api/courses/c1/entries/${ID}/versions/${ID}`)).toBe("/api/courses/c1/entries/-/versions/-");
    // 기능 이름은 남는다(어느 기능의 장애인지 알아야 한다)
    for (const uri of [
      "/api/admin/courses/c1/units/u1/problems/import?mode=commit",
      "/api/admin/courses/c1/units/u1/problems/order",
      "/api/admin/courses/c1/units/u1/problems/template.xlsx",
      "/api/admin/courses/c1/students/roster?mode=commit",
      "/api/courses/c1/entries/mine",
    ]) {
      expect(masked(uri)).toBe(uri);
    }
  });

  // 새 라우트·쿼리가 생기면 여기서 실패한다: 가릴 값인지 남겨도 되는 값인지 먼저 정하고, 가릴 값이면 필터에도 넣는다.
  const SRC = join(import.meta.dirname, "..", "..", "src");
  const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("generated/"));

  it("src/app의 모든 동적 조각이 분류돼 있고, 가릴 id는 실제 주소에서 가려진다", () => {
    // `[id]`는 뜻이 앞 조각에 달려 있어 `앞 조각/[id]`로 분류한다.
    const hidden = ["[attachmentId]", "[blobId]", "[entryId]", "[noteId]", "[problemId]", "[studentId]", "[threadId]", "[versionId]", "students/[id]"];
    const kept = [
      "[closureId]", "[courseId]", "[fileId]", "[linkId]", "[materialId]", "[mode]", "[tab]", "[templateId]", "[unitId]",
      "materials/[id]", "notifications/[id]", "school-years/[id]", "teachers/[id]", "templates/[id]", "units/[id]",
    ];
    const found = new Set<string>();
    for (const file of sources.filter((f) => /^app\/.*\/(route\.ts|page\.tsx)$/.test(f))) {
      const parts = file.slice("app".length).split("/").slice(0, -1).filter((part) => !part.startsWith("("));
      const keys = parts.map((part, i) => (part === "[id]" ? `${parts[i - 1]}/[id]` : part));
      const logged = masked(parts.map((part) => (part.startsWith("[") ? ID : part)).join("/")).split("/");
      parts.forEach((part, i) => {
        if (!part.startsWith("[")) return;
        found.add(keys[i]);
        expect(hidden.includes(keys[i]) || kept.includes(keys[i]), `${file}: ${keys[i]} 분류 없음`).toBe(true);
        expect(logged[i], `${file}: ${keys[i]}`).toBe(hidden.includes(keys[i]) ? "-" : ID);
      });
    }
    expect([...found].sort()).toEqual([...hidden, ...kept].sort());
  });

  it("코드가 쓰는 모든 쿼리 이름이 분류돼 있고, 가릴 값은 실제 주소에서 가려진다", () => {
    const hidden = ["blob", "cursor", "name", "problemId", "row"];
    // h·v·dnt·enablejsapi·playsinline·rel은 YouTube·Vimeo 주소의 것이다.
    const kept = [
      "action", "archived", "check", "column", "courseId", "date", "difficulty", "dnt", "enablejsapi", "from", "h", "hidden", "kind",
      "layout", "limit", "linked", "mode", "notice", "playsinline", "rel", "schoolYearId", "scope", "tab", "teacherColumns", "to", "unread", "v", "variant",
    ];
    // 서버가 읽는 이름(.get("x"), one("x"), flag(url, "x"))과 화면이 주소에 붙이는 이름(?x= &x= URLSearchParams({ x }))
    const reads = /(?:\b(?:searchParams|params|query)\.(?:get|getAll|has)|\bone|\bflag)\((?:url, )?"(\w+)"/g;
    const writes = /[?&](\w+)=/g;
    const found = new Set<string>();
    for (const file of sources) {
      const text = readFileSync(join(SRC, file), "utf8");
      for (const match of [...text.matchAll(reads), ...text.matchAll(writes)]) found.add(match[1]);
      for (const [, body] of text.matchAll(/new URLSearchParams\(\{([^}]*)\}/g)) {
        for (const entry of body.split(",")) found.add(entry.split(":")[0].trim());
      }
    }
    expect([...found].sort()).toEqual([...hidden, ...kept].sort());
    for (const name of hidden) expect(masked(`/a?${name}=${ID}`)).toBe(`/a?${name}=-`);
    for (const name of kept) expect(masked(`/a?${name}=1`)).toBe(`/a?${name}=1`);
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
