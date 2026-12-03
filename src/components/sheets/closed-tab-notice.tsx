// 수행평가 탭이 시간 밖일 때 목록·표 화면이 보이는 최소 안내(ADR 0024 2절). 서버가 데이터를 읽지 않고 이 문구만 내보낸다. 안내 화면의 꾸밈은 이슈 145.
export function ClosedTabNotice({ title }: { title: string }) {
  return (
    <p role="status" data-testid="closed-tab-notice" className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">
      지금은 {title}이(가) 열려 있는 시간이 아닙니다.
    </p>
  );
}
