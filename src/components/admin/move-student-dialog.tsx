"use client";

import { useEffect, useState } from "react";
import { getJson, postJson } from "@/lib/api-client";
import { MAX_STUDENT_NUMBER, MIN_STUDENT_NUMBER, suggestStudentNumber } from "@/modules/courses/roster-parse";
import type { StudentView } from "@/modules/courses/students";
import { ConfirmDialog } from "./confirm-dialog";
import type { TargetCourse } from "./students-panel";
import { INPUT, LABEL, SELECT } from "./ui";

// 다른 내 강좌로 옮기는 대화상자(ADR 0016, 이슈 192). 옮길 반의 명단을 읽어 번호가 겹치면(비활성 학생 포함) 그 자리에서 알리고 빈 번호를 넣어 둔다.
// 판정의 기준은 서버다(409 number_taken). 그 사이에 번호가 찼으면 명단을 다시 읽는다.

type Props = {
  /** 지금 강좌의 학생 API 주소 */
  base: string;
  /** null이면 닫혀 있다 */
  student: StudentView | null;
  targets: TargetCourse[];
  onMoved: (student: StudentView, to: TargetCourse, newNumber: number, unlinked: boolean) => void;
  onError: (message: string) => void;
  onClose: () => void;
};

export function MoveStudentDialog({ base, student, targets, onMoved, onError, onClose }: Props) {
  const [chosen, setChosen] = useState("");
  const [typed, setTyped] = useState<string | null>(null); // null이면 제안 번호를 쓴다
  const [roster, setRoster] = useState<{ courseId: string; taken: number[] } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [filled, setFilled] = useState<number | null>(null); // 제안 번호 그대로 보냈는데 그 사이에 찬 번호
  const [pending, setPending] = useState(false);

  const target = targets.find((t) => t.id === chosen) ?? targets[0];
  const targetId = target?.id;

  useEffect(() => {
    if (!student || !targetId) return;
    let stale = false;
    void getJson<{ students: StudentView[] }>(`/api/admin/courses/${targetId}/students`).then((result) => {
      if (stale) return;
      setLoadFailed(!result.ok);
      if (result.ok) setRoster({ courseId: targetId, taken: result.data.students.map((s) => s.number) });
    });
    return () => {
      stale = true;
    };
  }, [student, targetId, reload]);

  const taken = roster && roster.courseId === targetId ? roster.taken : null;
  const suggested = student && taken ? suggestStudentNumber(taken, student.number) : undefined;
  const value = typed ?? (suggested === undefined ? "" : String(suggested));
  const number = Number(value);
  const valid = Number.isInteger(number) && number >= MIN_STUDENT_NUMBER && number <= MAX_STUDENT_NUMBER;
  const conflict = taken?.includes(number) ?? false;

  let notice = "";
  if (loadFailed) notice = "옮길 반의 명단을 불러오지 못했습니다. 닫고 다시 시도해 주세요.";
  else if (student && taken) {
    if (suggested === undefined) notice = "옮길 반에 빈 번호가 없습니다.";
    else if (conflict && number === filled) notice = `그 사이 ${number}번이 찼습니다. 빈 번호는 ${suggested}번입니다.`;
    else if (conflict) notice = `${number}번은 옮길 반에 이미 있습니다(비활성 학생 포함). 빈 번호는 ${suggested}번입니다.`;
    else if (!valid) notice = `번호는 ${MIN_STUDENT_NUMBER}~${MAX_STUDENT_NUMBER} 사이의 정수로 입력해 주세요.`;
    else if (taken.includes(student.number)) notice = `${student.number}번은 옮길 반에 이미 있어(비활성 학생 포함) 빈 번호를 넣어 두었습니다.`;
  }

  const close = () => {
    setChosen("");
    setTyped(null);
    setFilled(null);
    setRoster(null);
    setLoadFailed(false);
    onClose();
  };

  const move = async () => {
    if (!student || !target) return;
    setPending(true);
    const result = await postJson<{ student: StudentView; unlinked: boolean }>(`${base}/${student.id}/move`, { targetCourseId: target.id, number });
    setPending(false);
    if (result.ok) {
      close();
      onMoved(student, target, result.data.student.number, result.data.unlinked);
    } else if (result.code === "number_taken") {
      // 번호를 말없이 바꾸지 않는다: 보낸 번호를 두고 명단만 다시 읽어 교사가 고르게 한다.
      if (typed === null) setFilled(number);
      setTyped(String(number));
      setRoster(null);
      setReload((n) => n + 1);
    } else {
      close();
      onError(result.message ?? "옮기지 못했습니다. 다시 시도해 주세요.");
    }
  };

  return (
    <ConfirmDialog
      open={student !== null}
      title={`${student?.number}번을 다른 강좌로 옮길까요?`}
      confirmLabel="옮기기"
      pending={pending}
      confirmDisabled={!taken || !valid || conflict}
      onConfirm={() => void move()}
      onCancel={close}
    >
      <label className="flex flex-col gap-1">
        <span className={LABEL}>옮길 강좌 (내 강좌만)</span>
        <select
          value={targetId}
          onChange={(event) => {
            setChosen(event.target.value);
            setTyped(null);
            setFilled(null);
          }}
          className={SELECT}
        >
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className={LABEL}>옮길 반에서의 번호</span>
        <input type="number" inputMode="numeric" min={MIN_STUDENT_NUMBER} max={MAX_STUDENT_NUMBER} value={value} disabled={!taken} onChange={(event) => {
          setTyped(event.target.value);
          setFilled(null);
        }} className={`${INPUT} w-28`} />
      </label>
      <p role="status" className={conflict ? "text-danger" : "text-fg-muted"}>
        {notice}
      </p>
      <p>코드는 그대로입니다. 로그인된 기기는 로그아웃되어 새 강좌에서 다시 로그인해야 합니다.</p>
      <p>지금까지 쓴 기록은 이 강좌에 남고, 학생은 새 강좌에서 볼 수 없습니다. 옮기기 전에 학생 기기에서 「저장됨」을 확인하세요.</p>
    </ConfirmDialog>
  );
}
