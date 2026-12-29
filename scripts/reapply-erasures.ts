// 학생 개인 삭제의 운영자 도구 (ADR 0028 6절). 운영 서버에서 쓴다.
// 복구 뒤 재적용: tsx --env-file-if-exists=.env scripts/reapply-erasures.ts <학생 uuid>...
//   운영 노트의 uuid를 넘긴다. 확인 없이 다시 지우고, 없는 학생은 건너뛴다. 복원 → 마이그레이션 → 재적용 → 앱 열기 순서다.
// 첫 삭제(노트에 없는 학생, 예: 비활성 교사의 학생): ... scripts/reapply-erasures.ts --first <학생 uuid>
//   표별 건수를 보여 주고 "번호 이름"(이름이 없으면 번호)을 입력해야 지운다. 끝나면 uuid와 날짜를 운영 노트에 적는다.
// DATABASE_URL · FILES_DIR(첨부 파일 볼륨) · SESSION_SECRET(로그인 시도 키)이 필요하다.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { studentLabel } from "@/lib/format";
import { studentLimitKeys } from "@/modules/auth/rate-limit";
import { bodyId } from "@/modules/courses/input";
import { eraseByOperator, previewErasure, reapplyErasure } from "@/modules/courses/erasure";
import { filesRoot } from "@/modules/files/storage";

class UserError extends Error {}

async function first(studentId: string) {
  const { student, confirmText, counts } = await previewErasure(null, studentId);
  console.log(`${studentLabel(student)} (${student.status}) 학생의 자료를 지웁니다. 되돌릴 수 없습니다.`);
  for (const [table, count] of Object.entries(counts)) console.log(`  ${table}: ${count}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`지우려면 "${confirmText}"를 입력하세요: `).finally(() => rl.close());
  const { erasedOn } = await eraseByOperator(studentId, answer);
  console.log(`\n지웠습니다. 운영 노트에 적으세요: ${studentId} ${erasedOn}`);
}

async function reapply(studentIds: string[]) {
  const missing: string[] = [];
  for (const studentId of studentIds) {
    const result = await reapplyErasure(studentId);
    if (!result) missing.push(studentId);
    console.log(result ? `${studentId}: 다시 지웠습니다.` : `${studentId}: 없는 학생이라 건너뜁니다.`);
  }
  console.log(`\n지움 ${studentIds.length - missing.length}, 없음 ${missing.length}`);
  if (missing.length > 0) {
    console.log(`주의: 없는 uuid ${missing.length}개: ${missing.join(" ")}\n이미 지워진 학생이면 정상입니다. 아니면 uuid를 다시 확인하세요.`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({ options: { first: { type: "boolean" } }, allowPositionals: true });
  if (positionals.length === 0 || (values.first && positionals.length !== 1)) {
    throw new UserError("사용법: reapply-erasures.ts <학생 uuid>... 또는 reapply-erasures.ts --first <학생 uuid>");
  }
  const studentIds = positionals.map((value) => bodyId(value, "학생 uuid"));
  // 지우기 시작하기 전에 확인한다: 파일 볼륨이나 비밀이 없으면 중간에 실패하거나 파일이 남는다.
  filesRoot();
  studentLimitKeys(studentIds[0]);
  return values.first ? first(studentIds[0]) : reapply(studentIds);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof UserError || error instanceof HttpError ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
