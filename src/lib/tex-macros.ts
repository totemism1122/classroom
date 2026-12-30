/**
 * KaTeX가 매크로를 정의·재정의하는 명령. 정의가 있으면 2,000자 입력이 수십 MB 출력으로 펼쳐질 수 있어(글자 수 상한은 입력만 잰다) 수식에서는 쓸 수 없다.
 * \csname은 `\csname def\endcsname`으로 \def를 만들 수 있어 함께 막는다. 이름이 @로 시작하는 명령은 KaTeX 내부 매크로(\@newcommand 등)라 모두 막는다.
 */
const MACRO_DEFINING_COMMANDS = new Set(["def", "gdef", "edef", "xdef", "let", "futurelet", "newcommand", "renewcommand", "providecommand", "global", "csname", "endcsname"]);

// KaTeX의 낱말 나누기와 같은 규칙이다: %는 줄 끝까지 주석, 백슬래시 + [a-zA-Z@]+는 제어 낱말(가장 긴 글자열), 백슬래시 + 한 글자는 제어 기호(`\\` `\%` `\ ` …).
// 그래서 주석 안의 \def, `\ def`(제어 공백 + 글자), `\\def`(줄바꿈 + 글자), `\%def`는 정의가 아니고 `\def%주석` `\def \a`처럼 낱말 사이에 끼운 것은 정의다.
const TEX_TOKEN = /%[^\n]*\n?|\\[a-zA-Z@]+|\\[^]|[^\\%]+/gu;

export function definesMacro(math: string): boolean {
  for (const [token] of math.matchAll(TEX_TOKEN)) {
    if (token.length < 2 || token[0] !== "\\") continue;
    const name = token.slice(1);
    if (name.startsWith("@") || MACRO_DEFINING_COMMANDS.has(name)) return true;
  }
  return false;
}
