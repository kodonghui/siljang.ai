-- 이전 Worker로 되돌린 뒤 소유자 연결로 적용한다. 이미 남긴 답변과 전달 기록은 보존한다.
BEGIN;
-- 이행 원장과 맞는 함수를 보존한다. 다음 배포는 권한 파일로 다시 연다.
DO $handoff_answer_revoke$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    REVOKE EXECUTE ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) FROM siljang_runtime;
    REVOKE UPDATE (status,answer_text,answered_at,day_decision,day_accept_expires_at,limit_decision,limit_accept_expires_at)
      ON public.handoffs FROM siljang_runtime;
  END IF;
END
$handoff_answer_revoke$;
COMMIT;
