"use client";

import { ImagePlus, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { createRef, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { SteadyTextarea } from "@/components/steady-textarea";
import { patchJson, postBytes, postJson } from "@/lib/api-client";
import { DIFFICULTIES, DIFFICULTY_LABEL } from "@/lib/difficulty";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import { GuardedLink } from "@/components/shell/guarded-link";
import { RenderedHtml } from "@/components/problems/rendered-html";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import type { ProblemPreview, TeacherProblemView } from "@/modules/problems/problems";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./units-panel";
import { BTN, BTN_PRIMARY, CARD, INPUT, SELECT, LABEL } from "./ui";

// 문항 편집기(이슈 #52, ADR 0018 2·7절). 마크다운 세 칸(본문·정답·해설)과 미리보기.
// 미리보기는 클라이언트가 렌더하지 않는다: 입력이 멈추면 서버의 preview 경로가 저장과 같은 렌더러로 렌더한 HTML을 받아 RenderedHtml로 보여 준다.
// 그림은 업로드 버튼과 붙여넣기(클립보드 이미지)로 올리고, 응답의 마크다운(`![그림](blob:<id>)`)을 커서 자리에 넣는다.
// 저장하지 않은 변경이 있으면 이탈 경고(beforeunload + 앱 안 링크)를 켠다.

type Field = "bodyMd" | "answerMd" | "solutionMd";
type Markdown = Record<Field, string>;
type Snapshot = { difficulty: ProblemDifficulty; published: boolean; md: Markdown };
/** 미리보기에 그려진 글(source)과 그 결과. error가 있으면 html은 직전 성공 결과다. */
type Shown = { source: string; html: ProblemPreview; error: string | null };

const FIELDS: { key: Field; html: keyof ProblemPreview; label: string; rows: number; hint: string }[] = [
  { key: "bodyMd", html: "bodyHtml", label: "문항 본문", rows: 10, hint: "수식은 $x^2$ (한 줄) 또는 $$ … $$ (가운데 정렬)로 씁니다." },
  { key: "answerMd", html: "answerHtml", label: "정답", rows: 3, hint: "학생이 확인을 누르면 보입니다." },
  { key: "solutionMd", html: "solutionHtml", label: "해설", rows: 6, hint: "소단원의 난이도별 해설 공개를 켠 경우에만 학생에게 보입니다." },
];
const EMPTY_HTML: ProblemPreview = { bodyHtml: "", answerHtml: "", solutionHtml: "" };
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
/** 입력이 멈추고 이만큼(ms) 지나면 미리보기를 요청한다 */
const PREVIEW_DELAY_MS = 400;
const PREVIEW_UNAVAILABLE = "미리보기를 잠시 쓸 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
const LEAVE_MESSAGE = "저장하지 않은 변경이 있습니다. 떠날까요?";

const keyOf = (md: Markdown) => JSON.stringify([md.bodyMd, md.answerMd, md.solutionMd]);
/** 업로드 서비스는 이름의 확장자로 형식을 가린다. 클립보드 그림은 이름이 없거나 확장자가 없을 수 있어 형식에서 정한다. */
const uploadName = (file: File) => (/\.(png|jpe?g|webp)$/i.test(file.name) ? file.name : `붙여넣은 그림.${EXTENSION[file.type]}`);

type Props = {
  course: CourseHeader;
  unit: { id: string; label: string };
  /** null이면 새 문항 */
  problem: TeacherProblemView | null;
  initialDifficulty: ProblemDifficulty;
};

export function ProblemEditor({ course, unit, problem, initialDifficulty }: Props) {
  const router = useRouter();
  const hydrated = useHydrated(); // 입력과 버튼은 하이드레이션이 끝나야 쓸 수 있다(이슈 #24)
  const [saved, setSaved] = useState<Snapshot>(() => ({
    difficulty: problem?.difficulty ?? initialDifficulty,
    published: problem?.published ?? false,
    md: { bodyMd: problem?.bodyMd ?? "", answerMd: problem?.answerMd ?? "", solutionMd: problem?.solutionMd ?? "" },
  }));
  const [difficulty, setDifficulty] = useState(saved.difficulty);
  const [published, setPublished] = useState(saved.published);
  const [md, setMd] = useState(saved.md);
  const [shown, setShown] = useState<Shown>(() => ({
    source: keyOf(saved.md),
    html: problem ? { bodyHtml: problem.bodyHtml, answerHtml: problem.answerHtml, solutionHtml: problem.solutionHtml } : EMPTY_HTML,
    error: null,
  }));
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewAbort = useRef<AbortController | null>(null);
  /** 서버가 Retry-After로 기다리라고 한 시각(ms). 그 전에는 미리보기를 다시 보내지 않는다. */
  const previewNotBefore = useRef(0);
  const [uploading, setUploading] = useState(0);
  // 칸마다 늘 같은 ref여야 SteadyTextarea가 다시 그려지지 않는다
  const [textareas] = useState<Record<Field, RefObject<HTMLTextAreaElement | null>>>(() => ({ bodyMd: createRef(), answerMd: createRef(), solutionMd: createRef() }));
  const fileInputs = useRef<Partial<Record<Field, HTMLInputElement | null>>>({});

  const courseApi = `/api/admin/courses/${course.id}`;
  const unitPage = `/admin/courses/${course.id}/units/${unit.id}`;
  const locked = course.readOnly || !hydrated;
  const mdKey = keyOf(md);
  const dirty = difficulty !== saved.difficulty || published !== saved.published || mdKey !== keyOf(saved.md);
  const previewStale = mdKey !== shown.source;
  useLeaveGuard(dirty ? LEAVE_MESSAGE : null);

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });

  // 미리보기: 입력이 멈춘 뒤 서버에 렌더를 요청한다. 한 번에 한 요청만 보낸다(single-flight): 진행 중이면 새 요청을 보내지 않고,
  // 끝나면 그 사이 바뀐 최신 글로 다시 한 번만 보낸다(서버 렌더는 오래 걸릴 수 있어 버려질 요청까지 끝까지 렌더하게 하지 않는다, ADR 0018 이력 #52).
  // 서버가 429(이미 처리 중, 예: 다른 탭)나 503(렌더 대기열이 가득 참)을 주면 오류로 보이지 않고, 응답의 Retry-After만큼 기다린 뒤 같은 방식으로 다시 시도한다.
  useEffect(() => {
    if (!hydrated || previewBusy || mdKey === shown.source) return;
    const timer = setTimeout(async () => {
      const [bodyMd, answerMd, solutionMd] = JSON.parse(mdKey) as string[];
      const controller = new AbortController();
      previewAbort.current = controller;
      setPreviewBusy(true);
      const result = await postJson<ProblemPreview>(`${courseApi}/problems/preview`, { bodyMd, answerMd, solutionMd }, controller.signal);
      if (controller.signal.aborted) return; // 화면을 떠났다
      setPreviewBusy(false);
      // 조용히 다시 시도하는 것은 "이미 처리 중"(429)과 "렌더 대기열이 가득 참"(503 render_busy)뿐이다. 그 밖의 503(render_unavailable: 렌더 worker를 쓸 수 없음)은 교사에게 알린다.
      if (!result.ok && (result.status === 429 || result.code === "render_busy")) {
        previewNotBefore.current = Date.now() + (result.retryAfter ?? 1) * 1000;
        return;
      }
      setShown((current) =>
        result.ok
          ? { source: mdKey, html: result.data, error: null }
          : {
              source: mdKey,
              html: current.html,
              error: result.code === "render_unavailable" ? PREVIEW_UNAVAILABLE : (result.message ?? "미리보기를 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요."),
            },
      );
    }, Math.max(PREVIEW_DELAY_MS, previewNotBefore.current - Date.now()));
    return () => clearTimeout(timer);
  }, [hydrated, previewBusy, mdKey, shown.source, courseApi]);
  useEffect(() => () => previewAbort.current?.abort(), []); // 화면을 떠나면 진행 중인 요청을 끊는다

  const insertAtCaret = (field: Field, text: string) => {
    const el = textareas[field].current;
    const value = el?.value ?? "";
    const at = Math.min(el?.selectionEnd ?? value.length, value.length); // 선택해 둔 글은 남기고 그 뒤에 넣는다
    const caret = at + text.length;
    // 값이 화면에 반영된 뒤에 커서를 둔다(반영 전에 두면 커서가 글 끝으로 간다).
    flushSync(() => setMd((current) => ({ ...current, [field]: `${value.slice(0, at)}${text}${value.slice(at)}` })));
    if (!el) return;
    // 올리는 사이 다른 칸으로 옮겨 갔으면 초점을 뺏지 않는다(쓰던 글이 이 칸에 섞인다). 커서는 늘 둔다(두지 않으면 글 끝으로 밀린다).
    const active = document.activeElement;
    if (active === document.body || el.parentElement?.contains(active)) el.focus();
    el.setSelectionRange(caret, caret);
  };

  const upload = async (field: Field, file: File) => {
    if (!IMAGE_TYPES.includes(file.type)) return fail("png·jpg·webp 그림만 올릴 수 있습니다.");
    setUploading((n) => n + 1);
    const result = await postBytes<{ blobId: string; markdown: string }>(
      `${courseApi}/problem-images?name=${encodeURIComponent(uploadName(file))}`,
      await file.arrayBuffer(),
      "application/octet-stream",
    );
    setUploading((n) => n - 1);
    if (!result.ok) return fail(result.message ?? "그림을 올리지 못했습니다. 다시 시도해 주세요.");
    insertAtCaret(field, result.data.markdown);
    ok("그림을 넣었습니다. [그림] 자리에 설명을 적어 주세요.");
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    const sent: Snapshot = { difficulty, published, md };
    const payload = { difficulty, published, ...md };
    const result = problem
      ? await patchJson<{ problem: TeacherProblemView }>(`${courseApi}/units/${unit.id}/problems/${problem.id}`, payload)
      : await postJson<{ problem: TeacherProblemView }>(`${courseApi}/units/${unit.id}/problems`, payload);
    setBusy(false);
    if (!result.ok) return fail(result.message ?? "저장하지 못했습니다. 다시 시도해 주세요.");
    setSaved(sent);
    if (!problem) {
      router.push(unitPage); // 새 문항은 저장하면 소단원 목록으로(다음 문항을 이어서 추가하는 곳)
      return;
    }
    const { bodyHtml, answerHtml, solutionHtml } = result.data.problem;
    setShown({ source: keyOf(sent.md), html: { bodyHtml, answerHtml, solutionHtml }, error: null });
    ok("저장했습니다.");
  };

  const title = problem ? `${DIFFICULTY_LABEL[saved.difficulty]} 문항 수정` : "문항 추가";
  return (
    <>
      <p className="text-fg-muted">
        <GuardedLink href={unitPage} className="inline-flex min-h-touch items-center text-accent underline">
          {unit.label}
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{title}</h1>
      <p className="mt-1 text-fg-muted">{course.label}</p>

      {course.readOnly && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          읽기 전용 학년도입니다. 문항을 고칠 수 없습니다.
        </p>
      )}

      <PanelMessage message={message} />

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <form onSubmit={save} aria-label="문항 편집" className="flex min-w-0 flex-col gap-4">
          <fieldset disabled={locked || busy} className="contents">
            <div className="flex flex-wrap items-end gap-4">
              <label className="flex flex-col gap-1">
                <span className={LABEL}>난이도</span>
                <select value={difficulty} onChange={(e) => setDifficulty(e.target.value as ProblemDifficulty)} className={`${SELECT} w-28`}>
                  {DIFFICULTIES.map((d) => (
                    <option key={d} value={d}>
                      {DIFFICULTY_LABEL[d]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-h-touch items-center gap-3">
                <input type="checkbox" checked={published} onChange={(e) => setPublished(e.target.checked)} className="size-5" />
                학생에게 공개
              </label>
            </div>

            {FIELDS.map((field) => (
              <div
                key={field.key}
                className={`${CARD} flex flex-col gap-2`}
                onPaste={(event) => {
                  if (event.target !== textareas[field.key].current) return;
                  const image = Array.from(event.clipboardData.files).find((file) => file.type.startsWith("image/"));
                  if (!image) return; // 글자 붙여넣기는 그대로 둔다
                  event.preventDefault();
                  void upload(field.key, image);
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor={`field-${field.key}`} className="font-semibold">
                    {field.label}
                  </label>
                  <button type="button" onClick={() => fileInputs.current[field.key]?.click()} className={BTN} aria-label={`그림 올리기 (${field.label})`}>
                    <ImagePlus aria-hidden className="size-5" />
                    그림 올리기
                  </button>
                  <input
                    ref={(el) => {
                      fileInputs.current[field.key] = el;
                    }}
                    type="file"
                    accept={IMAGE_TYPES.join(",")}
                    hidden
                    aria-label={`그림 파일 (${field.label})`}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = ""; // 같은 파일을 다시 골라도 변경으로 잡히게
                      if (file) void upload(field.key, file);
                    }}
                  />
                </div>
                <SteadyTextarea
                  id={`field-${field.key}`}
                  ref={textareas[field.key]}
                  rows={field.rows}
                  value={md[field.key]}
                  spellCheck={false}
                  onChange={(text) => setMd((current) => ({ ...current, [field.key]: text }))}
                  className={`${INPUT} w-full resize-y py-2 font-mono text-cell`}
                />
                <p className="text-head font-normal text-fg-muted">{field.hint} 그림은 붙여넣어도 됩니다.</p>
              </div>
            ))}

            <div className="flex flex-wrap items-center gap-3">
              <button type="submit" disabled={!dirty || uploading > 0 || md.bodyMd.trim() === ""} className={BTN_PRIMARY}>
                <Save aria-hidden className="size-5" />
                저장
              </button>
              <span className="text-fg-muted" role="status">
                {uploading > 0 ? "그림을 올리는 중…" : dirty ? "저장하지 않은 변경이 있습니다." : ""}
              </span>
            </div>
          </fieldset>
        </form>

        <section aria-labelledby="preview-heading" aria-busy={previewStale} className="min-w-0 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:self-start lg:overflow-y-auto">
          <h2 id="preview-heading" className="text-xl font-semibold">
            미리보기
          </h2>
          <p className="mt-1 text-fg-muted">서버가 학생 화면과 같은 방식으로 렌더한 결과입니다.{previewStale && " 갱신하는 중…"}</p>
          {shown.error && (
            <p role="alert" data-testid="preview-error" className="mt-3 rounded border border-danger p-3 text-danger">
              {shown.error}
            </p>
          )}
          <div className={`mt-3 flex flex-col gap-4 ${shown.error || previewStale ? "opacity-60" : ""}`}>
            {FIELDS.map((field) => (
              <div key={field.key} className={CARD}>
                <h3 className="text-head text-fg-muted">{field.label}</h3>
                {shown.html[field.html] === "" ? (
                  <p className="mt-2 text-fg-muted">(비어 있음)</p>
                ) : (
                  <RenderedHtml html={shown.html[field.html]} data-testid={`preview-${field.key.replace("Md", "")}`} className="mt-2" />
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
