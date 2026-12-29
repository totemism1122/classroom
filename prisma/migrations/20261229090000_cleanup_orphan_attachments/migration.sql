-- 고아 학생 첨부 행 정리(ADR 0022 2절 이슈 109, ADR 0030). worker 계정은 sheet_entries·제출 이력(학생 답)을 읽을 수 없으므로
-- 소유자 권한으로 도는 함수 하나만 실행한다(EXECUTE는 scripts/db-roles.ts가 worker에게만 준다). 지운 행의 storage_key만 돌려준다.
-- 만든 지 24시간이 지났고 엔트리의 data_json이 그 칸(rows[]의 id = row_id인 행의 cells[column_key])의 id 배열에 담고 있지 않으며
-- 제출 스냅숏(reason = submit)도 가리키지 않는 첨부 행을 지운다. 기준 시각은 함수 안에서 24시간 이전으로 묶는다: 호출자는 더 이르게만 할 수 있다.
-- 후보를 첨부와 그 엔트리 행 둘 다 FOR UPDATE ... SKIP LOCKED로 잡는다: 업로드·PATCH·DELETE는 모두 엔트리 행을 FOR UPDATE로 잠그므로
-- 진행 중인 쓰기와 직렬화되고(잠긴 엔트리는 건너뛴다), 잠금을 기다리는 사이 PATCH가 셀에 붙였다면 새 data_json으로 조건을 다시 평가한다.
CREATE FUNCTION public.cleanup_orphan_attachments(cutoff timestamptz)
RETURNS SETOF text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH c AS (
    SELECT a.id FROM entry_attachments a JOIN sheet_entries e ON e.id = a.entry_id
    WHERE a.created_at < least(cutoff, now() - interval '24 hours')
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.data_json -> 'rows') = 'array' THEN e.data_json -> 'rows' ELSE '[]'::jsonb END) r
        WHERE r ->> 'id' = a.row_id AND jsonb_exists(r -> 'cells' -> a.column_key, a.id::text))
      AND NOT EXISTS (
        SELECT 1 FROM sheet_entry_versions v WHERE v.entry_id = a.entry_id AND v.reason = 'submit'
          AND jsonb_path_exists(v.data_json, '$.rows[*].cells.*[*] ? (@ == $id)', jsonb_build_object('id', a.id::text)))
    FOR UPDATE OF a, e SKIP LOCKED)
  DELETE FROM entry_attachments a WHERE a.id IN (SELECT id FROM c) RETURNING a.storage_key
$$;

REVOKE ALL ON FUNCTION public.cleanup_orphan_attachments(timestamptz) FROM PUBLIC;
