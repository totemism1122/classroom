/** `ms` 뒤에 중단되는 신호. 답이 오지 않는 요청을 풀어 준다(이슈 319·361). */
export function abortAfter(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
