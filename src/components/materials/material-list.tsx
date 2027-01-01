"use client";

import { Paperclip, Pin } from "lucide-react";
import Link from "next/link";
import { useWide } from "@/components/shell/wide";
import { formatSeoulDateTime } from "@/lib/format";
import { CATEGORY_LABELS, MATERIAL_CATEGORIES } from "@/lib/material-kinds";
import type { StudentMaterialSummary } from "@/modules/materials/service";

// 학생 수업자료의 목록 칸(ADR 0040 6절, ADR 0026): 영상자료·문서자료 전환과 그 분류의 글.

type Props = {
  courseId: string;
  tab: StudentMaterialSummary["category"];
  /** 내 강좌의 공개된 글 전부(listPublishedMaterials) */
  published: StudentMaterialSummary[];
  selectedId?: string;
  /** 고르지 않고 들어와 첫 글을 보이는 중(목록 화면). 한 칸에서는 내용이 안 보이므로 고른 줄이 아니다. */
  auto?: boolean;
};

export function MaterialList({ courseId, tab, published, selectedId, auto = false }: Props) {
  const wide = useWide();
  const materials = published.filter((material) => material.category === tab);
  // 탭이 비었을 때 글이 있는 다른 탭(공개 글만 센다)
  const other = MATERIAL_CATEGORIES.find((category) => category !== tab)!;
  const otherCount = published.length - materials.length;
  const Title = auto ? "h1" : "p"; // 글 화면의 h1은 글 제목이다

  return (
    <>
      <Title className="text-2xl font-semibold" aria-hidden={auto ? undefined : true}>
        수업자료
      </Title>
      <nav aria-label="자료 분류" className="mt-4 flex flex-wrap gap-2">
        {MATERIAL_CATEGORIES.map((category) => (
          <Link
            key={category}
            href={`/courses/${courseId}/materials?tab=${category}`}
            aria-current={category === tab ? "page" : undefined}
            className={`inline-flex min-h-touch items-center rounded border px-4 focus-visible:-outline-offset-2 ${category === tab ? "border-accent bg-accent-soft font-semibold" : "border-line-strong bg-bg hover:bg-accent-soft"}`}
          >
            {CATEGORY_LABELS[category]}
          </Link>
        ))}
      </nav>
      {materials.length === 0 ? (
        <div className="mt-6">
          <p className="text-fg-muted">아직 올라온 {CATEGORY_LABELS[tab]}가 없습니다.</p>
          {otherCount > 0 && (
            <Link href={`/courses/${courseId}/materials?tab=${other}`} className="inline-flex min-h-touch items-center text-accent underline">
              {CATEGORY_LABELS[other]} {otherCount}개 보기
            </Link>
          )}
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-line border-y border-line" aria-label={`${CATEGORY_LABELS[tab]} 목록`}>
          {materials.map((material) => {
            const selected = material.id === selectedId;
            return (
              <li key={material.id}>
                <Link
                  href={`/courses/${courseId}/materials/${material.id}`}
                  data-testid="material-item"
                  data-selected={selected || undefined}
                  aria-current={selected && (!auto || wide) ? (auto ? "true" : "page") : undefined}
                  className={`flex min-h-touch flex-col gap-1 px-3 py-2 hover:bg-accent-soft focus-visible:-outline-offset-2 ${selected ? "lg:bg-accent-soft" : ""}`}
                >
                  <span className="flex items-center gap-2 font-semibold">
                    {material.pinned && <Pin aria-label="고정된 글" className="size-4 shrink-0 text-accent" />}
                    <span className="min-w-0 break-words">{material.title}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-head font-normal text-fg-muted">
                    <span>{formatSeoulDateTime(material.updatedAt)}</span>
                    {material.fileCount > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Paperclip aria-hidden className="size-4" />
                        첨부 {material.fileCount}개
                      </span>
                    )}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
