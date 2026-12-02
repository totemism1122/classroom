-- 사용자 결정 S(ADR 0022): 채점 완료(grade)와 채점 뒤 교사의 점수·teacherOnly 수정(regrade)도 스냅숏을 남긴다. 기존 값·행은 그대로다.
ALTER TYPE "entry_version_reason" ADD VALUE 'grade';
ALTER TYPE "entry_version_reason" ADD VALUE 'regrade';
