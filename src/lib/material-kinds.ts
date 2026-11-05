import type { MaterialFileKind } from "@/generated/prisma/enums";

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
