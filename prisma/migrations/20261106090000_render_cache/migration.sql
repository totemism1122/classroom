-- ADR 0020: 마크다운 렌더 결과를 저장 때 만들어 둔다. 열만 더하므로 기존 행은 render_version 0(아직 렌더하지 않음)이 되고,
-- worker가 시작할 때 백필(backfillRenders)이 채우고, 못 채운 행은 읽을 때 한 번 채운다(마크다운 렌더는 SQL로 할 수 없다).

-- AlterTable
ALTER TABLE "materials" ADD COLUMN "body_html" TEXT NOT NULL DEFAULT '',
ADD COLUMN "render_version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "problems" ADD COLUMN "body_html" TEXT NOT NULL DEFAULT '',
ADD COLUMN "answer_html" TEXT NOT NULL DEFAULT '',
ADD COLUMN "solution_html" TEXT NOT NULL DEFAULT '',
ADD COLUMN "render_version" INTEGER NOT NULL DEFAULT 0;
