// 로그아웃·과목 바꾸기 직전에 할 일(예: 기기에 보관한 변경의 마지막 전송). 부르는 쪽이 요청을 보내기 전에 까닭과 함께 runBeforeLogout()을 부르고,
// 경고가 있으면 사용자에게 계속할지 묻는다. 화면(클라이언트 컴포넌트)이 등록하고 사라질 때 해제한다.

export type LeaveReason = "logout" | "switch";
type Hook = (reason: LeaveReason) => Promise<string | null>;
const hooks = new Set<Hook>();

export function registerBeforeLogout(hook: Hook): () => void {
  hooks.add(hook);
  return () => hooks.delete(hook);
}

/** 모든 훅을 돌리고 경고 문구들을 줄바꿈으로 이어 돌려준다(없으면 null). 훅이 던져도 로그아웃을 막지 않는다. */
export async function runBeforeLogout(reason: LeaveReason = "logout"): Promise<string | null> {
  const warnings: string[] = [];
  for (const hook of [...hooks]) {
    try {
      const warning = await hook(reason);
      if (warning) warnings.push(warning);
    } catch {
      /* 전송 실패는 보관분이 남는다 */
    }
  }
  return warnings.length > 0 ? warnings.join("\n") : null;
}
