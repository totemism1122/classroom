import type { Metadata } from "next";
import { AiGlobalPanel } from "@/components/admin/ai-global-panel";
import { getGlobalAi } from "@/modules/ai/admin";
import { requireOwnerPage } from "@/modules/auth/page-guards";

export const metadata: Metadata = { title: "학교 전체 AI" };

// 첫 줄 가드: owner가 아니면 403 화면.
export default async function AiGlobalPage() {
  await requireOwnerPage();
  return <AiGlobalPanel initial={await getGlobalAi()} />;
}
