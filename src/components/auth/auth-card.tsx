// 로그인 계열 화면의 바탕과 카드. 사이드바 없는 단일 열이다.
export function AuthCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg-subtle px-4 py-8">
      <div className="w-full max-w-md rounded border border-line bg-bg p-6">
        <p className="font-semibold text-accent">classroom</p>
        <h1 className="mb-6 mt-1 text-2xl font-semibold">{title}</h1>
        {children}
      </div>
    </main>
  );
}
