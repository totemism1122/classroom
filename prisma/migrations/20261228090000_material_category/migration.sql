-- ADR 0026(이슈 97): 수업자료 분류. 기본값을 두지 않는다. 기존 글은 영상 첨부가 있으면 영상자료, 없으면 문서자료로 채운 뒤 NOT NULL을 건다.
CREATE TYPE "material_category" AS ENUM ('video', 'document');

ALTER TABLE "materials" ADD COLUMN "category" "material_category";

UPDATE "materials" m SET "category" = (
  CASE WHEN EXISTS (SELECT 1 FROM "material_files" f WHERE f."material_id" = m."id" AND f."kind" IN ('video_link', 'video'))
    THEN 'video' ELSE 'document' END
)::"material_category";

ALTER TABLE "materials" ALTER COLUMN "category" SET NOT NULL;
