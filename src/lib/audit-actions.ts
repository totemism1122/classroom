// 작업 기록(audit_log)의 행위 이름과 거르기 목록(이슈 233). 화면 표시용이고, 무엇을 볼 수 있는지는 서버가 정한다(ADR 0023).
// 코드에서 새 행위를 기록하면 여기에 더한다(tests/unit/audit-actions-static.test.ts). 표에 없으면 화면은 원문을 보인다.

/**
 * 그 기록이 보이는 곳(ADR 0023 1절). course: 내 강좌 · account: 교사 본인이 한 일 · owner: 관리 교사 본인이 한 일 ·
 * system: 관리 교사의 「학교 전체」에만 · null: 화면에 나오지 않는다(지운 강좌의 기록).
 */
type Place = "course" | "account" | "owner" | "system" | null;
type Scope = "courses" | "account" | "system";

/** also: 이 행위를 골라 거를 때 앞부분 일치로 함께 걸리는 것의 짧은 말. */
export const AUDIT_ACTIONS: Record<string, { label: string; at: Place; also?: string }> = {
  "teacher.login": { label: "교사 로그인", at: "account", also: "잠김 등" },
  "teacher.login.locked": { label: "교사 로그인 잠김", at: "system" },
  "teacher.login.trust_cap": { label: "「이 기기 기억」 새 등록 한도 도달", at: "system" },
  "teacher.password_change": { label: "비밀번호 바꾸기", at: "account", also: "잠김" },
  "teacher.password_change.locked": { label: "비밀번호 바꾸기 잠김", at: "system" },
  "teacher.invite": { label: "교사 초대", at: "owner" },
  "teacher.reset": { label: "임시 비밀번호 재발급", at: "owner" },
  "teacher.disable": { label: "교사 계정 비활성화", at: "owner" },
  "teacher.create_owner": { label: "관리 교사 계정 만들기", at: "system" },
  "teacher.recover_owner": { label: "관리 교사 계정 복구", at: "system" },

  "student.login": { label: "학생 로그인", at: "course", also: "잠김 등" },
  "student.login.locked": { label: "학생 로그인 잠김", at: "system" },
  "student.login.unlock": { label: "학생 로그인 잠금 풀기", at: "course" },
  "student.remember.login": { label: "학생 자동 로그인", at: "course" },
  "student.remember.reuse": { label: "「이 기기 기억」 도용 의심", at: "course" },
  "student.create": { label: "학생 추가", at: "course" },
  "student.update": { label: "학생 정보 수정", at: "course" },
  "student.slots_issue": { label: "인원 수로 번호 발급", at: "course" },
  "student.code_reissue": { label: "코드 재발급", at: "course" },
  "student.move": { label: "반 이동", at: "course" },
  "student.course_switch": { label: "학생이 과목 바꿈", at: "course" },
  "student.link": { label: "두 과목 묶기", at: "course" },
  "student.unlink": { label: "두 과목 묶기 풀기", at: "course" },
  "student.erase": { label: "학생 영구 삭제", at: "course" },
  "student.self_export": { label: "학생이 작성 자료 내려받기", at: "course" },
  "roster.apply": { label: "명단 올리기", at: "course" },

  "course.create": { label: "강좌 만들기", at: "course" },
  "course.update": { label: "강좌 수정", at: "course" },
  "course.delete": { label: "강좌 삭제", at: null },
  "school_year.create": { label: "학년도 만들기", at: "owner" },
  "school_year.update": { label: "학년도 수정", at: "owner" },
  "school_year.delete": { label: "학년도 삭제", at: "owner" },
  "school_closure.create": { label: "휴업일 추가", at: "owner" },
  "school_closure.delete": { label: "휴업일 삭제", at: "owner" },

  "material.create": { label: "수업자료 만들기", at: "course" },
  "material.update": { label: "수업자료 수정", at: "course" },
  "material.delete": { label: "수업자료 삭제", at: "course" },
  "material.file_add": { label: "자료 첨부 추가", at: "course" },
  "material.file_update": { label: "자료 첨부 이름 바꾸기", at: "course" },
  "material.file_remove": { label: "자료 첨부 삭제", at: "course" },
  "material.file_reorder": { label: "자료 첨부 순서 바꾸기", at: "course" },
  "material.link_check": { label: "구글 문서 공개 확인", at: "course" },
  "problem.import": { label: "문항 가져오기", at: "course" },
  "problem.delete": { label: "문항 삭제", at: "course" },
  "library.copy": { label: "라이브러리에서 복사", at: "course" },

  "template.create": { label: "템플릿 만들기", at: "course" },
  "template.update": { label: "템플릿 수정", at: "course" },
  "template.duplicate": { label: "템플릿 복제", at: "course" },
  "template.delete": { label: "템플릿 삭제", at: "course" },
  "sheet.submit": { label: "학생 제출", at: "course" },
  "sheet.reopen": { label: "재작성 허용", at: "course" },
  "sheet.grade": { label: "채점 완료", at: "course" },
  "sheet.extend": { label: "마감 연장", at: "course", also: "취소" },
  "sheet.extend_cancel": { label: "마감 연장 취소", at: "course" },
  "sheet.export": { label: "엑셀 내려받기", at: "course", also: "사진" },
  "sheet.export_images": { label: "사진 내려받기", at: "course" },

  "access.windows": { label: "시간표 저장", at: "course" },
  "access.override": { label: "날짜 예외 바꾸기", at: "course" },
  "access.manual_open": { label: "지금 열기 바꾸기", at: "course" },

  "ai.settings": { label: "강좌 AI 설정 바꾸기", at: "course" },
  "ai.global": { label: "학교 전체 AI 켜고 끄기", at: "owner" },
  "ai.limits": { label: "학교 AI 한도 바꾸기", at: "owner" },
  "ai.budget.warn": { label: "AI 예산 80% 도달", at: "system" },
  "ai.budget.stop": { label: "AI 예산 소진으로 질문 끔", at: "system" },
  "audit.prune": { label: "보존 기간이 지난 기록 삭제", at: "system" },
};

