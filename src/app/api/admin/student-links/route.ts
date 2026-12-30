import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId, invalid, onlyKeys, textField } from "@/modules/courses/input";
import { linkOverview, linkStudents } from "@/modules/courses/links";

const MAX_GROUPS = 200;
const MAX_GROUP_SIZE = 10;
const MAX_BODY_BYTES = 128 * 1024;

// 두 과목 학생 묶기(ADR 0038). 강좌가 여럿이라 가드는 requireTeacher()이고, 서비스가 내 강좌 조건을 건다.
export const GET = apiRoute(async (req: Request) => {
  const { teacherId } = await requireTeacher();
  return jsonNoStore(await linkOverview(teacherId, bodyId(new URL(req.url).searchParams.get("schoolYearId"), "학년도")));
});

/** 본문 `{groups: [[{id, name}, ...], ...]}`: 교사가 확인한 묶음들. name은 화면에서 본 이름이다. */
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireTeacher();
  const body = await readAuthJson(req, { maxBytes: MAX_BODY_BYTES });
  onlyKeys(body, ["groups"]);
  const { groups } = body;
  const sized = (g: unknown): g is unknown[] => Array.isArray(g) && g.length >= 2 && g.length <= MAX_GROUP_SIZE;
  if (!Array.isArray(groups) || groups.length === 0 || groups.length > MAX_GROUPS || !groups.every(sized)) throw invalid("묶을 학생을 두 명 이상 골라 주세요.");
  const checked = groups.map((g) =>
    g.map((pick) => {
      const p = (pick ?? {}) as Record<string, unknown>;
      return { id: bodyId(p.id, "학생"), name: textField(p, "name", "이름", 100) };
    }),
  );
  if (new Set(checked.flat().map((p) => p.id)).size !== checked.flat().length) throw invalid("같은 학생을 두 번 골랐습니다.");
  await linkStudents(teacherId, checked);
  return jsonNoStore({ ok: true });
});
