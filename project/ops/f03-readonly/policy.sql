-- Only for a disposable PostgreSQL 16 acceptance database. No product migration.
-- The launcher requires the two separately authenticated roles below.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'f03_isolated' OR current_setting('server_version_num')<>'160014' THEN
    RAISE EXCEPTION 'isolated test database required';
  END IF;
END $$;
CREATE ROLE f03_ro_reader LOGIN CONNECTION LIMIT 1 NOINHERIT;
CREATE ROLE f03_ro_watch LOGIN CONNECTION LIMIT 1 NOINHERIT;
ALTER ROLE f03_ro_reader SET default_transaction_read_only = on;
ALTER ROLE f03_ro_watch SET default_transaction_read_only = on;
GRANT SELECT (id,slug,lifecycle) ON public."Tenant" TO f03_ro_reader;
GRANT SELECT (id,"tenantId",email,name,surname,role,"passwordHash","tokenVersion","isActive") ON public."User" TO f03_ro_reader;
GRANT SELECT ("tenantId","subjectUserId","permissionKey",effect,scope,"validFrom","validUntil") ON public."PermissionGrant" TO f03_ro_reader;
GRANT SELECT (id,"userId","tenantId","isActive") ON public."Lawyer", public."StaffMember" TO f03_ro_reader;
GRANT SELECT ("caseId","lawyerId") ON public."CaseLawyer" TO f03_ro_reader;
GRANT SELECT ("caseId","staffMemberId","canView") ON public."CaseStaff" TO f03_ro_reader;
GRANT SELECT (id,"tenantId","fileNumber","createdById","responsibleLawyerId","responsibleStaffId") ON public."Case" TO f03_ro_reader;
GRANT SELECT (id,"tenantId",title,priority,status,"dueDate","reviewStatus","taskCategory","createdById","assigneeId","caseId") ON public."Task" TO f03_ro_reader;
GRANT SELECT (id,"tenantId","taskId","eventType","actorUserId","createdAt","fromValue","toValue") ON public."TaskHistoryEvent" TO f03_ro_reader;
GRANT SELECT (id,"tenantId","taskId","actorUserId","createdAt","fromStatus","toStatus") ON public."TaskCancellationEvent" TO f03_ro_reader;

-- A separate non-login owner projects only the bound backend identity.
-- No reader/observer membership, SQL text, secrets or access to other backends.
CREATE ROLE f03_ro_metadata NOLOGIN NOINHERIT;
GRANT pg_read_all_stats TO f03_ro_metadata WITH INHERIT TRUE, SET FALSE;
CREATE SCHEMA f03_ro_guard;
CREATE FUNCTION f03_ro_guard.peer()
RETURNS TABLE(pid integer, birth text, actor name, db name, healthy boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $body$
 SELECT a.pid, (extract(epoch FROM a.backend_start)*1000000)::bigint::text, a.usename, a.datname,
        a.state IN ('active','idle','idle in transaction') AND a.application_name='F03_broker'
 FROM pg_catalog.pg_stat_activity a
 WHERE session_user='f03_ro_watch' AND current_user='f03_ro_metadata'
 AND a.datname=current_database() AND a.usename='f03_ro_reader' AND a.backend_type='client backend'
$body$;
ALTER FUNCTION f03_ro_guard.peer() OWNER TO f03_ro_metadata;
REVOKE EXECUTE ON FUNCTION f03_ro_guard.peer() FROM PUBLIC;
GRANT USAGE ON SCHEMA f03_ro_guard TO f03_ro_watch;
GRANT EXECUTE ON FUNCTION f03_ro_guard.peer() TO f03_ro_watch;
COMMIT;
