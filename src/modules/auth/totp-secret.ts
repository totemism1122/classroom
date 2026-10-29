import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// TOTP 비밀 암호화: AES-256-GCM. 키는 환경변수 TOTP_ENC_KEY(32바이트, base64). 키를 잃으면 모든 교사의 TOTP를 다시 등록해야 한다.
// 저장 형식: "v1.<iv>.<암호문>.<태그>" (각각 base64url). IV 12바이트는 매번 새로 뽑는다.
// aad(추가 인증 데이터)에는 교사 id를 넣어, 다른 교사 행의 암호문을 복사해 붙여도 복호화되지 않게 한다.

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function encryptionKey(): Buffer {
  const raw = process.env.TOTP_ENC_KEY;
  if (!raw) throw new Error("TOTP_ENC_KEY 환경변수가 설정되어 있지 않습니다.");
  // 32바이트의 base64는 43자 + 패딩 '='. Buffer.from은 base64가 아닌 문자를 조용히 건너뛰므로 형식을 먼저 확인한다.
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(raw)) throw new Error(`TOTP_ENC_KEY는 base64로 인코딩한 ${KEY_BYTES}바이트 값이어야 합니다.`);
  return Buffer.from(raw, "base64");
}

export function encryptSecret(plain: string, aad: string): string {
  const key = encryptionKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), body.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** 키·aad가 맞지 않거나 변조됐거나 형식이 틀리면 throw한다. */
export function decryptSecret(blob: string, aad: string): string {
  const key = encryptionKey();
  const parts = blob.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error("TOTP 비밀 암호문 형식이 올바르지 않습니다.");
  const iv = Buffer.from(parts[1], "base64url");
  const body = Buffer.from(parts[2], "base64url");
  const tag = Buffer.from(parts[3], "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("TOTP 비밀 암호문 형식이 올바르지 않습니다.");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
