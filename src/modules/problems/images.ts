import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import type { ServedFile } from "@/modules/files/serve";
import { storeUpload } from "@/modules/files/upload";

// 문항 그림의 업로드와 읽기(ADR 0018 2·3절). 읽기 권한은 둘 다 problem_images 조인 한 번으로 정한다:
// 학생이 다른 문항의 blob id를 적어 넣어도 (문항, blob, 필드) 행이 없으면 여기서 걸린다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOB_SELECT = { storageKey: true, mime: true, originalName: true } as const;

const toServed = (blob: { storageKey: string; mime: string; originalName: string }): ServedFile => ({ storageKey: blob.storageKey, mime: blob.mime, name: blob.originalName });

/** 업로드 응답: 편집기가 그대로 삽입할 마크다운(그림 참조 문법, ADR 0018 7절). 설명은 교사가 고친다. */
export type UploadedProblemImage = { blobId: string; markdown: string };

/** 문항 그림 업로드: png·jpg·webp 5MiB(업로드 서비스의 한도). 저장하지 않고 두면 24시간 뒤 worker가 지운다. */
export async function storeProblemImage(teacherId: string, req: Request, name: string | null): Promise<UploadedProblemImage> {
  const blob = await storeUpload(teacherId, req, name, { kinds: ["image"], message: "문항에는 png·jpg·webp 그림만 올릴 수 있습니다." });
  return { blobId: blob.id, markdown: `![그림](blob:${blob.id})` };
}

/**
 * 학생: 내 강좌의 공개 문항이 그 blob을 참조할 때만. 본문·정답의 그림은 항상, 해설의 그림은 그 소단원의 solution_visible_<난이도>가 true일 때만.
 * 타 강좌·미공개·참조 없음·해설 비공개·형식 오류는 모두 같은 403이다(존재 여부를 알리지 않는다).
 */
export async function findStudentProblemImage(courseId: string, problemId: string, blobId: string): Promise<ServedFile> {
  if (!UUID.test(problemId) || !UUID.test(blobId)) throw new HttpError(403, "접근 권한이 없습니다.");
  const row = await db.problemImage.findFirst({
    where: {
      problemId,
      blobId,
      problem: { published: true, unit: { courseId } },
      OR: [
        { field: { in: ["body", "answer"] } },
        {
          field: "solution",
          problem: {
            OR: [
              { difficulty: "low", unit: { solutionVisibleLow: true } },
              { difficulty: "mid", unit: { solutionVisibleMid: true } },
              { difficulty: "high", unit: { solutionVisibleHigh: true } },
            ],
          },
        },
      ],
    },
    select: { blob: { select: BLOB_SELECT } },
  });
  if (!row) throw new HttpError(403, "접근 권한이 없습니다.");
  return toServed(row.blob);
}

/** 교사: 공유 라이브러리 읽기라 어느 교사의 문항 그림이든 본다(해설의 그림 포함, ADR 0014). 문항이 그 blob을 참조하지 않으면 404. */
export async function findTeacherProblemImage(problemId: string, blobId: string): Promise<ServedFile> {
  const notFound = () => new HttpError(404, "그림을 찾을 수 없습니다.");
  if (!UUID.test(problemId) || !UUID.test(blobId)) throw notFound();
  const row = await db.problemImage.findFirst({ where: { problemId, blobId }, select: { blob: { select: BLOB_SELECT } } });
  if (!row) throw notFound();
  return toServed(row.blob);
}
