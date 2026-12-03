import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireOwner } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { addClosure, listClosures, parseClosure } from "@/modules/courses/school-closures";

type Context = { params: Promise<{ id: string }> };

// 학년도의 휴업일 기간(방학·공휴일·재량휴업일): owner만(ADR 0024 4·6절). 남은 수업일 계산에서 이 날들이 빠진다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireOwner();
  return jsonNoStore(await listClosures(pathId((await params).id, "학년도")));
});

// 본문 `{startsOn, endsOn, title}`(YYYY-MM-DD). 학년도 밖 날짜 400, 읽기 전용 학년도 409 read_only. 기간이 겹치는 것은 허용한다(합집합).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  const closure = await addClosure(teacherId, pathId((await params).id, "학년도"), parseClosure(await readAuthJson(req)));
  return jsonNoStore({ closure }, 201);
});
