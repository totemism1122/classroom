"use client";

import { BookOpen, Bot, CalendarClock, ListChecks, Lock, Pencil, Table2, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { SteadyInput } from "@/components/steady-input";
import { deleteRequest, getJson, patchJson, postJson } from "@/lib/api-client";
import { courseLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { CourseView } from "@/modules/courses/courses";
import type { SchoolYearView } from "@/modules/courses/school-years";
import { ConfirmDialog } from "./confirm-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { SchoolClosuresPanel } from "./school-closures-panel";
import { SchoolYearEditor } from "./school-year-editor";
import { BTN, BTN_PRIMARY, CARD, INPUT, SELECT, LABEL, TD, TH } from "./ui";

// 강좌 목록(이슈 #9, ADR 0016): 내 강좌만 보인다(서버가 teacherId 조건으로 내려준다). 생성·수정은 기존 /api/admin/courses를 부른다.
// 읽기 전용 학년도의 강좌는 생성·이름 변경을 막되, 접근을 끊는 "자동 로그인 끄기"는 허용한다(서버도 같다, ARCHITECTURE 4절). 학년도 생성·읽기 전용 전환·날짜 고치기·지우기는 owner에게만 보인다(서버도 owner 전용).

type Props = { initialCourses: CourseView[]; initialYears: SchoolYearView[]; isOwner: boolean };
type Edit = { id: string; subject: string; grade: string; classNo: string; rememberEnabled: boolean };

export function CoursesPanel({ initialCourses, initialYears, isOwner }: Props) {
  const router = useRouter();
  const [courses, setCourses] = useState(initialCourses);
  const [years, setYears] = useState(initialYears);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated(); // 생성 폼은 하이드레이션이 끝나야 입력·제출할 수 있다(이슈 #24)
  const [edit, setEdit] = useState<Edit | null>(null);
  // 읽기 전용 전환·해제 모두 확인 대화상자를 거친다
  const [readOnlyChange, setReadOnlyChange] = useState<{ year: SchoolYearView; readOnly: boolean } | null>(null);
  const [deletingYear, setDeletingYear] = useState<SchoolYearView | null>(null);
  // 읽기 전용 학년도에서는 켜기를 되돌릴 수 없으므로 끄기도 확인을 거친다
  const [rememberOff, setRememberOff] = useState<CourseView | null>(null);

  const writableYears = years.filter((y) => !y.readOnly);
  const [create, setCreate] = useState({ schoolYearId: "", subject: "", grade: "1", classNo: "1" });
  // 고른 학년도가 없거나 읽기 전용이 되면 첫 번째 쓸 수 있는 학년도를 쓴다
  const createYearId = writableYears.some((y) => y.id === create.schoolYearId) ? create.schoolYearId : (writableYears[0]?.id ?? "");
  const [newYear, setNewYear] = useState({ year: "", startsOn: "", endsOn: "" });

  const fail = (text: string) => setMessage({ kind: "error", text });
  const ok = (text: string) => setMessage({ kind: "ok", text });

  const reload = async () => {
    const [c, y] = await Promise.all([getJson<{ courses: CourseView[] }>("/api/admin/courses"), getJson<{ schoolYears: SchoolYearView[] }>("/api/admin/school-years")]);
    if (c.ok) {
      setCourses(c.data.courses);
      router.refresh(); // 띠의 강좌 목록(레이아웃)도 다시 읽는다: 방금 만든 강좌에 들어가면 강좌 탭이 보여야 한다
    }
    if (y.ok) setYears(y.data.schoolYears);
    if (!c.ok || !y.ok) fail("목록을 다시 불러오지 못했습니다. 화면을 새로고침해 주세요.");
  };

  const createCourse = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await postJson("/api/admin/courses", {
      schoolYearId: createYearId,
      subject: create.subject,
      grade: Number(create.grade),
      classNo: Number(create.classNo),
    });
    if (result.ok) {
      setCreate((c) => ({ ...c, subject: "" }));
      await reload();
      ok("강좌를 만들었습니다.");
    } else fail(result.message ?? "강좌를 만들지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const saveEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!edit) return;
    setBusy(true);
    const result = await patchJson(`/api/admin/courses/${edit.id}`, {
      subject: edit.subject,
      grade: Number(edit.grade),
      classNo: Number(edit.classNo),
      rememberEnabled: edit.rememberEnabled,
    });
    if (result.ok) {
      setEdit(null);
      await reload();
      ok("강좌를 고쳤습니다.");
    } else fail(result.message ?? "강좌를 고치지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const turnOffRemember = async (course: CourseView) => {
    setBusy(true);
    const result = await patchJson(`/api/admin/courses/${course.id}`, { rememberEnabled: false });
    setRememberOff(null);
    if (result.ok) {
      await reload();
      ok(`${courseLabel(course)}의 자동 로그인을 껐습니다.`);
    } else fail(result.message ?? "자동 로그인을 끄지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const createYear = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const result = await postJson("/api/admin/school-years", { year: Number(newYear.year), startsOn: newYear.startsOn, endsOn: newYear.endsOn });
    if (result.ok) {
      setNewYear({ year: "", startsOn: "", endsOn: "" });
      await reload();
      ok("학년도를 만들었습니다.");
    } else fail(result.message ?? "학년도를 만들지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const setReadOnly = async (year: SchoolYearView, readOnly: boolean) => {
    setBusy(true);
    const result = await patchJson(`/api/admin/school-years/${year.id}`, { readOnly });
    setReadOnlyChange(null);
    if (result.ok) {
      await reload();
      ok(readOnly ? `${year.year}학년도를 읽기 전용으로 바꿨습니다.` : `${year.year}학년도의 읽기 전용을 풀었습니다.`);
    } else fail(result.message ?? "학년도를 바꾸지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  const deleteYear = async (year: SchoolYearView) => {
    setBusy(true);
    const result = await deleteRequest(`/api/admin/school-years/${year.id}`);
    setDeletingYear(null);
    if (result.ok) {
      await reload();
      ok(`${year.year}학년도를 지웠습니다.`);
    } else fail(result.message ?? "학년도를 지우지 못했습니다. 다시 시도해 주세요.");
    setBusy(false);
  };

  return (
    <>
      <h1 className="text-2xl font-semibold">강좌</h1>
      <p className="mt-1 text-fg-muted">내가 맡은 강좌만 보입니다.</p>
      <p className="mt-2">
        <Link href="/admin/courses/links" className={BTN}>
          두 과목 학생 묶기
        </Link>
      </p>

      <PanelMessage message={message} />

      <section aria-labelledby="new-course-heading" className={`${CARD} mt-6`}>
        <h2 id="new-course-heading" className="text-xl font-semibold">
          강좌 만들기
        </h2>
        {writableYears.length === 0 ? (
          <p className="mt-2 text-fg-muted">강좌를 만들 수 있는 학년도가 없습니다.{isOwner ? " 아래에서 학년도를 먼저 만들어 주세요." : " 관리 교사에게 학년도 생성을 요청하세요."}</p>
        ) : (
          <form onSubmit={createCourse} className="mt-3 flex flex-wrap items-end gap-3">
            <fieldset disabled={!hydrated} className="contents">
              <label className="flex flex-col gap-1">
                <span className={LABEL}>학년도</span>
                <select value={createYearId} onChange={(e) => setCreate({ ...create, schoolYearId: e.target.value })} className={SELECT}>
                  {writableYears.map((y) => (
                    <option key={y.id} value={y.id}>
                      {y.year}학년도
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>과목</span>
                <SteadyInput value={create.subject} required maxLength={30} onChange={(subject) => setCreate({ ...create, subject })} className={`${INPUT} w-40`} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>학년</span>
                <SteadyInput type="number" inputMode="numeric" min={1} max={6} required value={create.grade} onChange={(grade) => setCreate({ ...create, grade })} className={`${INPUT} w-24`} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>반</span>
                <SteadyInput type="number" inputMode="numeric" min={1} max={99} required value={create.classNo} onChange={(classNo) => setCreate({ ...create, classNo })} className={`${INPUT} w-24`} />
              </label>
              <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                강좌 만들기
              </button>
            </fieldset>
          </form>
        )}
      </section>

      {years.map((year) => {
        const inYear = courses.filter((c) => c.schoolYear.id === year.id);
        return (
          <section key={year.id} aria-labelledby={`year-${year.id}`} className="mt-8">
            <div className="flex flex-wrap items-center gap-3">
              <h2 id={`year-${year.id}`} className="text-xl font-semibold">
                {year.year}학년도
              </h2>
              {year.readOnly && (
                <span className="inline-flex items-center gap-1 rounded border border-warning px-2 text-head text-warning">
                  <Lock aria-hidden className="size-4" />
                  읽기 전용
                </span>
              )}
              {isOwner && (
                <button
                  type="button"
                  disabled={busy || !hydrated}
                  onClick={() => setReadOnlyChange({ year, readOnly: !year.readOnly })}
                  className={BTN}
                  aria-label={year.readOnly ? `${year.year}학년도 읽기 전용 풀기` : `${year.year}학년도 읽기 전용으로 바꾸기`}
                >
                  {year.readOnly ? "읽기 전용 풀기" : "읽기 전용으로 바꾸기"}
                </button>
              )}
              {isOwner && (
                <button type="button" disabled={busy || year.readOnly || !hydrated} onClick={() => setDeletingYear(year)} className={BTN} aria-label={`${year.year}학년도 지우기`}>
                  학년도 지우기
                </button>
              )}
            </div>
            <p className="mt-1 text-cell text-fg-muted">
              {year.startsOn} ~ {year.endsOn}
            </p>
            {isOwner && (
              <SchoolYearEditor
                year={year}
                onError={fail}
                onSaved={async (text) => {
                  await reload();
                  ok(text);
                }}
              />
            )}
            <div className="mt-2 overflow-x-auto">
              <table className="w-full border-collapse text-cell">
                <caption className="sr-only">{year.year}학년도 강좌</caption>
                <thead>
                  <tr>
                    <th scope="col" className={TH}>강좌</th>
                    <th scope="col" className={TH}>학생 수</th>
                    <th scope="col" className={TH}>자동 로그인</th>
                    <th scope="col" className={TH}>작업</th>
                  </tr>
                </thead>
                <tbody>
                  {inYear.length === 0 && (
                    <tr>
                      <td colSpan={4} className={`${TD} text-fg-muted`}>
                        이 학년도에 내 강좌가 없습니다.
                      </td>
                    </tr>
                  )}
                  {inYear.map((course) =>
                    edit?.id === course.id ? (
                      <tr key={course.id}>
                        <td colSpan={4} className={TD}>
                          <form onSubmit={saveEdit} aria-label={`${courseLabel(course)} 수정`} className="flex flex-wrap items-end gap-3">
                            <label className="flex flex-col gap-1">
                              <span className={LABEL}>과목</span>
                              <SteadyInput value={edit.subject} required maxLength={30} onChange={(subject) => setEdit({ ...edit, subject })} className={`${INPUT} w-40`} />
                            </label>
                            <label className="flex flex-col gap-1">
                              <span className={LABEL}>학년</span>
                              <SteadyInput type="number" min={1} max={6} required value={edit.grade} onChange={(grade) => setEdit({ ...edit, grade })} className={`${INPUT} w-24`} />
                            </label>
                            <label className="flex flex-col gap-1">
                              <span className={LABEL}>반</span>
                              <SteadyInput type="number" min={1} max={99} required value={edit.classNo} onChange={(classNo) => setEdit({ ...edit, classNo })} className={`${INPUT} w-24`} />
                            </label>
                            <label className="flex min-h-touch items-center gap-2">
                              <input type="checkbox" checked={edit.rememberEnabled} onChange={(e) => setEdit({ ...edit, rememberEnabled: e.target.checked })} className="size-5" />
                              이 기기 기억(자동 로그인) 허용
                            </label>
                            <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                              저장
                            </button>
                            <button type="button" onClick={() => setEdit(null)} className={BTN}>
                              취소
                            </button>
                          </form>
                        </td>
                      </tr>
                    ) : (
                      <tr key={course.id} data-testid="course-row">
                        <td className={`${TD} font-semibold`}>{courseLabel(course)}</td>
                        <td className={TD}>{course.studentCount}명</td>
                        <td className={TD}>{course.rememberEnabled ? "허용" : "허용 안 함"}</td>
                        <td className={TD}>
                          <div className="flex flex-wrap gap-2">
                            <Link href={`/admin/courses/${course.id}/students`} aria-label={`${courseLabel(course)} 명단`} className={BTN}>
                              <Users aria-hidden className="size-5" />
                              명단
                            </Link>
                            <Link href={`/admin/courses/${course.id}/materials`} aria-label={`${courseLabel(course)} 자료`} className={BTN}>
                              <BookOpen aria-hidden className="size-5" />
                              자료
                            </Link>
                            <Link href={`/admin/courses/${course.id}/units`} aria-label={`${courseLabel(course)} 문항`} className={BTN}>
                              <ListChecks aria-hidden className="size-5" />
                              문항
                            </Link>
                            <Link href={`/admin/courses/${course.id}/templates`} aria-label={`${courseLabel(course)} 수행평가·포트폴리오 템플릿`} className={BTN}>
                              <Table2 aria-hidden className="size-5" />
                              수행평가·포트폴리오
                            </Link>
                            <Link href={`/admin/courses/${course.id}/access`} aria-label={`${courseLabel(course)} 시간표`} className={BTN}>
                              <CalendarClock aria-hidden className="size-5" />
                              시간표
                            </Link>
                            <button
                              type="button"
                              disabled={busy || year.readOnly || !hydrated}
                              title={year.readOnly ? "읽기 전용 학년도라 고칠 수 없습니다" : undefined}
                              onClick={() =>
                                setEdit({ id: course.id, subject: course.subject, grade: String(course.grade), classNo: String(course.classNo), rememberEnabled: course.rememberEnabled })
                              }
                              className={BTN}
                              aria-label={`${courseLabel(course)} 수정`}
                            >
                              <Pencil aria-hidden className="size-5" />
                              수정
                            </button>
                            {year.readOnly && course.rememberEnabled && (
                              <button type="button" disabled={busy || !hydrated} onClick={() => setRememberOff(course)} className={BTN} aria-label={`${courseLabel(course)} 자동 로그인 끄기`}>
                                <Lock aria-hidden className="size-5" />
                                자동 로그인 끄기
                              </button>
                            )}
                            <Link href={`/admin/courses/${course.id}/ai/settings`} aria-label={`${courseLabel(course)} AI 설정·기록`} className={BTN}>
                              <Bot aria-hidden className="size-5" />
                              AI
                            </Link>
                          </div>
                        </td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
            {isOwner && <SchoolClosuresPanel year={year} />}
          </section>
        );
      })}

      {isOwner && (
        <section aria-labelledby="new-year-heading" className={`${CARD} mt-8`}>
          <h2 id="new-year-heading" className="text-xl font-semibold">
            학년도 만들기 (관리 교사)
          </h2>
          <form onSubmit={createYear} className="mt-3 flex flex-wrap items-end gap-3">
            <fieldset disabled={!hydrated} className="contents">
              <label className="flex flex-col gap-1">
                <span className={LABEL}>학년도</span>
                <SteadyInput type="number" inputMode="numeric" min={2000} max={2100} required value={newYear.year} onChange={(year) => setNewYear({ ...newYear, year })} className={`${INPUT} w-28`} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>시작일</span>
                <input type="date" required value={newYear.startsOn} onChange={(e) => setNewYear({ ...newYear, startsOn: e.target.value })} className={INPUT} />
              </label>
              <label className="flex flex-col gap-1">
                <span className={LABEL}>종료일</span>
                <input type="date" required value={newYear.endsOn} onChange={(e) => setNewYear({ ...newYear, endsOn: e.target.value })} className={INPUT} />
              </label>
              <button type="submit" disabled={busy} className={BTN_PRIMARY}>
                학년도 만들기
              </button>
            </fieldset>
          </form>
        </section>
      )}

      <ConfirmDialog
        open={readOnlyChange !== null}
        title={readOnlyChange?.readOnly ? `${readOnlyChange.year.year}학년도를 읽기 전용으로 바꿀까요?` : `${readOnlyChange?.year.year}학년도의 읽기 전용을 풀까요?`}
        confirmLabel={readOnlyChange?.readOnly ? "읽기 전용으로 바꾸기" : "읽기 전용 풀기"}
        danger={readOnlyChange?.readOnly}
        pending={busy}
        onConfirm={() => readOnlyChange && void setReadOnly(readOnlyChange.year, readOnlyChange.readOnly)}
        onCancel={() => setReadOnlyChange(null)}
      >
        {readOnlyChange?.readOnly ? (
          <p>이 학년도의 모든 교사의 강좌에서 강좌 생성·이름 변경·명단 반영·학생 이동을 할 수 없게 됩니다. 비활성화, 코드 재발급, 자동 로그인 끄기는 계속 할 수 있습니다.</p>
        ) : (
          <p>이 학년도의 모든 교사의 강좌에서 강좌 생성·이름 변경·명단 반영·학생 이동을 다시 할 수 있게 됩니다.</p>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={deletingYear !== null}
        title={deletingYear ? `${deletingYear.year}학년도를 지울까요?` : ""}
        confirmLabel="학년도 지우기"
        danger
        pending={busy}
        onConfirm={() => deletingYear && void deleteYear(deletingYear)}
        onCancel={() => setDeletingYear(null)}
      >
        <p>강좌와 휴업일이 하나도 없는 학년도만 지울 수 있습니다. 다른 교사의 강좌가 있어도 지워지지 않습니다. 지우면 되돌릴 수 없습니다.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={rememberOff !== null}
        title={rememberOff ? `${courseLabel(rememberOff)}의 자동 로그인을 끌까요?` : ""}
        confirmLabel="자동 로그인 끄기"
        danger
        pending={busy}
        onConfirm={() => rememberOff && void turnOffRemember(rememberOff)}
        onCancel={() => setRememberOff(null)}
      >
        <p>이 강좌 학생들의 저장된 자동 로그인이 모두 폐기됩니다. 이미 열린 화면은 유지되고, 다음 접속부터 개별 코드를 다시 입력해야 합니다. 다시 켜도 폐기된 자동 로그인은 돌아오지 않습니다. 읽기 전용 학년도에서는 다시 켤 수 없고, 학년도의 읽기 전용을 풀면 켤 수 있습니다.</p>
      </ConfirmDialog>
    </>
  );
}