/** 앞부분 일치 거르기의 묶음. 순서가 목록 순서다. */
const GROUPS: [prefix: string, label: string][] = [
  ["teacher.", "교사 계정"],
  ["student.", "학생"],
  ["roster.", "명단"],
  ["course.", "강좌"],
  ["school_year.", "학년도"],
  ["school_closure.", "휴업일"],
  ["material.", "수업자료"],
  ["problem.", "문항"],
  ["library.", "라이브러리"],
  ["template.", "템플릿"],
  ["sheet.", "수행평가·포트폴리오"],
  ["access.", "시간표"],
  ["ai.", "AI"],
  ["audit.", "기록 정리"],
];

export function actionLabel(action: string): string {
  return Object.hasOwn(AUDIT_ACTIONS, action) ? AUDIT_ACTIONS[action].label : action;
}

// 「학교 전체」는 강좌 없는 기록 전부라 본인·관리 교사가 한 일도 들어 있다.
const PLACES: Record<Scope, (isOwner: boolean) => Place[]> = {
  courses: () => ["course"],
  account: (isOwner) => (isOwner ? ["account", "owner"] : ["account"]),
  system: () => ["account", "owner", "system"],
};

export type FilterGroup = { label: string; all: { value: string; label: string }; options: { value: string; label: string }[] };

/** 이 범위에서 나올 수 있는 행위만 담은 거르기 목록. 값은 API의 `action`(앞부분 일치) 그대로다. */
export function actionFilterGroups(scope: Scope, isOwner: boolean): FilterGroup[] {
  const places = PLACES[scope](isOwner);
  const actions = Object.keys(AUDIT_ACTIONS).filter((a) => places.includes(AUDIT_ACTIONS[a].at));
  // 앞부분 일치라 더 긴 이름의 행위가 함께 걸린다. 그 사실을 이름에 적는다.
  const optionLabel = (action: string) => {
    const collides = actions.some((other) => other !== action && other.startsWith(action));
    return collides ? `${actionLabel(action)} (${AUDIT_ACTIONS[action].also} 포함)` : actionLabel(action);
  };
  return GROUPS.flatMap(([prefix, label]) => {
    const options = actions.filter((a) => a.startsWith(prefix)).map((value) => ({ value, label: optionLabel(value) }));
    return options.length === 0 ? [] : [{ label, all: { value: prefix, label: `${label} 전체` }, options }];
  });
}
