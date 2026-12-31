"use client";

import { MathLine } from "@/components/ai/math-text";
import { FileText, Link2 } from "lucide-react";
import Link from "next/link";
import { RenderedHtml } from "@/components/problems/rendered-html";
import { DIFFICULTY_LABEL } from "@/lib/difficulty";
import { formatSeoulDateTime } from "@/lib/format";
import { CATEGORY_LABELS, KIND_LABELS } from "@/lib/material-kinds";
import type { LibraryMaterialDetail } from "@/modules/materials/library";
import type { LibraryUnitDetail } from "@/modules/problems/library";
import type { LibraryTemplateDetail } from "@/modules/sheets/library";
import { LibraryCopyForm, type CopyTarget } from "./library-copy";
import { BTN, CARD, TD, TH } from "./ui";

// 공유 라이브러리 미리보기(이슈 #55, ADR 0014): 다른 교사의 자료·소단원을 읽기만 하고 "내 강좌로 복사"한다. 수정·삭제 버튼은 없다(원본은 소유 교사만).
// 서버가 렌더·정화한 HTML만 RenderedHtml로 보여 준다. 학생 관련 값(응답 수 등)은 이 화면에 없다.

function Back({ kind }: { kind: "materials" | "units" | "templates" }) {
  return (
    <p className="text-fg-muted">
      <Link href={`/admin/library?kind=${kind}`} className="inline-flex min-h-touch items-center text-accent underline">
        라이브러리로 돌아가기
      </Link>
    </p>
  );
}

function Origin({ detail }: { detail: { ownerEmail: string; courseLabel: string; updatedAt: string | null } }) {
  return (
    <p className="mt-1 text-fg-muted">
      {detail.ownerEmail} · {detail.courseLabel}
      {detail.updatedAt && ` · 수정 ${formatSeoulDateTime(detail.updatedAt)}`}
    </p>
  );
}

