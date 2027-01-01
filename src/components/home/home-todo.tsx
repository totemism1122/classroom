"use client";

import Link from "next/link";
import { useAccessPoll } from "@/components/access/use-tab-access";
import { DeadlineText } from "@/components/sheets/deadline-text";
import type { HomeTodo as Todo } from "@/modules/sheets/home-todos";

// 홈에 크게 보이는 「지금 할 것」의 첫 항목(ADR 0040 5절). 마감·남은 시간은 표 목록과 같은 DeadlineText(서버 기준)다.

export function HomeTodo({ courseId, todo }: { courseId: string; todo: Todo }) {
  const due = todo.dueAt !== null;
  const { data, receivedAtMs } = useAccessPoll(courseId, due ? ["assessment"] : [], due ? todo.id : undefined);
  return (
    <section data-testid="home-todo" aria-labelledby="home-todo-title" className="mt-4 border-y border-line py-4">
      <h2 id="home-todo-title" className="break-words text-xl font-semibold">
        {todo.title}
      </h2>
      {/* 남은 시간은 /access 응답 뒤에 붙는다. 좁은 화면에서 두 줄이 되어도 아래 단추가 밀리지 않게 자리를 잡아 둔다(이슈 322). */}
      {due && (
        <p className="mt-1 min-h-10">
          <DeadlineText templateId={todo.id} initialDueAt={todo.dueAt} initialPassed={todo.duePassed} data={data} receivedAtMs={receivedAtMs} />
        </p>
      )}
      {todo.progress && (
        <p className="mt-1 text-fg-muted">
          필수 칸을 채운 행 {todo.progress.done} / {todo.progress.total}
        </p>
      )}
      <Link href={`/courses/${courseId}/assessment/${todo.id}`} className="mt-3 inline-flex min-h-touch items-center justify-center rounded bg-accent px-4 font-semibold text-white hover:bg-accent-hover">
        {todo.started ? "이어서 쓰기" : "쓰기 시작"}
      </Link>
    </section>
  );
}
