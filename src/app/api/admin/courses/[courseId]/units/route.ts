import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys, textField } from "@/modules/courses/input";
import { createUnit, listUnits } from "@/modules/problems/units";

type Context = { params: Promise<{ courseId: string }> };

// 소단원 목록(내 강좌, 문항 수 포함)과 추가. 순서는 맨 끝에 붙는다(바꾸려면 PUT units/order).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore({ units: await listUnits(teacherId, (await params).courseId) });
});

export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["chapter", "section", "title"]);
  const input = {
    chapter: textField(body, "chapter", "대단원", 100),
    section: textField(body, "section", "소단원 표기", 20),
    title: textField(body, "title", "소단원 제목", 100),
  };
  return jsonNoStore({ unit: await createUnit(teacherId, (await params).courseId, input) }, 201);
});
