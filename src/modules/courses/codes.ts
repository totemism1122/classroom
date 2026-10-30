import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { generateCode, hashCode } from "@/modules/auth/code";
import { hashGate } from "@/modules/auth/student-login";

// 학생 코드 발급 도구. 평문 코드는 이 모듈의 반환값에만 있고 호출한 서비스가 응답으로만 돌려준다(DB·audit·로그에 남기지 않는다).

export type IssuedCode = { code: string; codeHash: string };

/** Argon2id 1회가 19MiB를 쓰므로(ADR 0008) 한꺼번에 계산하는 수를 제한한다(로그인과 공유하는 hashGate가 전체 상한을 맡는다). */
const HASH_BATCH = 4;
const MAX_ATTEMPTS = 5;

/**
 * 서로 다르고 DB에도 없는 코드 count개를 만든다. 해시가 겹치면 그 코드만 버리고 다시 뽑는다(ADR 0008).
 * 확인과 저장 사이의 경합은 호출한 쪽이 withNewCodes로 다시 시도한다.
 */
export async function issueCodes(count: number): Promise<IssuedCode[]> {
  const issued: IssuedCode[] = [];
  const seen = new Set<string>();
  while (issued.length < count) {
    const candidates: IssuedCode[] = [];
    const need = count - issued.length;
    for (let done = 0; done < need; done += HASH_BATCH) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(HASH_BATCH, need - done) }, async () => {
          const code = generateCode();
          // 로그인과 같은 동시 실행 상한을 거친다(발급이 로그인 CPU·메모리를 독점하지 않게)
          return { code, codeHash: await hashGate.run(() => hashCode(code)) };
        }),
      );
      candidates.push(...batch);
    }
    const taken = new Set(
      (await db.student.findMany({ where: { codeHash: { in: candidates.map((c) => c.codeHash) } }, select: { codeHash: true } })).map((s) => s.codeHash),
    );
    for (const candidate of candidates) {
      if (taken.has(candidate.codeHash) || seen.has(candidate.codeHash)) continue;
      seen.add(candidate.codeHash);
      issued.push(candidate);
    }
  }
  return issued;
}

/** 코드 해시 unique 위반인가 (번호 중복 등 다른 unique와 구분한다). */
export function isCodeHashConflict(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && JSON.stringify(error.meta ?? {}).includes("code_hash");
}

/**
 * 코드를 먼저 만든 뒤 run(codes)을 실행한다. 저장 중 code_hash가 겹치면(동시 발급) 코드를 새로 만들어 다시 실행한다.
 * run은 여러 번 실행될 수 있으므로 한 번의 트랜잭션 안에서 끝나야 한다.
 */
export async function withNewCodes<T>(count: number, run: (codes: IssuedCode[]) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const codes = await issueCodes(count);
    try {
      return await run(codes);
    } catch (error) {
      if (!isCodeHashConflict(error) || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}
