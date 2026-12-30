import type { StudentStatus } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { readLimitedBytes } from "@/lib/body";
import { record } from "@/modules/audit";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { withNewCodes } from "./codes";
import { invalid } from "./input";
import { leaveLink, lockCourseLinks, revokeLogins } from "./link-members";
import { ROSTER_MAX_BYTES, parseRosterLines, parseRosterText, type ParsedRoster, type RosterIssue, type RosterRow } from "./roster-parse";
import { readXlsxLines } from "./roster-xlsx";
import { assertWritable, loadOwnCourse } from "./scope";
import { staleRoster } from "./students";

// 명단 반영(ADR 0007): 번호 기준으로 이름을 붙인다.
// - 기존 번호: 이름만 갱신(코드 불변)   - 새 번호: 행 추가 + 코드 발급   - 명단에 없는 번호: 보고만(자동 삭제·비활성화 없음)
// 미리보기(preview)는 아무것도 쓰지 않고, 반영(apply)은 그 시점의 DB로 계획을 다시 세워 한 트랜잭션에서 적용한다
// (미리보기 이후 명단이 바뀌었어도 오래된 계획을 그대로 적용하지 않는다).
// audit meta에는 번호와 개수만 싣는다. 이름은 개인정보라 싣지 않는다.

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type RosterPlan = {
  /** from이 null이면 빈 자리에 이름 붙이기, 아니면 기존 학생의 이름 변경(화면이 확인을 받는다, 이슈 192) */
  renamed: { number: number; from: string | null; to: string; inactive: boolean }[];
  added: RosterRow[];
  unchanged: number;
  missing: { number: number; name: string | null }[];
};

/** 순수 계산: 현재 명단(existing)에 새 명단(rows)을 반영하면 무엇이 바뀌는가. */
export function planRoster(existing: { number: number; name: string | null; status: StudentStatus }[], rows: RosterRow[]): RosterPlan {
  const byNumber = new Map(existing.map((s) => [s.number, s]));
  const listed = new Set(rows.map((r) => r.number));
  const plan: RosterPlan = { renamed: [], added: [], unchanged: 0, missing: [] };
  for (const row of rows) {
    const current = byNumber.get(row.number);
    if (!current) plan.added.push(row);
    else if (current.name === row.name) plan.unchanged++;
    else plan.renamed.push({ number: row.number, from: current.name, to: row.name, inactive: current.status === "inactive" });
  }
  plan.missing = existing.filter((s) => !listed.has(s.number)).map((s) => ({ number: s.number, name: s.name })).sort((a, b) => a.number - b.number);
  return plan;
}

/** 요청 본문에서 명단을 읽는다: JSON {text} 또는 xlsx 바이트(Content-Type이 xlsx). 둘 다 1MB까지. */
export async function readRosterRequest(req: Request): Promise<ParsedRoster> {
  assertSameSiteRequest(req);
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === XLSX_TYPE) return parseRosterLines(await readXlsxLines(await readLimitedBytes(req, ROSTER_MAX_BYTES)));
  const body = await readAuthJson(req, { maxBytes: ROSTER_MAX_BYTES });
  if (typeof body.text !== "string") throw invalid("text(명단 붙여넣기 내용)가 필요합니다.");
  return parseRosterText(body.text);
}

export type RosterPreview = { issues: RosterIssue[]; canApply: boolean } & RosterPlan;

export async function previewRoster(teacherId: string, courseId: string, parsed: ParsedRoster): Promise<RosterPreview> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const existing = await db.student.findMany({ where: { courseId }, select: { number: true, name: true, status: true } });
  return { issues: parsed.issues, canApply: parsed.issues.length === 0 && parsed.rows.length > 0, ...planRoster(existing, parsed.rows) };
}

export type RosterResult = {
  renamed: RosterPlan["renamed"];
  /** 새로 만든 학생과 그 코드(평문은 이 응답에만 있다) */
  added: { number: number; name: string; code: string }[];
  unchanged: number;
  missing: RosterPlan["missing"];
  /** 이름이 바뀌어 두 과목 묶음에서 빠진 학생 수(ADR 0038) */
  unlinked: number;
};

export async function applyRoster(teacherId: string, courseId: string, parsed: ParsedRoster, at: Date): Promise<RosterResult> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  if (parsed.issues.length > 0) {
    throw new HttpError(400, "명단에 오류가 있습니다. 미리보기에서 오류를 고친 뒤 다시 시도해 주세요.", "invalid_roster");
  }
  if (parsed.rows.length === 0) throw invalid("반영할 학생이 없습니다.");

  const current = () => db.student.findMany({ where: { courseId }, select: { number: true, name: true, status: true } });
  // 코드는 트랜잭션 밖에서 먼저 만든다. 안에서 다시 세운 계획이 더 많은 코드를 요구하면(그 사이 명단이 바뀜) 409.
  const planned = planRoster(await current(), parsed.rows).added.length;
  return withNewCodes(planned, (codes) =>
    db.$transaction(async (tx) => {
      // 강좌 잠금. 묶인 학생이 있으면 묶음의 강좌·학생까지(ADR 0038 4절).
      const linked = await lockCourseLinks(tx, teacherId, courseId);
      if (!linked) throw staleRoster();
      const existing = await tx.student.findMany({ where: { courseId }, select: { id: true, number: true, name: true, status: true } });
      const plan = planRoster(existing, parsed.rows);
      if (plan.added.length > codes.length) throw staleRoster();

      const idOf = new Map(existing.map((s) => [s.number, s.id]));
      // 이름이 바뀌는 묶인 학생은 묶음 전체의 로그인을 끊는다(ADR 0038 4절).
      const renamed = new Set(plan.renamed.map((change) => idOf.get(change.number)!));
      const links = new Set(linked.filter((m) => renamed.has(m.studentId)).map((m) => m.linkId));
      await revokeLogins(tx, linked.filter((m) => links.has(m.linkId)).map((m) => m.studentId), at);
      let unlinked = 0;
      for (const change of plan.renamed) {
        if (await leaveLink(tx, { teacherId }, idOf.get(change.number)!)) unlinked++;
        await tx.student.updateMany({ where: { id: idOf.get(change.number), courseId }, data: { name: change.to } });
      }
      if (plan.added.length > 0) {
        await tx.student.createMany({
          data: plan.added.map((row, i) => ({ courseId, number: row.number, name: row.name, codeHash: codes[i].codeHash, codeIssuedAt: at })),
        });
      }
      await record(
        {
          actorType: "teacher",
          actorId: teacherId,
          courseId,
          action: "roster.apply",
          meta: {
            renamed: plan.renamed.map((r) => r.number),
            added: plan.added.map((r) => r.number),
            unchanged: plan.unchanged,
            missing: plan.missing.map((m) => m.number),
          },
        },
        tx,
      );
      return {
        renamed: plan.renamed,
        added: plan.added.map((row, i) => ({ number: row.number, name: row.name, code: codes[i].code })),
        unchanged: plan.unchanged,
        missing: plan.missing,
        unlinked,
      };
    }),
  );
}
