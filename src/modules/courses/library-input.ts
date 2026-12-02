import { bodyId, invalid, onlyKeys } from "./input";

// 공유 라이브러리 복사 요청(ADR 0018 2절, 이슈 #55): { kind: material|unit|template|problem, id, targetUnitId? }.
// targetUnitId는 문항 복사에만 쓰고(내 소단원), 자료·소단원 복사는 요청의 강좌 전체가 대상이라 쓸 수 없다. 대상 소단원이 내 강좌의 것인지는 서비스가 정한다(아니면 403).

export type LibraryCopyRequest = { kind: "material"; id: string } | { kind: "unit"; id: string } | { kind: "template"; id: string } | { kind: "problem"; id: string; targetUnitId: string };

export function parseLibraryCopy(body: Record<string, unknown>): LibraryCopyRequest {
  onlyKeys(body, ["kind", "id", "targetUnitId"]);
  const id = bodyId(body.id, "원본 id");
  if (body.kind === "problem") return { kind: "problem", id, targetUnitId: bodyId(body.targetUnitId, "targetUnitId") };
  if (body.kind !== "material" && body.kind !== "unit" && body.kind !== "template") throw invalid("kind는 material, unit, template, problem 중 하나여야 합니다.");
  if (body.targetUnitId !== undefined) throw invalid("targetUnitId는 문항 복사에만 쓸 수 있습니다.");
  return { kind: body.kind, id };
}
