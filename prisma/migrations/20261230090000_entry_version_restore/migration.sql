-- ADR 0035(이슈 259, 사용자 승인 2026-12-30): 이전 저장본으로 되돌리기 직전의 상태를 남기는 사유. 기존 값·행은 그대로다.
ALTER TYPE "entry_version_reason" ADD VALUE 'restore';
