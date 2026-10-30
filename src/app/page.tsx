import Link from "next/link";

const LINK = "inline-flex min-h-touch items-center rounded border border-line-strong bg-bg px-4 font-semibold text-accent hover:bg-accent-soft";

export default function HomePage() {
  return (
    <main className="min-h-dvh bg-bg-subtle p-6">
      <h1 className="text-body font-semibold text-accent">classroom</h1>
      <p className="mt-2 text-cell text-fg-muted">2027학년도 교과 수업 운영 사이트</p>
      <div className="mt-6 flex flex-wrap gap-3">
        <Link href="/login" className={LINK}>
          학생 로그인
        </Link>
        <Link href="/admin/login" className={LINK}>
          교사 로그인
        </Link>
      </div>
    </main>
  );
}
