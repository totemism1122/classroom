// 학생 화면 상단의 번호와 이름(이슈 288). 공용 기기에서 다른 학생 계정인 것을 알아차리게 늘 보인다.
// 긴 이름만 줄이고 번호는 줄이지 않는다. 이름이 없으면(명단 확정 전, ADR 0007) 번호만.
export function StudentBadge({ number, name }: { number: number; name: string | null }) {
  return (
    <p data-testid="student-badge" className="ml-auto flex shrink-0 items-center gap-1 text-cell">
      <span className="shrink-0 font-semibold">{number}번</span>
      {name && " "}
      {name && <span className="max-w-24 truncate md:max-w-48">{name}</span>}
    </p>
  );
}
