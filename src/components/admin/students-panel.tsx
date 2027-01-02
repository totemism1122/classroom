"use client";

import { ArrowRightLeft, KeyRound, Power, PowerOff, Trash2 } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { SteadyInput } from "@/components/steady-input";
import { getJson, patchJson, postEmpty, postJson } from "@/lib/api-client";
import { courseLabel, formatSeoulDateTime, studentLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useClearOnRestore, useLeaveGuard } from "@/lib/use-leave-guard";
import type { ErasurePreview, ErasureResult } from "@/modules/courses/erasure";
import { GuardedLink } from "@/components/shell/guarded-link";
import type { RosterResult } from "@/modules/courses/roster";
import type { LinkedRow, RosterStudent, StudentView } from "@/modules/courses/students";
import { CodeSlips, type Slip } from "./code-slips";
import { ConfirmDialog } from "./confirm-dialog";
import { EraseStudentDialog } from "./erase-student-dialog";
import { LoginLockCard } from "./login-lock-card";
import { MoveStudentDialog } from "./move-student-dialog";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import { RosterImport } from "./roster-import";
import { BTN, BTN_PRIMARY, CARD, INPUT, LABEL, TD, TH } from "./ui";

// 명단 화면(이슈 #9, ADR 0007·0016). 서버가 내 강좌의 명단을 처음 한 번 내려주고, 이후에는 API 응답으로 이 상태를 갱신한다.
// 평문 코드는 발급·재발급·명단 확정 응답을 받아 이 컴포넌트의 상태(codes: 번호 → 코드)에만 둔다(절대 규칙 5).
// 새로고침하거나 화면을 떠나면 사라진다. router.refresh()를 쓰지 않는 이유도 같다(서버 데이터에는 코드가 없다).
// 학생을 빼는 기본은 비활성화다. 삭제 요청을 받은 비활성 학생만 영구 삭제한다(ADR 0028).

export type TargetCourse = { id: string; label: string };
export type CourseHeader = { id: string; subject: string; grade: number; classNo: number; year: number; readOnly: boolean };

type Props = { course: CourseHeader; initialStudents: RosterStudent[]; targets: TargetCourse[] };
type Pending = { kind: "reissue" | "deactivate"; student: StudentView } | null;

/** 좁아지면 낱말(날짜·시각) 사이에서만 줄을 바꾼다. */
const Unbroken = ({ parts }: { parts: string[] }) =>
  parts.map((part, index) => (
    <span key={index}>
      {index > 0 && " "}
      <span className="whitespace-nowrap">{part}</span>
    </span>
  ));

const LEAVE_MESSAGE = "발급한 코드 쪽지가 사라집니다. 인쇄하지 않았다면 이 화면에 머물러 주세요. 떠날까요?";

