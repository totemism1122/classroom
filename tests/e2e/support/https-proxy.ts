import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { generate } from "selfsigned";

// ADR 0011: 시험 전용 TLS 프록시. 운영의 Caddy처럼 TLS를 끝내고 운영과 같은 standalone 서버(`node .next/standalone/server.js`, http)로 그대로 전달한다.
// Secure 쿠키를 WebKit도 페이지 요청에 싣도록 E2E를 https로 돌리기 위한 것이며, 앱에는 시험용 코드가 없다.
// 자체 서명 인증서는 실행 때마다 메모리에서 만들고 파일로 저장하지 않는다(저장소에도 없다).
// 포트는 scripts/e2e.ts가 환경변수로 넘긴다.

function requiredPort(name: string): number {
  const port = Number(process.env[name]);
  if (!Number.isInteger(port) || port < 1) throw new Error(`${name}가 필요합니다. scripts/e2e.ts(pnpm e2e)가 넘겨 줍니다.`);
  return port;
}

const runToken = process.env.E2E_RUN_TOKEN;
if (!runToken) throw new Error("E2E_RUN_TOKEN이 필요합니다. scripts/e2e.ts(pnpm e2e)가 넘겨 줍니다.");
const listenPort = requiredPort("E2E_HTTPS_PORT");
const targetPort = requiredPort("E2E_APP_PORT");
const targetHost = "127.0.0.1";

// 이 시간 이상 걸린 응답은 남긴다. 정상 요청까지 남기면 출력이 길어진다. E2E_PROXY_VERBOSE=1이면 모든 연결·요청을 남긴다(원인 조사용).
const SLOW_MS = 1000;
const verbose = process.env.E2E_PROXY_VERBOSE === "1";
const log = (message: string) => console.error(`[e2e-proxy] ${new Date().toISOString().slice(11, 23)} ${message}`);

// 실기기 확인 장치(scripts/device-rig.ts)만 쓴다: 같은 LAN의 기기가 이 PC의 주소로 접속할 수 있게 인증서의 주소 목록에 더한다(쉼표로 구분). E2E는 비워 둔다.
const extraIps = (process.env.E2E_PROXY_EXTRA_IPS ?? "").split(",").map((ip) => ip.trim()).filter((ip) => ip !== "");

// 실기기 확인 장치만 쓴다(E2E_PROXY_CSP_REPORT=1): 앱이 보낸 CSP 헤더 끝에 report-uri를 덧붙이고(정책을 느슨하게 하지 않는다), 브라우저가 보내는 위반 보고를
// 이 프록시가 받아 한 줄씩 출력한다. 원격 디버깅(Mac Safari 웹 속성)이 없는 기기에서 securitypolicyviolation을 보려는 용도다. E2E에서는 꺼져 있다.
const cspReport = process.env.E2E_PROXY_CSP_REPORT === "1";
const CSP_REPORT_PATH = "/__csp-report";
const REPORT_BODY_MAX = 16 * 1024;

const pems = await generate([{ name: "commonName", value: "localhost" }], {
  keyType: "ec",
  algorithm: "sha256",
  notAfterDate: new Date(Date.now() + 24 * 3600_000),
  extensions: [
    { name: "basicConstraints", cA: false },
    {
      name: "subjectAltName",
      altNames: [
        { type: 2, value: "localhost" },
        { type: 7, ip: "127.0.0.1" },
        { type: 7, ip: "::1" },
        ...extraIps.map((ip) => ({ type: 7 as const, ip })),
      ],
    },
  ],
});

const clientIpOverride = (value: string | string[] | undefined) => (typeof value === "string" && value !== "" ? value : undefined);

