// 첫 owner 교사를 만든다 (ADR 0014). 웹 가입 화면은 없다. 운영 서버에서도 쓰는 도구라 production 보호 검사는 두지 않는다.
// 사용법: tsx --env-file-if-exists=.env scripts/create-teacher.ts [--email 주소] [--password 비밀번호]
//   생략하면 프롬프트로 묻는다(비밀번호는 화면에 표시하지 않는다). 환경변수 TEACHER_PASSWORD도 쓸 수 있다.
//   --password는 셸 기록에 남으므로 프롬프트나 TEACHER_PASSWORD를 권한다.
// TOTP를 등록하고 otpauth URI를 이 터미널에 한 번만 출력한다(어디에도 저장하지 않는다). 이미 owner가 있으면 거부한다.
// 동료 교사는 owner가 POST /api/admin/teachers로 초대한다.
// owner 복구(TOTP 분실 등): tsx --env-file-if-exists=.env scripts/create-teacher.ts --recover <이메일>
//   (SESSION_SECRET이 필요하다: 이메일 로그인 잠금 키를 지우는 데 쓴다. .env에 있다.)
//   새 임시 비밀번호를 터미널에 한 번 출력하고 세션·TOTP·pending 비밀을 폐기한다(다음 로그인에서 비밀번호 변경 + TOTP 재등록). 웹 경로는 없다.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { hashPassword, validateNewPassword } from "@/modules/auth/password";
import { recoverOwner } from "@/modules/auth/teacher-accounts";
import { normalizeEmail } from "@/modules/auth/teacher-login";
import { buildOtpauthUri, generateTotpSecret } from "@/modules/auth/totp";
import { encryptSecret } from "@/modules/auth/totp-secret";

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class UserError extends Error {}

async function ask(question: string, hidden: boolean): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  try {
    const answer = rl.question(question); // 질문은 먼저 출력하고, 입력 에코만 막는다
    muted = hidden;
    return await answer;
  } finally {
    rl.close();
    if (hidden) process.stdout.write("\n");
  }
}

async function readPassword(given: string | undefined): Promise<string> {
  if (given !== undefined) return given;
  const first = await ask("비밀번호(12자 이상): ", true);
  const second = await ask("비밀번호 확인: ", true);
  if (first !== second) throw new UserError("두 비밀번호가 다릅니다.");
  return first;
}

async function recover(email: string) {
  const issued = await recoverOwner(email, new Date());
  console.log(`owner 교사 ${email}의 세션과 TOTP를 폐기하고 임시 비밀번호를 발급했습니다(7일 유효).`);
  console.log("이 화면에서 한 번만 표시되며 다시 볼 수 없습니다. 다음 로그인에서 새 비밀번호를 정하고 TOTP를 다시 등록하세요.");
  console.log(`임시 비밀번호: ${issued.tempPassword}`);
}

async function main() {
  const { values } = parseArgs({ options: { email: { type: "string" }, password: { type: "string" }, recover: { type: "string" } } });
  if (values.recover !== undefined) return recover(normalizeEmail(values.recover));
  const email = normalizeEmail(values.email ?? (await ask("이메일: ", false)));
  if (!EMAIL_SHAPE.test(email) || email.length > 254) throw new UserError("이메일 형식이 올바르지 않습니다.");
  const password = await readPassword(values.password ?? process.env.TEACHER_PASSWORD);
  const policy = validateNewPassword(password);
  if (!policy.ok) throw new UserError(policy.message);

  const id = randomUUID();
  const secret = generateTotpSecret();
  const totpSecretEnc = encryptSecret(secret, id); // TOTP_ENC_KEY가 없거나 잘못되면 여기서 멈춘다(DB를 건드리기 전)
  const passwordHash = await hashPassword(password);

  await db.$transaction(async (tx) => {
    if ((await tx.teacher.count({ where: { role: "owner" } })) > 0) {
      throw new UserError("이미 owner 교사가 있습니다. 동료 교사는 owner가 교사 초대(POST /api/admin/teachers)로 추가하세요.");
    }
    if ((await tx.teacher.count({ where: { email } })) > 0) throw new UserError("이미 등록된 이메일입니다.");
    await tx.teacher.create({
      data: { id, email, passwordHash, role: "owner", totpSecretEnc, totpEnabledAt: new Date(), mustChangePassword: false },
    });
    await record({ actorType: "system", actorId: null, action: "teacher.create_owner", target: id }, tx);
  });

  console.log(`owner 교사를 만들었습니다: ${email}`);
  console.log("아래 otpauth URI를 인증 앱(Google Authenticator 등)에 등록하세요. 이 화면에서 한 번만 표시되며 다시 볼 수 없습니다.");
  console.log(buildOtpauthUri(email, secret));
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof UserError || error instanceof HttpError ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
