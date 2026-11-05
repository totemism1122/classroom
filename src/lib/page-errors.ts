import { notFound } from "next/navigation";
import { HttpError } from "./errors";

/** 화면용: 서비스가 던진 404(내 강좌 안의 없는 소단원·문항 id)를 not-found 화면으로 바꾼다. 403·그 밖의 오류는 그대로 던진다. */
export async function orNotFound<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) notFound();
    throw error;
  }
}
