import type { MaterialCategory, MaterialFileKind } from "@/generated/prisma/enums";

// 자료 첨부 종류의 화면 표기. 서버·클라이언트 컴포넌트가 함께 쓴다(자료 편집기, 공유 라이브러리 미리보기).
export const KIND_LABELS: Record<MaterialFileKind, string> = {
  pdf: "PDF",
  hwp: "한글(hwp)",
  docx: "워드(docx)",
  xlsx: "엑셀(xlsx)",
  video_link: "영상 링크",
  gdoc_link: "구글 문서 링크",
  video: "영상",
  other: "기타",
};

// 글의 분류(ADR 0026). 배열 순서가 화면의 하위 탭 순서이고 첫 항목이 기본 탭이다.
export const MATERIAL_CATEGORIES = ["video", "document"] as const satisfies readonly MaterialCategory[];
export const CATEGORY_LABELS: Record<MaterialCategory, string> = { video: "영상자료", document: "문서자료" };

export const isMaterialCategory = (value: unknown): value is MaterialCategory => (MATERIAL_CATEGORIES as readonly unknown[]).includes(value);

/** 주소의 `?tab=` 값이 가리키는 탭. 없거나 모르는 값(여러 번 온 값 포함)이면 기본 탭이다. */
export const materialTab = (value: unknown): MaterialCategory => (isMaterialCategory(value) ? value : MATERIAL_CATEGORIES[0]);
