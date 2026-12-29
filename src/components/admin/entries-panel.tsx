"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type MouseEvent } from "react";
import { GuardedLink } from "@/components/shell/guarded-link";
import { deleteRequest, getJson, postJson, putJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import type { EntryListItem, TeacherEntry } from "@/modules/sheets/teacher-entries";
import { ExtensionCell } from "./extension-cell";
import { extensionSavedText } from "./past-input";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./students-panel";
import { BTN, BTN_PRIMARY, CARD, SELECT, TD, TH } from "./ui";

// 템플릿별 학생 기록 목록(이슈 111, ADR 0022 2절 '이슈 111' 판단): 현재 명단 + 엔트리 기준으로 다른 강좌로 이동한·비활성 학생의 기록.
// 엔트리가 없는 학생은 '기록하기'로 빈 기록을 만들어 점수·의견·메모를 적어 둘 수 있다. 목록은 서버가 읽은 그대로이고 열고 닫을 때 새로 읽는다.
// 내보내기(이슈 112): 옵션을 고르면 내려받기 링크의 쿼리가 바뀐다. 링크는 서버가 파일로 답하는 GET이고 읽기 전용 학년도에서도 쓸 수 있다.

type Props = {
  course: CourseHeader;
  template: { id: string; title: string; mode: "assessment" | "portfolio"; observation: boolean; published: boolean; archivedAt: string | null; readOnly: boolean; dueAt: string | null };
  entries: EntryListItem[];
  /** 학생이 올린 사진 수(0이면 zip 버튼을 잠근다) */
  photoCount: number;
};

export function EntriesPanel({ course, template, entries, photoCount }: Props) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [layout, setLayout] = useState<"single" | "perStudent">("single");
  const [teacherColumns, setTeacherColumns] = useState(true);
  const [hidden, setHidden] = useState(false);
  const base = `/admin/courses/${course.id}/templates/${template.id}/entries`;
  const exportBase = `/api/admin/courses/${course.id}/templates/${template.id}`;
  const pass = useRef(false);
  const checkAndDownload = async (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    event.preventDefault();
    const link = event.currentTarget;
    setMessage(null);
    const res = await getJson(`${href}${href.includes("?") ? "&" : "?"}check=1`);
    if (!res.ok) return setMessage({ kind: "error", text: res.message ?? (res.status === 401 ? "로그인이 풀렸습니다. 다시 로그인해 주세요." : "내보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.") });
    pass.current = true;
    link.click(); // 확인을 통과했으니 이 링크의 원래 동작(내려받기)을 한 번 더 한다
  };
  const xlsxHref = `${exportBase}/export.xlsx?layout=${layout}&teacherColumns=${teacherColumns ? 1 : 0}&hidden=${hidden ? 1 : 0}`;
  const imagesHref = `${exportBase}/export-images.zip?hidden=${hidden ? 1 : 0}`;
  const counts = {
    submitted: entries.filter((e) => e.status === "submitted").length,
    graded: entries.filter((e) => e.status === "graded").length,
    draft: entries.filter((e) => e.status === "draft").length,
    // 상태가 empty인 학생(엔트리가 없거나 교사가 만든 빈 엔트리): 일반 표는 '미작성', 관찰기록 표는 '기록 없음'
    none: entries.filter((e) => e.status === "empty").length,
  };

  const changeExtension = async (e: EntryListItem, until: string | null) => {
    const url = `/api/admin/courses/${course.id}/templates/${template.id}/extensions/${e.studentId}`;
    setBusy(e.studentId);
    const res = until === null ? await deleteRequest(url) : await putJson(url, { until });
    setBusy(null);
    if (!res.ok) return setMessage({ kind: "error", text: res.message ?? "연장을 바꾸지 못했습니다. 다시 시도해 주세요." });
    setMessage({ kind: "ok", text: extensionSavedText(e.number, until) });
    router.refresh();
  };

  const start = async (e: EntryListItem) => {
    setBusy(e.studentId);
    const res = await postJson<{ entry: TeacherEntry }>(`/api/admin/courses/${course.id}/templates/${template.id}/entries`, { studentId: e.studentId });
    // 이미 만들어져 있었다면(다른 탭) 그 기록을 연다
    const id = res.ok ? res.data.entry.id : res.code === "entry_exists" ? (res.extra?.current as TeacherEntry | undefined)?.id : undefined;
    if (!id) {
      setBusy(null);
      return setMessage({ kind: "error", text: res.ok ? "기록을 열지 못했습니다." : (res.message ?? "기록을 만들지 못했습니다. 다시 시도해 주세요.") });
    }
    router.push(`${base}/${id}`);
  };

  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
          강좌 목록
        </GuardedLink>
        <span aria-hidden>/</span>
        <GuardedLink href={`/admin/courses/${course.id}/templates`} className="inline-flex min-h-touch items-center text-accent underline">
          {courseLabel(course)} 템플릿
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{template.title} 학생 기록</h1>
      <p className="mt-1 text-fg-muted" data-testid="entries-summary">
        {template.mode === "assessment" ? "수행평가" : "포트폴리오"}
        {template.observation ? "(관찰기록 표)" : ""} · {course.year}학년도 · 학생 {entries.length}명 · {template.observation ? `기록 완료 ${counts.graded}명 · 기록 중 ${counts.draft}명` : `제출 ${counts.submitted}명 · 채점 완료 ${counts.graded}명 · 임시저장 ${counts.draft}명`} · {template.observation ? "기록 없음" : "미작성"} {counts.none}명
      </p>
      {template.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 기록을 볼 수만 있고 새로 만들거나 채점할 수 없습니다.
        </p>
      )}
      {template.archivedAt && (
        <p role="status" className="mt-4 rounded border border-line bg-bg-subtle p-3">
          보관한 템플릿입니다. 학생 화면에서만 숨겨져 있고 기록·채점은 그대로 됩니다.
        </p>
      )}
      <PanelMessage message={message} />
      {template.dueAt && (
        <p className="mt-4 rounded border border-line bg-bg-subtle p-3" data-testid="extension-help">
          과제 마감 {formatSeoulDateTime(template.dueAt)}. 연장은 그 학생의 마감만 늦춥니다. 시간표가 닫혀 있으면 「지금 열기」가 따로 필요합니다. 지금 열기를 누르면 반 전체가 열리고, 그동안 반 전체의 AI 질문이 막힙니다.
        </p>
      )}

      <section aria-labelledby="export-heading" className={`${CARD} mt-6`} data-testid="export-section">
        <h2 id="export-heading" className="text-lg font-semibold">
          내보내기
        </h2>
        <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-3">
          <label className="flex items-center gap-2">
            배치
            <select value={layout} onChange={(e) => setLayout(e.target.value as "single" | "perStudent")} className={SELECT} data-testid="export-layout">
              <option value="single">한 시트에 모두</option>
              <option value="perStudent">학생별 시트</option>
            </select>
          </label>
          <label className="flex min-h-touch items-center gap-2">
            <input type="checkbox" checked={teacherColumns} onChange={(e) => setTeacherColumns(e.target.checked)} className="size-5" />
            교사 열·총점 포함
          </label>
          <label className="flex min-h-touch items-center gap-2">
            <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} className="size-5" />
            삭제한 열 포함
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-3">
          <GuardedLink href={`${base}/aggregate`} className={BTN} data-testid="open-aggregate">
            집계 보기
          </GuardedLink>
          <a href={xlsxHref} download className={BTN_PRIMARY} data-testid="export-xlsx" onClick={(e) => (pass.current ? (pass.current = false) : void checkAndDownload(e, xlsxHref))}>
            엑셀로 내보내기
          </a>
          {photoCount > 0 ? (
            <a href={imagesHref} download className={BTN} data-testid="export-images" onClick={(e) => (pass.current ? (pass.current = false) : void checkAndDownload(e, imagesHref))}>
              사진 원본 zip
            </a>
          ) : (
            <button type="button" disabled className={BTN} data-testid="export-images">
              사진 원본 zip
            </button>
          )}
        </div>
        <p className="mt-2 text-head font-normal text-fg-muted">
          학생 이름과 입력 내용이 담긴 파일입니다. 보관에 주의해 주세요. 사진 zip은 학생이 셀에 붙인 사진만 담고(엑셀의 사진 칸에 적힌 이름과 같습니다), 올린 사진이 없으면 zip 버튼이 잠깁니다.
        </p>
      </section>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell">
          <caption className="sr-only">{template.title} 학생별 기록</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>번호</th>
              <th scope="col" className={TH}>이름</th>
              <th scope="col" className={TH}>상태</th>
              <th scope="col" className={TH}>마지막 저장</th>
              <th scope="col" className={TH}>총점</th>
              {template.dueAt && <th scope="col" className={TH}>마감</th>}
              <th scope="col" className={TH}>작업</th>
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 && (
              <tr>
                <td colSpan={template.dueAt ? 7 : 6} className={`${TD} text-fg-muted`}>
                  학생이 없습니다. 명단을 먼저 만들어 주세요.
                </td>
              </tr>
            )}
            {entries.map((e) => (
              <tr key={e.studentId} data-testid="entry-row" data-status={e.entryId === null ? "none" : e.status}>
                <td className={TD}>{e.number}</td>
                <td className={TD}>
                  {e.name ?? "-"}
                  {e.movedAway && <span className="ml-2 rounded border border-line px-2 text-head font-normal text-fg-muted">다른 강좌로 이동</span>}
                  {e.inactive && <span className="ml-2 rounded border border-line px-2 text-head font-normal text-fg-muted">비활성</span>}
                </td>
                <td className={TD} data-testid="entry-label">
                  {e.label}
                </td>
                <td className={TD}>{formatSeoulDateTime(e.lastSavedAt)}</td>
                <td className={TD}>{e.score === null ? "-" : e.score}</td>
                {template.dueAt && (
                  <td className={TD}>
                    <ExtensionCell who={`${e.number}번 ${e.name ?? ""}`} templateDueAt={template.dueAt} dueAt={e.dueAt} extendedUntil={e.extendedUntil} disabled={template.readOnly || !hydrated || busy !== null} onChange={(until) => void changeExtension(e, until)} />
                  </td>
                )}
                <td className={TD}>
                  {e.entryId !== null ? (
                    <GuardedLink href={`${base}/${e.entryId}`} className={BTN} aria-label={`${e.number}번 ${e.name ?? ""} 기록 열기`}>
                      열기
                    </GuardedLink>
                  ) : (
                    <button type="button" disabled={template.readOnly || !hydrated || busy !== null} onClick={() => void start(e)} className={BTN_PRIMARY} aria-label={`${e.number}번 ${e.name ?? ""} 기록하기`}>
                      기록하기
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-head font-normal text-fg-muted">
        마감 뒤 제출하지 않은 임시저장본도 {template.observation ? "기록 중" : "'미제출(임시저장)'"}으로 함께 보입니다. 학생이 다른 강좌로 이동해도 이 템플릿에 남은 기록은 여기서 그대로 볼 수 있습니다.
      </p>
    </>
  );
}
