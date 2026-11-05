// 시드를 자식 프로세스로 돌리는 시험용 preload(`node --import tsx --import <이 파일> scripts/seed.ts`).
// 시드의 구글 문서 링크 첨부(attachLink → checkGdocPublic)는 전역 fetch로 docs.google.com에 HEAD를 보낸다. 시험은 실제 네트워크 요청을 하지 않는다:
// 구글 문서 preview 주소는 200(공개)으로 답하고, 그 밖의 요청은 던진다(시드가 다른 외부 요청을 하게 되면 시험이 알려 준다).
const GDOC_PREVIEW = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/[A-Za-z0-9_-]+\/preview$/;

globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!GDOC_PREVIEW.test(url)) throw new Error(`시드 시험에서 허용하지 않는 외부 요청: ${url}`);
  return new Response(null, { status: 200 });
};
