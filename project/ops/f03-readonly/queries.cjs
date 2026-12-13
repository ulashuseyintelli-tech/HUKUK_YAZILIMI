'use strict';

// SQL fragments here are module constants. User values only reach the driver as parameters.
const login = `
  SELECT u.id, u."tenantId", u.role, u."tokenVersion", u."passwordHash", u."isActive", t.lifecycle
  FROM public."User" u JOIN public."Tenant" t ON u."tenantId"=t.id
  WHERE t.slug=$1 AND u.email=$2 LIMIT 2`;

const actor = `
  SELECT u.id FROM public."User" u JOIN public."Tenant" t ON u."tenantId"=t.id
  WHERE u.id=$1 AND u."tenantId"=$2 AND u."isActive" AND t.lifecycle='ACTIVE'
    AND u."tokenVersion"=$3 AND u.role=$4 AND u."passwordHash" IS NOT NULL`;

// WorkScopePermissionService.resolve, taskViewScopeWhere and caseViewScopeWhere.
// Always evaluate both scopes. Task assignment alone never confers access to a case.
const scope = `
WITH grants AS (
  SELECT "permissionKey", bool_or(effect='ALLOW') AND NOT bool_or(effect='DENY') AS allowed
  FROM public."PermissionGrant"
  WHERE "tenantId"=$2 AND "subjectUserId"=$1 AND scope='GLOBAL'
    AND "permissionKey" IN ('office.tasks.view_all','office.cases.view_all')
    AND "validFrom"<=now() AND ("validUntil" IS NULL OR "validUntil">now())
  GROUP BY "permissionKey"
), lawyers AS (
  SELECT id FROM public."Lawyer" WHERE "userId"=$1 AND "tenantId"=$2 AND "isActive"
), staff AS (
  SELECT id FROM public."StaffMember" WHERE "userId"=$1 AND "tenantId"=$2 AND "isActive"
), links AS (
  SELECT "caseId" FROM public."CaseLawyer" WHERE "lawyerId" IN (SELECT id FROM lawyers)
  UNION SELECT "caseId" FROM public."CaseStaff" WHERE "canView" AND "staffMemberId" IN (SELECT id FROM staff)
), cases AS (
  SELECT c.id, c.id IN (SELECT "caseId" FROM links) AS linked,
    CASE WHEN c.id IN (SELECT "caseId" FROM links) OR c."createdById"=$1
      OR c."responsibleLawyerId" IN (SELECT id FROM lawyers)
      OR c."responsibleStaffId" IN (SELECT id FROM staff)
      OR EXISTS (SELECT FROM grants WHERE "permissionKey"='office.cases.view_all' AND allowed)
      THEN c."fileNumber" END AS number
  FROM public."Case" c WHERE c."tenantId"=$2
), visible AS (
  SELECT t.id, t.title, t.status, t.priority, t."dueDate", t."taskCategory", t."reviewStatus",
    (t.status='IN_PROGRESS' AND t."reviewStatus" IS NOT DISTINCT FROM 'AWAITING') AS awaiting,
    t."assigneeId"=$1 AS mine, c.number
  FROM public."Task" t LEFT JOIN cases c ON c.id=t."caseId"
  WHERE t."tenantId"=$2 AND (t."caseId" IS NULL OR c.id IS NOT NULL)
    AND (t."assigneeId"=$1 OR t."createdById"=$1 OR c.linked
      OR EXISTS (SELECT FROM grants WHERE "permissionKey"='office.tasks.view_all' AND allowed))
)`;

