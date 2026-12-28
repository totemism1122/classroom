// Next 기동 훅. E2E 시험용 서버 시계(ADR 0025)는 변수가 있을 때만, nodejs 런타임에서만 동적으로 불러 설치한다.
// fs·DB를 쓰는 코드는 이 분기 안의 동적 import로만 들어오므로 클라이언트·edge 번들에 섞이지 않는다.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.E2E_CLOCK_FILE) {
    const { installTestClock } = await import("@/lib/test-clock-install");
    await installTestClock(process.env);
  }
}
