import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage from "@/app/privacy/page";
import { AI_HISTORY_TURNS } from "@/modules/ai/constants";
import { LOCK_MS, STUDENT_LIMIT_KINDS } from "@/modules/auth/rate-limit";
import { REMEMBER_HARD_MS, REMEMBER_IDLE_MS, REMEMBER_MAX_DEVICES } from "@/modules/auth/remember";
import { DID_MAX_AGE_SECONDS } from "@/modules/auth/device";
import { STUDENT_SESSION_SECONDS } from "@/modules/auth/session";
import { PENDING_TTL_MS } from "@/modules/sheets/client/offline-store";
import { PERIODIC_SNAPSHOT_KEEP, PERIODIC_SNAPSHOT_MS, RESTORE_SNAPSHOT_KEEP } from "@/modules/sheets/entries";
import { FRAME_SRC_HOSTS } from "@/lib/csp";
import { ORPHAN_AGE_MS } from "../../worker/src/maintenance";
import { RETENTION_TARGETS } from "../../worker/src/retention";

// 개인정보 처리 안내(/privacy, 이슈 185). 안내의 저장 항목·기간이 스키마·코드와 어긋나면 실패한다.

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const text = renderToStaticMarkup(createElement(PrivacyPage)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

// 안내 문구가 다루는 학생 데이터의 표와 열(id·createdAt·updatedAt만 뺀다. 다른 표를 가리키는 …Id 열도 모두 적는다).
// 이 목록과 스키마가 다르면: src/app/privacy/page.tsx의 문구(저장하는 것·이유·보는 사람·지우는 때)를 먼저 확인하고 고친 뒤 여기를 맞춘다.
const COVERED: Record<string, string[]> = {
  Student: ["courseId", "number", "name", "codeHash", "codeIssuedAt", "status"],
  Session: ["tokenHash", "studentId", "teacherId", "expiresAt", "lastSeenAt", "revokedAt"],
  RememberToken: ["studentId", "selector", "validatorHash", "prevValidatorHash", "deviceLabel", "lastUsedAt", "expiresAt", "hardExpiresAt", "revokedAt"],
  LoginAttempt: ["key", "failCount", "windowStartedAt", "lockedUntil"],
  Notification: ["teacherId", "courseId", "studentId", "kind", "body", "readAt"],
  AuditLog: ["actorType", "actorId", "courseId", "action", "target", "meta"],
  SheetEntry: ["templateId", "studentId", "dataJson", "teacherJson", "status", "version", "score", "submittedAt", "gradedAt", "reopenedAt", "lastSavedAt"],
  SheetEntryVersion: ["entryId", "studentId", "version", "dataJson", "teacherJson", "status", "score", "submittedAt", "gradedAt", "reason"],
  EntryAttachment: ["entryId", "studentId", "columnKey", "rowId", "storageKey", "originalName", "mime", "size", "sha256"],
  CellNote: ["entryId", "studentId", "teacherId", "rowId", "columnKey", "body"],
  SheetDueExtension: ["templateId", "studentId", "untilAt"],
  // 두 과목 묶음(ADR 0038). 8절의 안내 문구(2026-12-30 승인)는 구현 3/3에서 페이지에 넣는다.
  StudentLinkMember: ["studentId", "linkId", "courseId", "teacherId", "schoolYearId"],
  AiThread: ["courseId", "studentId", "entryId", "problemId"],
  AiMessage: ["threadId", "courseId", "studentId", "role", "content", "inputTokens", "outputTokens", "costUsd"],
};

/** 학생 데이터 표: studentId가 있거나 학생·학생 엔트리·AI 대화를 가리키는 모델, 그리고 학생 자신과 학생 값이 섞이는 두 표(감사·로그인 실패). */
function studentTables(schema: string): Record<string, string[]> {
  const models = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map(([, name, body]) => ({
    name,
    fields: body.split("\n").map((line) => /^\s+(\w+)\s+(\w+)/.exec(line)).filter((m) => m !== null).map((m) => ({ name: m[1], type: m[2] })),
  }));
  const modelNames = new Set(models.map((m) => m.name));
  const owners = new Set(["Student", "SheetEntry", "AiThread"]);
  const always = new Set(["Student", "AuditLog", "LoginAttempt"]);
  // Course는 students Student[]를 갖는 반대편이라 학생 데이터 표가 아니다. 하나짜리 관계(Student, SheetEntry …)만 본다.
  const holdsStudentData = (m: (typeof models)[number]) =>
    always.has(m.name) || m.fields.some((f) => f.name === "studentId" || (owners.has(f.type) && new RegExp(`^\\s+${f.name}\\s+${f.type}\\??\\s+@relation`, "m").test(schema)));
  return Object.fromEntries(
    models.filter(holdsStudentData).map((m) => [m.name, m.fields.filter((f) => !modelNames.has(f.type) && !/^(id|createdAt|updatedAt)$/.test(f.name)).map((f) => f.name)]),
  );
}

describe("개인정보 처리 안내 (이슈 185)", () => {
  it("학생 데이터 표·열이 안내를 확인한 목록과 같다 (다르면 page.tsx 문구를 확인한다)", () => {
    expect(studentTables(read("prisma/schema.prisma"))).toEqual(COVERED);
  });

  it("검사기 자체: 학생을 가리키는 새 표와 새 열은 잡는다", () => {
    const found = studentTables("model Extra {\n  id String\n  studentId String\n  memo String\n  deviceId String\n}\nmodel Other {\n  id String\n  note String\n}\n");
    expect(found).toEqual({ Extra: ["studentId", "memo", "deviceId"] });
  });

  // 짧은 조각("2시간"은 "12시간" 안에도 있다)이 아니라 문장째 대조한다.
  it("안내의 보관 기간·횟수 문장이 코드의 값과 같다", () => {
    const days = (ms: number) => ms / 86_400_000;
    const kept = Object.fromEntries(RETENTION_TARGETS.map((t) => [t.name, t.days]));
    expect(kept).toEqual({ audit: 365, notifications: 90, unread_notifications: 365, sessions: 30, remember_tokens: 30, login_attempts: 90, ai_messages: 365, ai_threads: 365 });
    // 세션·기억 토큰·횟수 기록은 소유자 함수가 지운다: 함수 안의 기간도 같아야 한다.
    const migrations = readdirSync(join(root, "prisma/migrations"), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".sql")).sort().map((file) => read(`prisma/migrations/${file}`)).join("\n");
    for (const target of RETENTION_TARGETS) {
      const fn = "ownerFunction" in target ? target.ownerFunction : "staleFunction" in target ? target.staleFunction : null;
      if (!fn) continue;
      // 나중 마이그레이션이 함수를 다시 만들 수 있으니 마지막 정의를 대조한다.
      const body = [...migrations.matchAll(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${fn}\\([^]*?\\$\\$([^]*?)\\$\\$`, "g"))].at(-1)![1];
      expect([...body.matchAll(/interval '(\d+) days'/g)].map((m) => Number(m[1])), fn).toEqual([target.days]);
    }
    const backup = read("scripts/backup.sh");
    const keep = (name: string) => new RegExp(`conf ${name} (\\d+)`).exec(backup)![1];
    for (const sentence of [
      `로그인은 ${STUDENT_SESSION_SECONDS / 3600}시간 동안 이어집니다.`,
      `「이 기기 기억」은 마지막으로 쓴 날부터 ${days(REMEMBER_IDLE_MS)}일, 길어도 ${days(REMEMBER_HARD_MS)}일 동안 되고, 한 사람이 ${REMEMBER_MAX_DEVICES}대까지 씁니다.`,
      `한 기기의 잠금은 ${LOCK_MS / 60_000}분 뒤 저절로 풀립니다.`,
      `마지막으로 코드를 넣은 때부터 ${DID_MAX_AGE_SECONDS / (365 * 86_400)}년 동안 남습니다(`,
      `저장되지 않은 채 ${days(PENDING_TTL_MS)}일 동안 바뀌지 않으면,`,
      `다시 열 때 지웁니다. 선생님이 표의 양식을 바꿔 표에서 빠진 내용은 빠진 날부터 ${days(PENDING_TTL_MS)}일 동안 이 기기에 남습니다.`,
      `쓰는 동안 약 ${PERIODIC_SNAPSHOT_MS / 60_000}분 간격의 모습(표마다 최근 ${PERIODIC_SNAPSHOT_KEEP}개), 이전 저장본으로 되돌리기 직전의 모습(표마다 최근 ${RESTORE_SNAPSHOT_KEEP}개)입니다.`,
      `같은 대화의 최근 ${AI_HISTORY_TURNS}번 질문과 답,`,
      `작업 기록은 ${kept.audit}일이 지나면 저절로 지웁니다.`,
      "명단을 한꺼번에 올린 기록에는 번호가 남을 수 있고, 이것도 그때 지웁니다.",
      `읽은 알림은 읽은 지 ${kept.notifications}일이 지나면 저절로 지웁니다.`,
      `읽지 않은 알림은 만든 지 ${kept.unread_notifications}일이 지나면 저절로 지웁니다.`,
      `서버의 기록은 그때부터 ${kept.sessions}일이 지나면 저절로 지웁니다.`,
      `그 밖에는 횟수를 세기 시작한 지 ${kept.login_attempts}일이 지나면 저절로 지웁니다(잠겨 있으면 풀린 뒤).`,
      `질문과 답은 ${kept.ai_messages}일이 지나면 저절로 지웁니다.`,
      `데이터베이스 백업은 최근 ${keep("BACKUP_KEEP")}개, 사진·파일 백업은 최근 ${keep("BACKUP_KEEP_FILES")}개를 서버에 둡니다.`,
    ]) {
      expect(text, sentence).toContain(sentence);
    }
  });

  it("iframe으로 띄우는 바깥 회사를 모두 적는다", () => {
    const names: Record<(typeof FRAME_SRC_HOSTS)[number], string> = {
      "https://www.youtube-nocookie.com": "YouTube",
      "https://player.vimeo.com": "Vimeo",
      "https://docs.google.com": "구글 문서",
    };
    expect([...FRAME_SRC_HOSTS]).toEqual(Object.keys(names));
    expect(text).toContain(`영상과 문서 보기: ${Object.values(names).join(", ")}`);
  });

  it("학생별로 세는 횟수 제한을 모두 적는다", () => {
    const counted: Record<(typeof STUDENT_LIMIT_KINDS)[number], string> = {
      "student:trust-issue": "믿을 수 있는 기기로 표시한 횟수",
      "student:attachment-upload": "사진을 올린 횟수",
      "student:self-export": "내 작성 자료를 내려받은 횟수",
    };
    expect([...STUDENT_LIMIT_KINDS]).toEqual(Object.keys(counted));
    for (const phrase of Object.values(counted)) expect(text, phrase).toContain(phrase);
  });

  it("사용자 결정(2026-12-29)과 삭제 범위를 적고, 정해지지 않았다는 말은 서버 업체에만 쓴다", () => {
    for (const sentence of [
      "학년도가 끝나면 선생님이 지웁니다(저절로 지워지지 않습니다).",
      "그 복사본은 30일 동안 보관합니다.",
      "한 항목만 골라 지울 수는 없습니다. 지우면 이 강좌에 있는 내 자료가 모두 지워집니다.",
      "Anthropic은 API로 받은 질문과 답을 30일 안에 지운다고 밝히고 있습니다.",
    ]) {
      expect(text, sentence).toContain(sentence);
    }
    expect(text.match(/정해지지 않았습니다/g)).toHaveLength(1);
  });

  it("연장 시각의 저장을 적고, 보관분의 7일이 다시 보내기로 늘어난다고 하지 않는다 (이슈 166)", () => {
    expect(text).toContain("선생님이 내 마감을 연장하면 연장한 시각도 저장합니다.");
    expect(text).not.toContain("기간이 늘어날 수 있습니다");
    expect(text).toContain("AI 질문과 답, 나에 대한 알림, 마감 연장 시각.");
    expect(text).toContain("작업 기록, 알림, 마감 연장 시각.");
  });

  it("사진 파일이 지워지는 때를 안내와 교사 설명서가 같게 적는다", () => {
    const when = "보통 바로 지워집니다. 실패하면 자동으로 다시 지우며, 하루 남짓 걸릴 수 있습니다.";
    expect(text.split(when)).toHaveLength(3); // 「사진」 항목과 「지우기와 백업」
    expect(read("docs/manual/teacher.md")).toContain(`사진 파일은 ${when}`);
    expect(ORPHAN_AGE_MS).toBe(24 * 3600_000); // "하루 남짓"의 근거
    expect(text).not.toContain("24시간");
  });

  it("밖으로 나가는 곳과 문의 방법을 적고, 연락처는 넣지 않는다", () => {
    for (const phrase of ["Anthropic", "미국", "YouTube", "Vimeo", "구글 문서", "서버를 맡을 회사는 아직 정해지지 않았습니다", "담당 선생님께 말하세요", "내 작성 자료 내려받기", "어떤 문제를 언제 얼마나 봤는지"]) {
      expect(text, phrase).toContain(phrase);
    }
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.\w+|\d{2,3}-\d{3,4}-\d{4}/);
  });
});
