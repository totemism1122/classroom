# PLAN — 단계와 관문

12주 · 6단계. 관문을 통과해야 다음 단계. 각 단계 시작 전 Opus가 이슈 목록(입력·출력·완료 기준·테스트)을 만들고 Sonnet에 배정.
개발 중 학생 명단은 가상 데이터(scripts/seed.ts). 실제 코드 발급·배부는 개학 후 운영 단계.

| # | 단계 | 산출물 | 관문 |
| - | - | - | - |
| 0 | 준비 (1주) | docker-compose.yml, Caddyfile, .env.example, Next.js 스캐폴드, Prisma 초기화, CI(lint·test·gitleaks·npm audit) | HTTPS로 빈 앱 접속, `docker compose up -d` 한 번으로 재기동 |
| 1 | 기반 (2주) | 마이그레이션, auth(코드·세션·TOTP·rate limit·remember), courses(명단·슬롯 선발급·재발급), requireStudent/requireTeacher 미들웨어, 관리자 강좌·명단 화면, 인쇄용 코드 쪽지 PDF, 보안 테스트 | ARCHITECTURE.md 7절 항목 중 [2]·[4] 표시를 뺀 전부 테스트 통과 |
| 2 | 게시판 (2주) | materials(업로드·변환 워커·PDF.js·gdoc/video 임베드), problems(편집기·난이도·워터마크·열람 로그·xlsx 일괄 등록) | 아이패드 Safari·크롬북 실기기에서 pdf·유튜브·구글 문서 표시 확인, 7절 [2] 항목(업로드·마크다운 sanitize) 테스트 통과 |
| 3 | 시트 엔진 (3주) | 템플릿 스키마·편집기, 학생 그리드, 자동 저장·오프라인, 제출, problem_ref, cell_notes, xlsx 내보내기 | 교사 템플릿 시나리오 3종(수행평가 고정행, 포트폴리오 가변행, 이미지 제출) 작성·내보내기 |
| 4 | 시간대·열람·AI (2주) | access 모델·isOpen·관리자 시간표, 열람 모드·집계 보기, ai 프록시·한도·예산·기록 | 실제 프롬프트 30개 토큰 카운팅으로 1회 단가 재측정, 예산 로직 테스트, 7절 [4] 항목(시간 외 423) 테스트 통과 |
| 5 | 테스트·개통 (2주) | E2E(iPad·크롬북 뷰포트, security.spec), 1개 학급 파일럿, backup.sh/restore.sh 리허설, 교사·학생 매뉴얼 | 개학 전 개통 |

2·3단계는 독립이라 병렬 가능. 1단계 완료 전에는 둘 다 착수 불가.

## 작업 원칙
- 기능 하나 = 브랜치 하나 = 테스트 포함 PR 하나. 테스트 없는 PR은 병합하지 않는다.
- 같은 버그 2회째 → 재현 테스트 먼저. 3회째 → 원인 분석을 상위 모델에 맡기고 수정은 Sonnet.
- 단계 종료 시 `/clear`, `/usage` 주간 막대 기록(docs/usage-log.md). 사용 한도 제한 방식은 추후 결정.
- 열린 결정(기획서 탭 1 Q3~Q7, Q9~Q10)은 기본값으로 진행: 이미지 셀 있음(5MB), 문항 입력 텍스트+이미지 둘 다, KaTeX, 교사 여러 명(각자 자기 강좌만, ADR 0014), 학년도 종료 시 읽기 전용, AI 기본 OFF, 1학년도는 4모듈만.
