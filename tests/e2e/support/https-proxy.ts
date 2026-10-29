import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { generate } from "selfsigned";

// ADR 0011: 시험 전용 TLS 프록시. 운영의 Caddy처럼 TLS를 끝내고 `next start`(http)로 그대로 전달한다.
// Secure 쿠키를 WebKit도 페이지 요청에 싣도록 E2E를 https로 돌리기 위한 것이며, 앱에는 시험용 코드가 없다.
// 자체 서명 인증서는 실행 때마다 메모리에서 만들고 파일로 저장하지 않는다(저장소에도 없다).

const listenPort = Number(process.env.E2E_HTTPS_PORT ?? 3443);
const targetPort = Number(process.env.E2E_APP_PORT ?? 3000);
const targetHost = "127.0.0.1";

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
      ],
    },
  ],
});

const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (req, res) => {
  // Host는 브라우저가 보낸 값(localhost:포트) 그대로 두고, 원 요청이 https였음을 알린다.
  const headers = {
    ...req.headers,
    "x-forwarded-proto": "https",
    "x-forwarded-host": req.headers.host ?? `localhost:${listenPort}`,
    "x-forwarded-for": req.socket.remoteAddress ?? "",
  };
  const upstream = httpRequest(
    { host: targetHost, port: targetPort, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (err: NodeJS.ErrnoException) => {
    // 502가 나면 JSON이 아닌 본문 때문에 테스트가 엉뚱한 오류로 죽는다. 원인(ECONNRESET 등)을 헤더와 로그에 남긴다.
    const code = err.code ?? err.name;
    console.error(`[e2e-proxy] upstream error ${code}: ${req.method} ${req.url}`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain", "x-e2e-proxy-error": code });
    res.end("upstream unavailable");
  });
  req.pipe(upstream);
});

server.listen(listenPort, () => {
  console.log(`https proxy https://localhost:${listenPort} -> http://${targetHost}:${targetPort}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close(() => process.exit(0)));