export function StudentsPanel({ course, initialStudents, targets }: Props) {
  const [students, setStudents] = useState(initialStudents);
  // 켜면 접속 기록이 없는 학생부터, 그다음 오래 접속하지 않은 순서
  const [bySeen, setBySeen] = useState(false);
  const [codes, setCodes] = useState<Record<number, string>>({});
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [slotCount, setSlotCount] = useState("25");
  const [busy, setBusy] = useState(false);
  const hydrated = useHydrated(); // 인원 수 폼은 하이드레이션이 끝나야 입력·제출할 수 있다(이슈 #24)
  const [pending, setPending] = useState<Pending>(null);
  // 재발급 확인창: 묶인 과목(null이면 아직 읽는 중)과 함께 재발급 선택, 그 과목의 쪽지(ADR 0038)
  const [linkedRows, setLinkedRows] = useState<LinkedRow[] | null>(null);
  const [withLinked, setWithLinked] = useState(false);
  const [linkedSlips, setLinkedSlips] = useState<Slip[]>([]);
  // 재발급 확인창을 열거나 닫을 때마다 올린다. 늦게 온 묶인 과목 응답이 다른 학생의 창에 들어가지 않게 한다.
  const reissueAsk = useRef(0);
  const [moving, setMoving] = useState<StudentView | null>(null);
  const [erasing, setErasing] = useState<ErasurePreview | null>(null);
  const [erased, setErased] = useState<ErasureResult[]>([]);

  const base = `/api/admin/courses/${course.id}/students`;
  const label = courseLabel(course);
  const readOnly = course.readOnly;
  const rows = bySeen ? [...students].sort((a, b) => (a.lastSeenAt ?? "").localeCompare(b.lastSeenAt ?? "") || a.number - b.number) : students;
  useLeaveGuard(Object.keys(codes).length > 0 || linkedSlips.length > 0 ? LEAVE_MESSAGE : null);
  // 뒤로 가기 캐시에서 되살아나면 메모리의 코드도 비운다
  useClearOnRestore(
    useCallback(() => {
      setCodes({});
      setLinkedSlips([]);
    }, []),
  );

  const slips: Slip[] = useMemo(
    () =>
      Object.entries(codes)
        .map(([number, code]) => ({ number: Number(number), code, name: students.find((s) => s.number === Number(number))?.name ?? null }))
        .sort((a, b) => a.number - b.number),
    [codes, students],
  );

  const ok = (text: string) => setMessage({ kind: "ok", text });
  const fail = (text: string) => setMessage({ kind: "error", text });
  const addCodes = (issued: { number: number; code: string }[]) =>
    setCodes((current) => ({ ...current, ...Object.fromEntries(issued.map((i) => [i.number, i.code])) }));

  const reload = async () => {
    const result = await getJson<{ students: RosterStudent[] }>(base);
    if (result.ok) setStudents(result.data.students);
    else fail("명단을 다시 불러오지 못했습니다. 화면을 새로고침하면 발급한 코드 쪽지가 사라지니, 먼저 인쇄해 주세요.");
  };

  const issueSlots = async (event: React.FormEvent) => {
    event.preventDefault();
    const count = Number(slotCount);
    if (!Number.isInteger(count) || count < 1 || count > 99) {
      fail("인원 수는 1~99 사이의 정수로 입력해 주세요.");
      return;
    }
    setBusy(true);
    const result = await postJson<{ created: { number: number; code: string }[]; existing: number[] }>(`${base}/slots`, { count });
    if (!result.ok) {
      setBusy(false);
      fail(result.message ?? "슬롯을 발급하지 못했습니다. 다시 시도해 주세요.");
      return;
    }
    addCodes(result.data.created);
    await reload();
    setBusy(false);
    ok(
      result.data.created.length === 0
        ? `1~${count}번이 모두 이미 있어 새로 발급하지 않았습니다.`
        : `${result.data.created.length}개를 발급했습니다.${result.data.existing.length > 0 ? ` 이미 있는 ${result.data.existing.length}개 번호는 그대로 두었습니다.` : ""}`,
    );
  };

  const rosterApplied = async (result: RosterResult, unseen: RosterResult["renamed"]) => {
    addCodes(result.added);
    await reload();
    const changed = result.renamed.filter((r) => r.from !== null).length;
    const text =
      `명단을 반영했습니다. 새 번호 ${result.added.length}명, 이름 붙임 ${result.renamed.length - changed}명 · 이름 변경 ${changed}명, 변경 없음 ${result.unchanged}명.` +
      (result.missing.length > 0 ? ` 명단에 없는 번호 ${result.missing.length}개는 그대로 두었습니다.` : "") +
      (result.unlinked > 0 ? ` 이름이 바뀐 ${result.unlinked}명은 두 과목 묶음에서 빠졌습니다. 같은 학생이면 「두 과목 학생 묶기」에서 다시 묶어 주세요.` : "");
    if (unseen.length === 0) ok(text);
    else fail(`${text} 미리보기에 없던 이름 변경이 있습니다: ${unseen.map((r) => `${r.number}번(이전 이름 ${r.from})`).join(", ")}. 기록과 코드는 이전 학생의 것이 그대로 남으니 확인해 주세요.`);
  };

  const openReissue = async (student: StudentView) => {
    setPending({ kind: "reissue", student });
    setLinkedRows(null);
    setWithLinked(false);
    const ask = ++reissueAsk.current;
    const result = await getJson<{ linked: LinkedRow[] }>(`${base}/${student.id}/reissue`);
    if (ask !== reissueAsk.current) return;
    if (result.ok) setLinkedRows(result.data.linked);
    else {
      setPending(null);
      fail(result.message ?? "묶인 과목을 확인하지 못했습니다. 다시 시도해 주세요.");
    }
  };

  const confirmPending = async () => {
    if (!pending) return;
    const { kind, student } = pending;
    setBusy(true);
    if (kind === "reissue") {
      const result = await postEmpty<{ student: StudentView; code: string; linked: (LinkedRow & { code: string })[] }>(`${base}/${student.id}/reissue${withLinked ? "?linked=1" : ""}`);
      if (result.ok) {
        addCodes([{ number: result.data.student.number, code: result.data.code }]);
        const others = result.data.linked.map(({ courseLabel: other, number, name, code }) => ({ courseLabel: other, number, name, code }));
        setLinkedSlips((current) => [...current.filter((c) => !others.some((o) => o.courseLabel === c.courseLabel && o.number === c.number)), ...others]);
        setStudents((rows) => rows.map((s) => (s.id === student.id ? { ...s, ...result.data.student } : s)));
        const linkedNote = others.length > 0 ? ` 묶인 과목(${others.map((o) => o.courseLabel).join(", ")})의 코드도 바꿨습니다.` : linkedRows?.length ? " 묶인 과목의 코드는 바꾸지 않았습니다." : "";
        ok(`${student.number}번의 코드를 재발급했습니다. 이전 코드는 쓸 수 없고 로그인된 기기는 로그아웃됩니다.${linkedNote}`);
      } else fail(result.message ?? "재발급하지 못했습니다. 다시 시도해 주세요.");
    } else {
      const result = await patchJson<{ student: StudentView }>(`${base}/${student.id}`, { status: "inactive" });
      if (result.ok) {
        setStudents((rows) => rows.map((s) => (s.id === student.id ? { ...s, ...result.data.student } : s)));
        ok(`${student.number}번을 비활성화했습니다. 로그인된 기기는 로그아웃됩니다.`);
      } else fail(result.message ?? "비활성화하지 못했습니다. 다시 시도해 주세요.");
    }
    setBusy(false);
    setPending(null);
  };

  const moved = (student: StudentView, to: TargetCourse, newNumber: number, unlinked: boolean) => {
    setMoving(null);
    setStudents((rows) => rows.filter((s) => s.id !== student.id));
    setCodes((current) => Object.fromEntries(Object.entries(current).filter(([number]) => Number(number) !== student.number)));
    const renumbered = newNumber === student.number ? "" : ` 새 번호는 ${newNumber}번입니다.`;
    ok(`${student.number}번을 ${to.label}로 옮겼습니다.${renumbered} 코드는 그대로이고, 새 강좌에서 다시 로그인해야 합니다.` + (unlinked ? " 두 과목 묶음에서 빠졌습니다. 같은 학생이면 「두 과목 학생 묶기」에서 다시 묶어 주세요." : ""));
  };

  const activate = async (student: StudentView) => {
    setBusy(true);
    const result = await patchJson<{ student: StudentView }>(`${base}/${student.id}`, { status: "active" });
    setBusy(false);
    if (result.ok) {
      setStudents((rows) => rows.map((s) => (s.id === student.id ? { ...s, ...result.data.student } : s)));
      ok(`${student.number}번을 다시 활성화했습니다.`);
    } else fail(result.message ?? "활성화하지 못했습니다. 다시 시도해 주세요.");
  };

  const openErase = async (student: StudentView) => {
    setBusy(true);
    const result = await getJson<ErasurePreview>(`${base}/${student.id}/erase`);
    setBusy(false);
    if (result.ok) setErasing(result.data);
    else fail(result.message ?? "삭제할 자료를 불러오지 못했습니다. 다시 시도해 주세요.");
  };

  const eraseDone = (result: ErasureResult) => {
    const number = erasing?.student.number;
    setErasing(null);
    setStudents((rows) => rows.filter((s) => s.id !== result.studentId));
    setCodes((current) => Object.fromEntries(Object.entries(current).filter(([n]) => Number(n) !== number)));
    setErased((list) => [...list, result]);
    ok(`${number}번의 자료를 지웠습니다. 파일은 보통 바로 지워지고, 실패하면 하루 남짓 걸립니다.`);
  };

  return (
    <>
      <div className="print:hidden">
        <p className="text-fg-muted">
          <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">
            강좌 목록
          </GuardedLink>
        </p>
        <h1 className="mt-1 text-2xl font-semibold">{label} 명단</h1>
        <p className="mt-1 text-fg-muted">
          {course.year}학년도 · 학생 {students.length}명
        </p>

        {readOnly && (
          <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
            읽기 전용 학년도입니다. 비활성화와 코드 재발급만 할 수 있습니다.
          </p>
        )}

        <PanelMessage message={message} />
        {erased.length > 0 && (
          <div role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3" data-testid="erased-note">
            <p>운영 노트에 아래 값만 적어 두세요(이름·번호는 적지 않습니다). 백업에서 복원하면 이 값으로 다시 지웁니다. 명단 파일을 다시 올리면 지운 번호·이름이 다시 생깁니다.</p>
            <ul className="mt-1 font-mono">
              {erased.map((e) => (
                <li key={e.studentId}>
                  {e.studentId} {e.erasedOn}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <section aria-labelledby="slots-heading" className={CARD}>
            <h2 id="slots-heading" className="text-xl font-semibold">
              인원 수로 번호 발급
            </h2>
            <p className="mt-1 text-fg-muted">출석부가 나오기 전에 1번부터 N번까지 코드를 먼저 발급합니다. 이미 있는 번호는 그대로 둡니다.</p>
            <form onSubmit={issueSlots} className="mt-3 flex flex-wrap items-end gap-2">
              <fieldset disabled={!hydrated} className="contents">
                <label className="flex flex-col gap-1">
                  <span className={LABEL}>인원 수</span>
                  <SteadyInput
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={99}
                    value={slotCount}
                    disabled={readOnly || busy}
                    onChange={setSlotCount}
                    className={`${INPUT} w-28`}
                  />
                </label>
                <button type="submit" disabled={readOnly || busy} className={BTN_PRIMARY}>
                  코드 발급
                </button>
              </fieldset>
            </form>
          </section>

          <RosterImport courseId={course.id} disabled={readOnly || busy} onApplied={rosterApplied} />
        </div>

        <div className="mt-6 overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-cell">
            <caption className="sr-only">{label} 명단</caption>
            <thead>
              <tr>
                <th scope="col" className={`${TH} whitespace-nowrap`}>번호</th>
                <th scope="col" className={TH}>이름</th>
                <th scope="col" className={TH}>상태</th>
                <th scope="col" className={TH}>코드 발급 일시</th>
                <th scope="col" className={TH} aria-sort={bySeen ? "ascending" : undefined}>
                  <button type="button" disabled={!hydrated} onClick={() => setBySeen((on) => !on)} className="inline-flex min-h-touch items-center gap-1 whitespace-nowrap">
                    마지막 접속
                    <span aria-hidden>{bySeen ? "▲" : ""}</span>
                  </button>
                </th>
                <th scope="col" className={TH}>작업</th>
              </tr>
            </thead>
            <tbody>
              {students.length === 0 && (
                <tr>
                  <td colSpan={6} className={`${TD} text-fg-muted`}>
                    아직 학생이 없습니다. 인원 수로 번호를 발급하거나 명단을 올려 주세요.
                  </td>
                </tr>
              )}
              {rows.map((student) => (
                <tr key={student.id} data-testid="student-row">
                  <td className={`${TD} font-mono`}>{student.number}</td>
                  <td className={`${TD} whitespace-nowrap`}>{student.name ?? <span className="text-fg-muted">(이름 없음)</span>}</td>
                  <td className={`${TD} whitespace-nowrap`}>{student.status === "active" ? "활성" : "비활성"}</td>
                  <td className={TD}>
                    <Unbroken parts={formatSeoulDateTime(student.codeIssuedAt).split(" ")} />
                  </td>
                  {/* 세션은 끝난 지 30일 뒤 지워지므로 연도 없이 보여도 지난해와 헷갈리지 않는다 */}
                  <td className={TD}>
                    {student.lastSeenAt ? (
                      <Unbroken parts={`약\u00a0${formatSeoulDateTime(student.lastSeenAt).slice(5)}`.split(" ")} />
                    ) : (
                      <span className="text-fg-muted">
                        <span className="sr-only">최근 접속 </span>
                        <Unbroken parts={["기록", "없음"]} />
                      </span>
                    )}
                  </td>
                  <td className={TD}>
                    {/* 활성 줄의 단추 셋은 한 줄에 둔다(다른 열이 두 줄이 되어도 줄 높이는 같다). 단추는 줄지도 글자가 꺾이지도 않는다 */}
                    <div className={`flex gap-2 [&>button]:shrink-0 [&>button]:whitespace-nowrap ${student.status === "active" ? "flex-nowrap" : "flex-wrap"}`}>
                      <button type="button" disabled={busy || !hydrated} onClick={() => void openReissue(student)} className={BTN} aria-label={`${student.number}번 재발급`}>
                        <KeyRound aria-hidden className="size-5" />
                        재발급
                      </button>
                      <button
                        type="button"
                        disabled={busy || readOnly || targets.length === 0 || !hydrated}
                        title={targets.length === 0 ? "옮길 수 있는 다른 내 강좌가 없습니다" : undefined}
                        onClick={() => setMoving(student)}
                        className={BTN}
                        aria-label={`${student.number}번 강좌 이동`}
                      >
                        <ArrowRightLeft aria-hidden className="size-5" />
                        이동
                      </button>
                      {student.status === "active" ? (
                        <button type="button" disabled={busy || !hydrated} onClick={() => setPending({ kind: "deactivate", student })} className={BTN} aria-label={`${student.number}번 비활성화`}>
                          <PowerOff aria-hidden className="size-5" />
                          비활성화
                        </button>
                      ) : (
                        <>
                          <button type="button" disabled={busy || readOnly || !hydrated} onClick={() => void activate(student)} className={BTN} aria-label={`${student.number}번 활성화`}>
                            <Power aria-hidden className="size-5" />
                            활성화
                          </button>
                          <button type="button" disabled={busy || !hydrated} onClick={() => void openErase(student)} className={BTN} aria-label={`${student.number}번 자료 삭제`}>
                            <Trash2 aria-hidden className="size-5" />
                            삭제
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-head font-normal text-fg-muted">코드는 발급·재발급한 그 순간에만 보입니다. 이 표에는 뒷자리도 표시하지 않습니다.</p>

        <div className="mt-6">
          <LoginLockCard courseId={course.id} />
        </div>
      </div>

      <CodeSlips
        courseLabel={label}
        slips={[...slips, ...linkedSlips]}
        onClear={() => {
          setCodes({});
          setLinkedSlips([]);
        }}
      />

      <EraseStudentDialog
        url={erasing ? `${base}/${erasing.student.id}/erase` : ""}
        preview={erasing}
        onDone={eraseDone}
        onError={(text) => {
          setErasing(null);
          fail(text);
        }}
        onCancel={() => setErasing(null)}
      />

      <ConfirmDialog
        open={pending?.kind === "reissue"}
        title={`${pending?.student.number}번 코드를 재발급할까요?`}
        confirmLabel="재발급"
        danger
        pending={busy}
        confirmDisabled={linkedRows === null}
        onConfirm={confirmPending}
        onCancel={() => {
          reissueAsk.current++;
          setPending(null);
        }}
      >
        <p>이전 코드는 바로 쓸 수 없게 되고, 이 학생이 로그인한 기기는 모두 로그아웃됩니다.</p>
        {linkedRows && linkedRows.length > 0 && (
          <div className="rounded border border-warning bg-bg-subtle p-3">
            <p>다른 과목의 코드로도 이 과목에 들어올 수 있습니다. 묶인 과목: {linkedRows.map((r) => `${r.courseLabel} ${studentLabel(r)}`).join(", ")}</p>
            <label className="mt-2 flex min-h-touch items-center gap-2">
              <input type="checkbox" className="size-5" checked={withLinked} onChange={(event) => setWithLinked(event.target.checked)} disabled={busy} />
              <span>묶인 과목의 코드도 함께 다시 발급</span>
            </label>
            <p>코드가 새어 나갔다면 함께 다시 발급하세요.</p>
          </div>
        )}
        <p>새 코드는 이 화면에만 표시됩니다. 인쇄하기 전에 새로고침하거나 떠나지 마세요.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={pending?.kind === "deactivate"}
        title={`${pending?.student.number}번을 비활성화할까요?`}
        confirmLabel="비활성화"
        danger
        pending={busy}
        onConfirm={confirmPending}
        onCancel={() => setPending(null)}
      >
        <p>이 학생은 로그인할 수 없게 되고, 로그인된 기기는 모두 로그아웃됩니다. 학생 데이터는 지워지지 않습니다.</p>
        <p>자료 삭제를 요청한 학생이라면, 비활성화하기 전에 &apos;내 작성 자료 내려받기&apos;를 먼저 안내하세요. 비활성화한 뒤에는 &apos;삭제&apos; 단추가 생깁니다.</p>
      </ConfirmDialog>

      <MoveStudentDialog base={base} student={moving} targets={targets} onMoved={moved} onError={fail} onClose={() => setMoving(null)} />
    </>
  );
}