const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (req, res) => {
  if (cspReport && req.method === "POST" && req.url === CSP_REPORT_PATH) {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      if (body.length < REPORT_BODY_MAX) body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const report = (JSON.parse(body) as { "csp-report"?: Record<string, unknown> })["csp-report"] ?? {};
        const pick = (key: string) => String(report[key] ?? "-").slice(0, 200);
        console.log(`CSP 위반 ${new Date().toISOString().slice(11, 19)} 지시문=${pick("effective-directive")} 막힌 주소=${pick("blocked-uri")} 문서=${pick("document-uri")} 위치=${pick("source-file")}:${pick("line-number")}`);
      } catch {
        console.log(`CSP 위반 보고를 읽지 못했습니다: ${body.slice(0, 200)}`);
      }
      res.writeHead(204).end();
    });
    return;
  }
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  const label = `${req.method} ${req.url}`;
  let upstreamStatus = "-";
  let upstreamMs = -1; // upstream이 응답 헤더를 준 시각

  // Host는 브라우저가 보낸 값(localhost:포트) 그대로 두고, 원 요청이 https였음을 알린다.
  const { "x-e2e-client-ip": e2eClientIp, ...forwarded } = req.headers;
  const headers = {
    ...forwarded,
    "x-forwarded-proto": "https",
    "x-forwarded-host": req.headers.host ?? `localhost:${listenPort}`,
    // 시험이 접속 IP를 정해야 할 때(IP 잠금 시험, ADR 0016)만 x-e2e-client-ip로 바꾼다. 운영의 Caddy는 이런 헤더를 읽지 않는다.
    "x-forwarded-for": clientIpOverride(e2eClientIp) ?? req.socket.remoteAddress ?? "",
  };
  const upstream = httpRequest(
    { host: targetHost, port: targetPort, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      upstreamMs = elapsed();
      upstreamStatus = String(upstreamRes.statusCode ?? 502);
      // x-e2e-run-token: 하네스가 이 프록시가 이번 실행의 것임을 확인하는 표지다(다른 실행이 같은 포트에 띄운 프록시와 구분).
      const responseHeaders: Record<string, string | string[] | undefined> = { ...upstreamRes.headers, "x-e2e-run-token": runToken };
      const policy = responseHeaders["content-security-policy"];
      if (cspReport && typeof policy === "string") responseHeaders["content-security-policy"] = `${policy}; report-uri ${CSP_REPORT_PATH}`;
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (err: NodeJS.ErrnoException) => {
    // 502가 나면 JSON이 아닌 본문 때문에 테스트가 엉뚱한 오류로 죽는다. 원인(ECONNRESET 등)을 헤더와 로그에 남긴다.
    const code = err.code ?? err.name;
    log(`upstream error ${code} after ${elapsed()}ms (reusedSocket=${upstream.reusedSocket}): ${label}`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain", "x-e2e-proxy-error": code });
    res.end("upstream unavailable");
  });

  // 응답을 끝까지 보냈는지(finish) 클라이언트가 먼저 끊었는지를 구분해 남긴다. 후자는 브라우저가 응답을 기다리다 포기한 경우다.
  res.on("close", () => {
    const total = elapsed();
    if (!res.writableFinished) {
      upstream.destroy(); // 클라이언트가 떠났으면 upstream 연결도 놓는다
      log(`client closed before response finished after ${total}ms (upstream ${upstreamStatus} at ${upstreamMs}ms): ${label}`);
    } else if (verbose || total >= SLOW_MS) {
      log(`${total >= SLOW_MS ? "slow " : ""}${label} -> ${upstreamStatus} upstream-ttfb=${upstreamMs}ms total=${total}ms`);
    }
  });
  req.pipe(upstream);
});

// 자체 서명 인증서이므로 WebKit이 연결마다 UNKNOWN_CA 경고로 첫 핸드셰이크를 끊고 다시 붙는다. 그 정상 동작은 verbose일 때만 남긴다.
const EXPECTED_TLS_ERRORS = new Set(["ERR_SSL_TLSV1_ALERT_UNKNOWN_CA", "ERR_SSL_SSL/TLS_ALERT_CERTIFICATE_UNKNOWN", "ECONNRESET"]);
server.on("tlsClientError", (err) => {
  const code = (err as NodeJS.ErrnoException).code ?? err.message;
  if (verbose || !EXPECTED_TLS_ERRORS.has(code)) log(`tls client error ${code}`);
});
if (verbose) server.on("secureConnection", (socket) => log(`tls connected from port ${socket.remotePort} ${socket.getProtocol()} resumed=${socket.isSessionReused()}`));

server.listen(listenPort, () => {
  console.log(`https proxy https://localhost:${listenPort} -> http://${targetHost}:${targetPort}`);
});

// 유지 연결이 열려 있으면 server.close()가 끝나지 않으므로 끊고 나간다.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
