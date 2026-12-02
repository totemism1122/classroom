"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getJson, postJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";
import type { TeacherUnitView } from "@/modules/problems/units";
import { BTN_PRIMARY, SELECT, LABEL } from "./ui";

// "내 강좌로 복사"(이슈 #55·113, ADR 0014·0018): 복사해 넣을 내 강좌를 고르고(문항은 그 강좌의 소단원도), POST …/library-copy를 부른다.
// 사본은 미공개로 시작하므로 결과 안내에서 사본이 있는 화면으로 가는 길을 준다. 읽기 전용 학년도의 강좌는 고를 수 없다(서버도 409).

export type CopyTarget = { id: string; label: string; readOnly: boolean };
type Props = { kind: "material" | "unit" | "template" | "problem"; id: string; courses: CopyTarget[]; /** 같은 화면의 폼을 구분하는 이름(문항마다 하나) */ name: string };
type Message = { kind: "ok" | "error"; text: string };
type Done = { href: string; linkText: string };

type CopyResponse = { copy: { id: string; courseId: string; unitId?: string } };

const hrefOf = (kind: Props["kind"], copy: CopyResponse["copy"]) =>
  kind === "material"
    ? `/admin/courses/${copy.courseId}/materials`
    : kind === "unit"
      ? `/admin/courses/${copy.courseId}/units/${copy.id}`
      : kind === "template"
        ? `/admin/courses/${copy.courseId}/templates/${copy.id}`
        : `/admin/courses/${copy.courseId}/units/${copy.unitId}/problems/${copy.id}`;

export function LibraryCopyForm({ kind, id, courses, name }: Props) {
  const router = useRouter();
  const hydrated = useHydrated(); // 입력과 버튼은 하이드레이션이 끝나야 쓸 수 있다(이슈 #24)
  const [courseId, setCourseId] = useState("");
  const [units, setUnits] = useState<TeacherUnitView[]>([]);
  const [unitId, setUnitId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  const writable = courses.filter((course) => !course.readOnly);
  const needsUnit = kind === "problem";
  const ready = courseId !== "" && (!needsUnit || unitId !== "");

  const chooseCourse = async (next: string) => {
    setCourseId(next);
    setUnitId("");
    setUnits([]);
    setDone(null);
    setMessage(null);
    if (!needsUnit || next === "") return;
    const result = await getJson<{ units: TeacherUnitView[] }>(`/api/admin/courses/${next}/units`);
    if (result.ok) setUnits(result.data.units);
    else setMessage({ kind: "error", text: result.message ?? "소단원 목록을 읽지 못했습니다. 다시 시도해 주세요." });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setDone(null);
    const result = await postJson<CopyResponse>(`/api/admin/courses/${courseId}/library-copy`, needsUnit ? { kind, id, targetUnitId: unitId } : { kind, id });
    setBusy(false);
    if (!result.ok) {
      setMessage({ kind: "error", text: result.message ?? "복사하지 못했습니다. 다시 시도해 주세요." });
      return;
    }
    const href = hrefOf(kind, result.data.copy);
    setMessage({ kind: "ok", text: kind === "template" ? "내 강좌로 복사했습니다. 템플릿과 지정 문항은 모두 비공개로 시작합니다. 편집기로 이동합니다." : "내 강좌로 복사했습니다. 사본은 미공개로 시작합니다." });
    setDone({ href, linkText: kind === "material" ? "내 강좌의 자료 목록 보기" : kind === "unit" ? "복사한 소단원 열기" : kind === "template" ? "복사한 템플릿 편집기 열기" : "복사한 문항 열기" });
    if (kind === "template") router.push(href); // 복사하면 내 강좌의 편집기로 간다(이슈 113)
  };

  return (
    <form onSubmit={submit} aria-label={`${name} 복사`} className="flex flex-wrap items-end gap-2">
      <fieldset disabled={!hydrated || busy || writable.length === 0} className="contents">
        <label className="flex flex-col gap-1">
          <span className={LABEL}>복사해 넣을 내 강좌</span>
          <select value={courseId} onChange={(e) => void chooseCourse(e.target.value)} className={`${SELECT} w-64`}>
            <option value="">강좌를 고르세요</option>
            {courses.map((course) => (
              <option key={course.id} value={course.id} disabled={course.readOnly}>
                {course.label}
                {course.readOnly ? " (읽기 전용)" : ""}
              </option>
            ))}
          </select>
        </label>
        {needsUnit && (
          <label className="flex flex-col gap-1">
            <span className={LABEL}>넣을 소단원</span>
            <select value={unitId} onChange={(e) => setUnitId(e.target.value)} disabled={courseId === ""} className={`${SELECT} w-64`}>
              <option value="">소단원을 고르세요</option>
              {units.map((unit) => (
                <option key={unit.id} value={unit.id}>
                  {unit.section} {unit.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="submit" disabled={!ready} className={BTN_PRIMARY}>
          내 강좌로 복사
        </button>
      </fieldset>
      {writable.length === 0 && <p className="basis-full text-fg-muted">복사해 넣을 수 있는 내 강좌가 없습니다. 읽기 전용이 아닌 강좌를 먼저 만들어 주세요.</p>}
      {message && (
        <p role={message.kind === "error" ? "alert" : "status"} className={`basis-full rounded border p-3 ${message.kind === "error" ? "border-danger text-danger" : "border-line bg-accent-soft"}`}>
          {message.text}
        </p>
      )}
      {done && (
        <Link href={done.href} className="inline-flex min-h-touch basis-full items-center text-accent underline">
          {done.linkText}
        </Link>
      )}
    </form>
  );
}