const list = scope + `,
base AS (SELECT * FROM visible WHERE NOT $3::boolean OR mine),
filtered AS (
  SELECT * FROM base WHERE
    ($4='ALL' OR ($4='AWAITING' AND awaiting)
      OR ($4='OPERATIONAL' AND status IN ('PENDING','IN_PROGRESS') AND "taskCategory"='OPERATIONAL_COMPLETENESS')
      OR (status::text=$4 AND NOT awaiting))
    AND ($5='' OR strpos(lower(title), lower($5))>0 OR strpos(lower(number), lower($5))>0)
), page AS (
  SELECT id, left(title,512) AS title, status, priority, "dueDate", "reviewStatus", left(number,128) AS number
  FROM filtered ORDER BY priority DESC,"dueDate",id LIMIT 25 OFFSET $6
)
SELECT count(*)::int AS all,
  (count(*) FILTER (WHERE status='PENDING'))::int AS pending,
  (count(*) FILTER (WHERE status='IN_PROGRESS' AND NOT awaiting))::int AS progress,
  (count(*) FILTER (WHERE awaiting))::int AS waiting,
  (count(*) FILTER (WHERE status='COMPLETED'))::int AS completed,
  (count(*) FILTER (WHERE status='CANCELLED'))::int AS cancelled,
  (count(*) FILTER (WHERE status IN ('PENDING','IN_PROGRESS') AND "taskCategory"='OPERATIONAL_COMPLETENESS'))::int AS operational,
  (SELECT count(*)::int FROM filtered) AS total,
  COALESCE((SELECT json_agg(p ORDER BY p.priority DESC,p."dueDate",p.id) FROM page p),'[]') AS items
FROM base`;

// Never return raw case IDs, free-form details or unscoped user identifiers.
const history = scope + `,
events AS (
  SELECT e.id, e."createdAt" AS at, e."eventType" AS kind, e."actorUserId" AS who,
    e."fromValue" AS before, e."toValue" AS after
  FROM public."TaskHistoryEvent" e WHERE e."tenantId"=$2 AND e."taskId"=$3
  UNION ALL
  SELECT e.id, e."createdAt", 'CANCELLED', e."actorUserId", e."fromStatus"::text, e."toStatus"::text
  FROM public."TaskCancellationEvent" e WHERE e."tenantId"=$2 AND e."taskId"=$3
), shown AS (
  SELECT e.id,e.at,e.kind,left(concat_ws(' ',u.name,u.surname),128) AS actor,
    CASE WHEN e.kind='CASE_LINK_CHANGED' THEN a.number
         WHEN e.kind='ASSIGNEE_CHANGED' THEN concat_ws(' ',ua.name,ua.surname)
         WHEN e.kind IN ('STATUS_CHANGED','PRIORITY_CHANGED','REOPENED','CANCELLED','DUE_DATE_CHANGED') THEN e.before END AS previous,
    CASE WHEN e.kind='CASE_LINK_CHANGED' THEN b.number
         WHEN e.kind='ASSIGNEE_CHANGED' THEN concat_ws(' ',ub.name,ub.surname)
         WHEN e.kind IN ('STATUS_CHANGED','PRIORITY_CHANGED','REOPENED','CANCELLED','DUE_DATE_CHANGED') THEN e.after END AS current
  FROM events e
  LEFT JOIN public."User" u ON u.id=e.who AND u."tenantId"=$2
  LEFT JOIN public."User" ua ON ua.id=e.before AND ua."tenantId"=$2 AND e.kind='ASSIGNEE_CHANGED'
  LEFT JOIN public."User" ub ON ub.id=e.after AND ub."tenantId"=$2 AND e.kind='ASSIGNEE_CHANGED'
  LEFT JOIN cases a ON a.id=e.before AND e.kind='CASE_LINK_CHANGED'
  LEFT JOIN cases b ON b.id=e.after AND e.kind='CASE_LINK_CHANGED'
  ORDER BY e.at DESC,e.id DESC LIMIT 25 OFFSET $4
)
SELECT (SELECT count(*)::int FROM events) AS total,
  COALESCE((SELECT json_agg(json_build_object('at',s.at,'kind',s.kind,'actor',s.actor,
     'previous',left(s.previous,128),'current',left(s.current,128)) ORDER BY s.at DESC,s.id DESC) FROM shown s),'[]') AS items
FROM visible WHERE id=$3`;

module.exports = Object.freeze({ login, actor, list, history });
