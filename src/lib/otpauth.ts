// otpauth URI에서 수동 입력용 비밀(base32)을 꺼낸다. URI는 서버 응답에서만 오며 화면 밖(저장소·외부 서비스)으로 내보내지 않는다.
export function secretFromOtpauthUri(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "otpauth:") return null;
    return url.searchParams.get("secret") || null;
  } catch {
    return null;
  }
}

/** 손으로 옮겨 적기 쉽게 4자씩 끊는다. */
export function groupSecret(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(" ") ?? secret;
}