export function LibraryMaterialView({ material, courses }: { material: LibraryMaterialDetail; courses: CopyTarget[] }) {
  return (
    <>
      <Back kind="materials" />
      <h1 className="mt-1 text-2xl font-semibold">{material.title}</h1>
      <Origin detail={material} />
      <p className="mt-1 text-fg-muted">분류 {CATEGORY_LABELS[material.category]}</p>

      <section aria-labelledby="copy-heading" className={`${CARD} mt-6`}>
        <h2 id="copy-heading" className="text-xl font-semibold">
          내 강좌로 복사
        </h2>
        <p className="mt-1 text-fg-muted">글과 첨부를 분류 그대로 복사합니다. 파일은 새로 올리지 않고 같은 파일을 함께 씁니다. 사본은 미공개로 시작합니다.</p>
        <div className="mt-3">
          <LibraryCopyForm kind="material" id={material.id} courses={courses} name="자료" />
        </div>
      </section>

      <section aria-labelledby="body-heading" className="mt-6">
        <h2 id="body-heading" className="text-xl font-semibold">
          본문
        </h2>
        {material.bodyHtml === "" ? <p className="mt-2 text-fg-muted">본문이 없습니다.</p> : <RenderedHtml html={material.bodyHtml} data-testid="library-body" className="mt-2" />}
      </section>

      <section aria-labelledby="files-heading" className="mt-6">
        <h2 id="files-heading" className="text-xl font-semibold">
          첨부
        </h2>
        {material.files.length === 0 && <p className="mt-2 text-fg-muted">첨부가 없습니다.</p>}
        <ul className="mt-2 flex flex-col gap-2" aria-label="첨부 목록">
          {material.files.map((file) => (
            <li key={file.id} data-testid="library-file" className="flex flex-wrap items-center gap-2 rounded border border-line bg-bg p-3">
              {file.link ? <Link2 aria-hidden className="size-5" /> : <FileText aria-hidden className="size-5" />}
              <span className="text-head text-fg-muted">{KIND_LABELS[file.kind]}</span>
              <span className="min-w-0 flex-1 font-semibold">{file.title}</span>
              {file.blob && (
                <a href={`/api/admin/files/${file.id}`} target="_blank" rel="noopener noreferrer" className={BTN}>
                  열어 보기
                </a>
              )}
              {file.link && (
                <a href={file.link.url} target="_blank" rel="noopener noreferrer" className={BTN}>
                  링크 열기
                </a>
              )}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

export function LibraryUnitView({ unit, courses }: { unit: LibraryUnitDetail; courses: CopyTarget[] }) {
  return (
    <>
      <Back kind="units" />
      <h1 className="mt-1 text-2xl font-semibold">
        {unit.section} {unit.title}
      </h1>
      <Origin detail={unit} />
      <p className="mt-1 text-fg-muted">
        {unit.chapter} · 문항 {unit.problems.length}개
      </p>

      <section aria-labelledby="copy-heading" className={`${CARD} mt-6`}>
        <h2 id="copy-heading" className="text-xl font-semibold">
          소단원 전체를 내 강좌로 복사
        </h2>
        <p className="mt-1 text-fg-muted">문항을 모두 복사합니다. 그림 파일은 새로 올리지 않고 같은 파일을 함께 씁니다. 문항은 미공개로, 해설 공개는 꺼진 채로 시작합니다.</p>
        <div className="mt-3">
          <LibraryCopyForm kind="unit" id={unit.id} courses={courses} name="소단원" />
        </div>
      </section>

      <section aria-labelledby="problems-heading" className="mt-6">
        <h2 id="problems-heading" className="text-xl font-semibold">
          문항
        </h2>
        {unit.problems.length === 0 && <p className="mt-2 text-fg-muted">문항이 없습니다.</p>}
        <ol className="mt-2 flex flex-col gap-4">
          {unit.problems.map((problem) => {
            const label = `${DIFFICULTY_LABEL[problem.difficulty]} ${problem.sort}번`;
            return (
              <li key={problem.id} data-testid="library-problem" className={CARD}>
                <h3 className="text-lg font-semibold">{label}</h3>
                <RenderedHtml html={problem.bodyHtml} className="mt-2" />
                {problem.answerHtml !== "" && (
                  <details className="mt-3">
                    <summary className="inline-flex min-h-touch cursor-pointer items-center text-accent underline">정답 보기</summary>
                    <RenderedHtml html={problem.answerHtml} className="mt-2" />
                  </details>
                )}
                {problem.solutionHtml !== "" && (
                  <details className="mt-1">
                    <summary className="inline-flex min-h-touch cursor-pointer items-center text-accent underline">해설 보기</summary>
                    <RenderedHtml html={problem.solutionHtml} className="mt-2" />
                  </details>
                )}
                <details className="mt-1">
                  <summary className="inline-flex min-h-touch cursor-pointer items-center text-accent underline">{label}만 내 소단원으로 복사</summary>
                  <div className="mt-2">
                    <LibraryCopyForm kind="problem" id={problem.id} courses={courses} name={label} />
                  </div>
                </details>
              </li>
            );
          })}
        </ol>
      </section>
    </>
  );
}

const TYPE_LABEL: Record<LibraryTemplateDetail["columns"][number]["type"], string> = {
  text: "한 줄 글",
  long_text: "긴 글",
  number: "숫자",
  date: "날짜",
  select: "선택",
  checkbox: "체크",
  image: "사진",
  problem_ref: "연습문제",
};

export function LibraryTemplateView({ template, courses }: { template: LibraryTemplateDetail; courses: CopyTarget[] }) {
  return (
    <>
      <Back kind="templates" />
      <h1 className="mt-1 text-2xl font-semibold">{template.title}</h1>
      <Origin detail={template} />
      <p className="mt-1 text-fg-muted">
        {template.mode === "assessment" ? "수행평가" : "포트폴리오"} · {template.rowMode === "fixed" ? `고정 ${template.rowCount}행` : "가변 행(학생이 늘림)"}
      </p>

      <section aria-labelledby="copy-heading" className={`${CARD} mt-6`}>
        <h2 id="copy-heading" className="text-xl font-semibold">
          내 강좌로 복사
        </h2>
        <p className="mt-1 text-fg-muted">
          열 구성만 복사합니다(학생 기록·메모·첨부는 복사하지 않습니다). 미리 지정한 문항은 내 강좌의 소단원에 비공개 사본으로 함께 복사되고, 그림 파일은 새로 올리지 않고 같은 파일을 함께 씁니다. 템플릿은 비공개로 시작하고 복사하면 편집기가 열립니다.
        </p>
        <div className="mt-3">
          <LibraryCopyForm kind="template" id={template.id} courses={courses} name="템플릿" />
        </div>
      </section>

      <section aria-labelledby="columns-heading" className="mt-6">
        <h2 id="columns-heading" className="text-xl font-semibold">
          열
        </h2>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full border-collapse text-cell">
            <caption className="sr-only">템플릿의 열</caption>
            <thead>
              <tr>
                <th scope="col" className={TH}>이름</th>
                <th scope="col" className={TH}>유형</th>
                <th scope="col" className={TH}>비고</th>
              </tr>
            </thead>
            <tbody>
              {template.columns.map((column) => (
                <tr key={column.key} data-testid="library-column">
                  <td className={`${TD} font-semibold`}>{column.label}</td>
                  <td className={TD}>{TYPE_LABEL[column.type]}</td>
                  <td className={TD}>{[column.teacherOnly ? "교사 전용" : null, column.required ? "필수" : null].filter(Boolean).join(" · ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="presets-heading" className="mt-6">
        <h2 id="presets-heading" className="text-xl font-semibold">
          미리 지정한 문항
        </h2>
        {template.presets.length === 0 && <p className="mt-2 text-fg-muted">행마다 미리 지정한 문항이 없습니다(학생이 문항을 고릅니다).</p>}
        <ol className="mt-2 flex flex-col gap-2" aria-label="지정 문항 목록">
          {template.presets.map((preset) => (
            <li key={`${preset.key}-${preset.row}`} data-testid="library-preset" className="rounded border border-line bg-bg p-3">
              <span className="text-fg-muted">
                {preset.row}번째 행 · {preset.column}
              </span>
              <span className="block overflow-hidden">
                <MathLine text={preset.summary ?? "삭제된 문항"} />
              </span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
