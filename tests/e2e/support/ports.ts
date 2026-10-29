import { connect, createServer } from "node:net";

// 누가 이 포트에서 연결을 받고 있는가. 앱·프록시가 IPv4와 IPv6 어느 쪽에 묶였든 보이도록 양쪽을 본다.
export function hasListener(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false)); // ECONNREFUSED(비어 있음) 또는 그 주소 체계가 없음
  });
}

// 우리가 실제로 묶을 방식(주소 지정 없음 = 모든 주소)으로 묶을 수 있는가.
function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, () => server.close(() => resolve(true)));
  });
}

export async function isPortFree(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([hasListener(port, "127.0.0.1"), hasListener(port, "::1")]);
  return !v4 && !v6 && (await canListen(port));
}

// OS가 준 임시 포트를 동시에 `count`개 잡아 서로 다름을 보장한 뒤 놓는다. 놓은 직후 다른 프로세스가 가져갈 틈은 남지만
// (그 경우 서비스가 EADDRINUSE로 즉시 죽어 하네스가 이름을 붙여 실패시킨다) 고정 포트와 달리 다른 실행과 겹치지 않는다.
export async function pickFreePorts(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const servers = Array.from({ length: count }, () => createServer());
    const ports = await Promise.all(
      servers.map(
        (server) =>
          new Promise<number>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
          }),
      ),
    );
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    if ((await Promise.all(ports.map(isPortFree))).every(Boolean)) return ports;
  }
  throw new Error("빈 포트를 찾지 못했습니다.");
}

// 사용자가 포트를 지정했을 때(E2E_APP_PORT 등) 점유 여부를 서버를 띄우기 전에 확인한다. 점유돼 있으면 재사용·대기 없이 바로 실패한다.
export async function assertPortsFree(ports: Record<string, number>): Promise<void> {
  const busy: string[] = [];
  for (const [name, port] of Object.entries(ports)) {
    if (!(await isPortFree(port))) busy.push(`${name}=${port}`);
  }
  if (busy.length > 0) {
    throw new Error(`포트가 이미 사용 중입니다: ${busy.join(", ")}. 다른 실행이 남긴 프로세스가 아닌지 확인하거나 포트 지정을 지우세요.`);
  }
}
