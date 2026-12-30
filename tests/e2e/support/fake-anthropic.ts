import { createServer } from "node:http";

// E2E 전용 가짜 Anthropic API 서버(이슈 #149). 앱은 평소와 똑같이 SDK로 부르고, 하네스(run.ts)가 앱의 ANTHROPIC_BASE_URL만 이 서버로 돌린다.
// 그래서 앱 코드에는 시험 모드·가짜 클라이언트가 없고, 운영에서 가짜 응답이 켜질 길이 없다(환경변수 하나로 켜지는 분기가 없다).
// GET /requests: 받은 POST 본문(최근 50건, 오래된 것부터)을 JSON 배열로 돌려준다. 시험이 앱이 보낸 시스템 프롬프트(교사 지침이 들어갔는지)를 확인하는 데 쓴다. 학생 이름·번호는 본문에 없다.
// POST /v1/messages(stream): 고정 답을 두 조각으로 보내되 사이에 FAKE_ANTHROPIC_GAP_MS(기본 1500ms)를 둬, 시험이 "스트리밍 중"인 화면을 볼 수 있게 한다.

const port = Number(process.env.FAKE_ANTHROPIC_PORT);
if (!Number.isInteger(port)) throw new Error("FAKE_ANTHROPIC_PORT가 없습니다.");
const gap = Number(process.env.FAKE_ANTHROPIC_GAP_MS ?? 1500);

const FIRST_PART = "맞는 부분은 양변에 같은 수를 더한 것입니다. ";
const SECOND_PART = "이제 x만 남기려면 어떻게 하면 좋을까요?";

// 마지막 질문에 MATH_MARK가 있으면 수식·금액·HTML·금지 명령이 섞인 답을 보낸다(이슈 308). 첫 조각은 둘째 수식이 닫히기 전에 끊는다.
const MATH_MARK = "[수식 시험]";
const MATH_FIRST_PART = "먼저 $x+1=3$을 봅니다. 값은 $5에서 $10 사이이고 $$x=";
const MATH_SECOND_PART = "\\frac{4}{2}$$ 입니다. <img src=x onerror=alert(1)> **굵게** $\\href{javascript:alert(1)}{누르기}$ $\\frac{1}$";

// SHAPE_MARK면 키 큰 문장 속 수식, 따로 한 줄 수식, 좁은 화면에서 넘치는 수식을 보낸다(이슈 308 리뷰: 줄 맞춤·빈 줄·가로 밀기).
const SHAPE_MARK = "[수식 모양]";
const WIDE = "\\underbrace{a+b+c+d+e+f+g+h+i+j+k+l}_{12}";
const SHAPE_FIRST_PART = "분수 $\\dfrac{1}{2}$ 와 합 $\\displaystyle\\sum_{k=1}^{n}k$ 입니다.\n이어서\n$$x=1$$\n다음 글 ";
const SHAPE_SECOND_PART = `$${WIDE}$ 그리고\n\n$$${WIDE}$$`;

// COVER_MARK면 자리 없이 말풍선 밖을 덮는 수식(왼쪽·아래, 위·오른쪽)을 보낸다.
const COVER_MARK = "[수식 덮기]";
const COVER_FIRST_PART = "덮기 $\\kern-20em\\rule[-20em]{20em}{20em}$ ";
const COVER_SECOND_PART = "그리고 $\\smash{\\rule{20em}{20em}}$ 끝";

const received: unknown[] = [];
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.end("ok");
    return;
  }
  if (req.method === "GET" && req.url === "/requests") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(received));
    return;
  }
  if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", async () => {
    let marked = "";
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: { content?: unknown }[] };
      marked = JSON.stringify(body.messages?.at(-1)?.content ?? "");
      received.push(body);
      if (received.length > 50) received.shift();
    } catch {
      // JSON이 아니어도 가짜 응답은 보낸다
    }
    const [first, second] = marked.includes(MATH_MARK) ? [MATH_FIRST_PART, MATH_SECOND_PART] : marked.includes(SHAPE_MARK) ? [SHAPE_FIRST_PART, SHAPE_SECOND_PART] : marked.includes(COVER_MARK) ? [COVER_FIRST_PART, COVER_SECOND_PART] : [FIRST_PART, SECOND_PART];
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const write = (event: string, data: unknown) => res.write(sse(event, data));
    write("message_start", {
      type: "message_start",
      message: { id: "msg_fake", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 800, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
    });
    write("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    write("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: first } });
    await sleep(gap);
    write("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: second } });
    write("content_block_stop", { type: "content_block_stop", index: 0 });
    write("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 60 } });
    write("message_stop", { type: "message_stop" });
    res.end();
  });
}).listen(port, "127.0.0.1", () => console.log(`FAKE_ANTHROPIC_READY ${port}`));
