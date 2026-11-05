import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys } from "@/modules/courses/input";
import { idList } from "@/modules/problems/input";
import { reorderUnits } from "@/modules/problems/units";

type Context = { params: Promise<{ courseId: string }> };

// 소단원 순서 변경: 강좌의 모든 소단원 id를 새 순서로 보낸다(빠진 id가 있으면 409).
export const PUT = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["ids"]);
  await reorderUnits(teacherId, (await params).courseId, idList(body));
  return jsonNoStore({ ok: true });
});
