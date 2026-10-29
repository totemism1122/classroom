import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

// 연결은 첫 쿼리 때 맺어지므로 DATABASE_URL 없이도 import(빌드)는 성공한다.
//
// 풀과 트랜잭션 시간은 "수업 시작 때 학생 30명이 한꺼번에 로그인"하는 상황을 기준으로 정했다.
// - 풀 max 10: 로그인 하나는 Argon2id 해시(프로세스 안 동시 4개, ADR 0012)를 끝낸 뒤에야 트랜잭션을 열고,
//   트랜잭션은 수십 ms다. 해시 대기열이 요청을 줄 세우므로 동시에 열리는 트랜잭션은 10개 안쪽이다.
//   앱과 worker 각각 10개여도 PostgreSQL 기본 max_connections(100) 안에 충분히 들어간다.
// - maxWait 10초: 연결을 기다리는 시간. Prisma 기본 2초는 30명이 몰리면 정상 요청이 "Unable to start a transaction"으로
//   실패한다. 학생에게 실패 화면을 보이는 것보다 몇 초 느린 쪽이 낫다.
// - timeout 15초: 트랜잭션 하나가 쥘 수 있는 최대 시간. 잠금 대기(회전·도난 처리 경합)로 길어져도 풀을 오래 막지 않고,
//   교착 감지(1초)와 재시도 여지를 남긴다.
export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 10 }),
    transactionOptions: { maxWait: 10_000, timeout: 15_000 },
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
