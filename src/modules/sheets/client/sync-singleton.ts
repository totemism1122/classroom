// 브라우저에서 하나만 쓰는 PendingSync(열린 그리드의 저장기와 전체 전송이 같은 객체를 봐야 한다).
import { createHttpTransport, fetchMyEntries } from "./http";
import { browserPendingStore } from "./offline-store";
import { PendingSync } from "./sync";
import { browserWriterLocks } from "./writer-locks";

let instance: PendingSync | null = null;

export function getPendingSync(): PendingSync {
  instance ??= new PendingSync({ store: browserPendingStore(), transportFor: createHttpTransport, fetchEntries: fetchMyEntries, locks: browserWriterLocks() });
  return instance;
}
