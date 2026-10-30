export type PanelMessageValue = { kind: "ok" | "error"; text: string } | null;

/**
 * 작업 결과 문구. 화면에는 보이지 않을 때도 라이브 영역(role)으로 남아 스크린리더가 읽는다.
 * id="panel-message"는 확인 대화상자가 닫힌 뒤 초점이 갈 곳이 없을 때(누른 버튼이 사라지거나 비활성이 됨) 초점을 받는 자리다.
 */
export function PanelMessage({ message }: { message: PanelMessageValue }) {
  return (
    <p
      id="panel-message"
      tabIndex={-1}
      role={message?.kind === "error" ? "alert" : "status"}
      data-testid="panel-message"
      className={message ? `mt-4 rounded border p-3 ${message.kind === "error" ? "border-danger text-danger" : "border-line bg-accent-soft"}` : "sr-only"}
    >
      {message?.text}
    </p>
  );
}
