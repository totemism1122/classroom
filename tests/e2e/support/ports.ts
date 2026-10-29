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

// OS가 준 임시 포트 하나. 서비스를 띄우기 직전에 고른다: 고른 뒤 바인딩까지의 틈이 짧을수록 다른 프로세스가 가져갈 여지가 줄고,
// 그래도 가져가면 서비스가 EADDRINUSE로 즉시 죽어 하네스가 이름을 붙여 실패시킨다. exclude는 이 실행이 이미 쓰는(또는 사용자가 지정한) 포트다.
export async function pickFreePort(exclude: ReadonlySet<number> = new Set()): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    if (!exclude.has(port) && (await isPortFree(port))) return port;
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
