// 시드의 시트 템플릿 문서(관문 시나리오 3종 + 관찰기록 표 1종). 문서는 서비스(createTemplate)의 schema 검증을 그대로 통과해야 한다.
// 수행평가 고정행의 problem_ref 열은 행마다 지정 문항(사용자 결정 T)을 받아 만든다: 문항 id는 시드 문항에서 고른다.
import type { TemplateSchema } from "@/modules/sheets/types";

export type SeedTemplateKey = "assessment" | "portfolio" | "images" | "observation";

export const TEMPLATE_TITLES: Record<SeedTemplateKey, string> = {
  assessment: "수행평가 1: 이차함수 풀이 (고정 행)",
  portfolio: "포트폴리오: 수학 학습 일지 (가변 행)",
  images: "이미지 제출: 풀이 사진 (고정 행)",
  observation: "관찰 기록: 수업 참여 (교사 전용)",
};

export const ASSESSMENT_ROWS = 5;
export const IMAGES_ROWS = 2;

/** 수행평가 고정 행: 행마다 문항을 지정(r1…r5)하고 학생은 풀이와 결과를 쓴다. 점수·의견은 교사 전용 열이다. */
export function assessmentSchema(problemIds: string[]): TemplateSchema {
  if (problemIds.length < ASSESSMENT_ROWS) throw new Error(`수행평가 템플릿에 지정할 문항이 ${ASSESSMENT_ROWS}개 필요합니다(받은 수 ${problemIds.length}).`);
  const presets = Object.fromEntries(problemIds.slice(0, ASSESSMENT_ROWS).map((id, i) => [`r${i + 1}`, id]));
  return {
    version: 1,
    mode: "assessment",
    layout: "rows",
    rowMode: "fixed",
    rowCount: ASSESSMENT_ROWS,
    columns: [
      { key: "problem", label: "문항", type: "problem_ref", presets, width: 240 },
      { key: "solution", label: "풀이", type: "long_text", required: true, width: 320 },
      { key: "result", label: "결과", type: "select", options: ["맞음", "틀림", "모르겠음"], required: true },
      { key: "score", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
      { key: "feedback", label: "의견", type: "long_text", teacherOnly: true },
    ],
    export: { sheetName: "수행평가1", includeTeacherColumns: true },
  };
}

/** 포트폴리오 가변 행: 학생이 일지를 한 줄씩 쌓는다(제출 없음). 교사 의견은 교사 전용 열이다. */
export const PORTFOLIO_SCHEMA: TemplateSchema = {
  version: 1,
  mode: "portfolio",
  layout: "rows",
  rowMode: "growable",
  columns: [
    { key: "day", label: "날짜", type: "date" },
    { key: "activity", label: "활동", type: "text", width: 200 },
    { key: "reflection", label: "느낀 점", type: "long_text", width: 320 },
    { key: "photo", label: "사진", type: "image", maxCount: 2 },
    { key: "comment", label: "교사 의견", type: "long_text", teacherOnly: true },
  ],
  export: { sheetName: "학습 일지", includeTeacherColumns: true },
};

/** 이미지 제출 고정 행: 행마다 풀이 사진을 1~3장(필수) 올린다. */
export const IMAGES_SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: IMAGES_ROWS,
  columns: [
    { key: "photos", label: "풀이 사진", type: "image", maxCount: 3, required: true },
    { key: "caption", label: "한 줄 설명", type: "text", width: 220 },
    { key: "score", label: "점수", type: "number", teacherOnly: true, min: 0, max: 10 },
    { key: "feedback", label: "의견", type: "long_text", teacherOnly: true },
  ],
  export: { sheetName: "풀이 사진", includeTeacherColumns: true },
};

/** 관찰기록 표(사용자 결정 H): 학생 열이 없고 교사가 학생마다 한 줄을 기록한다. 학생에게는 보이지 않는다. */
export const OBSERVATION_SCHEMA: TemplateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "engagement", label: "참여도", type: "select", options: ["상", "중", "하"], teacherOnly: true },
    { key: "note", label: "관찰 내용", type: "long_text", teacherOnly: true, width: 320 },
  ],
  export: { sheetName: "관찰 기록", includeTeacherColumns: true },
};
