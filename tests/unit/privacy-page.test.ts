import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPage from "@/app/privacy/page";
import { AI_HISTORY_TURNS } from "@/modules/ai/constants";
import { REMEMBER_HARD_MS, REMEMBER_IDLE_MS, REMEMBER_MAX_DEVICES } from "@/modules/auth/remember";
import { DID_MAX_AGE_SECONDS } from "@/modules/auth/device";
import { STUDENT_SESSION_SECONDS } from "@/modules/auth/session";
import { PENDING_TTL_MS } from "@/modules/sheets/client/offline-store";
import { RETENTION_TARGETS } from "../../worker/src/retention";

// 개인정보 처리 안내(/privacy, 이슈 185). 안내의 저장 항목·기간이 스키마·코드와 어긋나면 실패한다.

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const text = renderToStaticMarkup(createElement(PrivacyPage)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

// 안내 문구가 다루는 학생 데이터의 표와 열. 이름이 id·…Id·createdAt·updatedAt인 연결·시각 열은 보지 않는다.
// 이 목록과 스키마가 다르면: src/app/privacy/page.tsx의 문구(저장하는 것·이유·보는 사람·지우는 때)를 먼저 확인하고 고친 뒤 여기를 맞춘다.
const COVERED: Record<string, string[]> = {
  Student: ["number", "name", "codeHash", "codeIssuedAt", "status"],
  Session: ["tokenHash", "expiresAt", "lastSeenAt", "revokedAt"],
  RememberToken: ["selector", "validatorHash", "prevValidatorHash", "deviceLabel", "lastUsedAt", "expiresAt", "hardExpiresAt", "revokedAt"],
  LoginAttempt: ["key", "failCount", "windowStartedAt", "lockedUntil"],
  Notification: ["kind", "body", "readAt"],
  AuditLog: ["actorType", "action", "target", "meta"],
  SheetEntry: ["dataJson", "teacherJson", "status", "version", "score", "submittedAt", "gradedAt", "reopenedAt", "lastSavedAt"],
  SheetEntryVersion: ["version", "dataJson", "teacherJson", "status", "score", "submittedAt", "gradedAt", "reason"],
  EntryAttachment: ["columnKey", "storageKey", "originalName", "mime", "size", "sha256"],
  CellNote: ["columnKey", "body"],
  AiThread: [],
  AiMessage: ["role", "content", "inputTokens", "outputTokens", "costUsd"],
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
    models.filter(holdsStudentData).map((m) => [m.name, m.fields.filter((f) => !modelNames.has(f.type) && !/^(id|createdAt|updatedAt)$|Id$/.test(f.name)).map((f) => f.name)]),
  );
}

describe("개인정보 처리 안내 (이슈 185)", () => {
  it("학생 데이터 표·열이 안내를 확인한 목록과 같다 (다르면 page.tsx 문구를 확인한다)", () => {
    expect(studentTables(read("prisma/schema.prisma"))).toEqual(COVERED);
  });

  it("검사기 자체: 학생을 가리키는 새 표와 새 열은 잡는다", () => {
    const found = studentTables("model Extra {\n  id String\n  studentId String\n  memo String\n}\nmodel Other {\n  id String\n  note String\n}\n");
    expect(found).toEqual({ Extra: ["memo"] });
  });

  it("안내의 보관 기간·횟수가 코드의 값과 같다", () => {
    const days = (ms: number) => ms / 86_400_000;
    const kept = Object.fromEntries(RETENTION_TARGETS.map((t) => [t.name, t.days]));
    expect(kept).toEqual({ audit: 365, notifications: 90, ai_messages: 365, ai_threads: 365 });
    const backup = read("scripts/backup.sh");
    const keep = (name: string) => new RegExp(`conf ${name} (\\d+)`).exec(backup)![1];
    for (const phrase of [
      `${STUDENT_SESSION_SECONDS / 3600}시간`,
      `마지막으로 쓴 날부터 ${days(REMEMBER_IDLE_MS)}일`,
      `길어도 ${days(REMEMBER_HARD_MS)}일`,
      `${REMEMBER_MAX_DEVICES}대`,
      `${DID_MAX_AGE_SECONDS / (365 * 86_400)}년 동안 남습니다`,
      `${days(PENDING_TTL_MS)}일`,
      `최근 ${AI_HISTORY_TURNS}번`,
      `작업 기록은 ${kept.audit}일이 지나면`,
      `읽은 알림은 읽은 지 ${kept.notifications}일이 지나면`,
      `질문과 답은 ${kept.ai_messages}일이 지나면`,
      `데이터베이스 백업은 최근 ${keep("BACKUP_KEEP")}개`,
      `사진·파일 백업은 최근 ${keep("BACKUP_KEEP_FILES")}개`,
    ]) {
      expect(text, phrase).toContain(phrase);
    }
  });

  it("밖으로 나가는 곳과 문의 방법을 적고, 연락처는 넣지 않는다", () => {
    for (const phrase of ["Anthropic", "미국", "YouTube", "Vimeo", "구글 문서", "서버를 맡을 회사는 아직 정해지지 않았습니다", "담당 선생님께 말하세요", "내 작성 자료 내려받기", "어떤 문제를 언제 얼마나 봤는지"]) {
      expect(text, phrase).toContain(phrase);
    }
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.\w+|\d{2,3}-\d{3,4}-\d{4}/);
  });
});
