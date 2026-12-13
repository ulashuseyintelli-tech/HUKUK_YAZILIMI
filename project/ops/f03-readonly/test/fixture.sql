-- Never run on a persistent instance. The integration harness provisions an empty offline cluster.
DO $$ BEGIN
  IF current_database()<>'f03_isolated' OR current_setting('server_version_num')<>'160014'
     OR EXISTS (SELECT FROM pg_tables WHERE schemaname='public') THEN
     RAISE EXCEPTION 'fixture target';
  END IF;
END $$;
CREATE TYPE priority AS ENUM ('LOW','MEDIUM','HIGH','URGENT');
CREATE TYPE status AS ENUM ('PENDING','IN_PROGRESS','COMPLETED','CANCELLED');
CREATE TABLE "Tenant"(id text PRIMARY KEY,slug text UNIQUE,lifecycle text);
CREATE TABLE "User"(id text PRIMARY KEY,"tenantId" text,email text,name text,surname text,role text,"passwordHash" text,"isActive" boolean,"tokenVersion" int, secret text);
CREATE TABLE "PermissionGrant"("tenantId" text,"subjectUserId" text,"permissionKey" text,effect text,scope text,"validFrom" timestamp,"validUntil" timestamp);
CREATE TABLE "Lawyer"(id text,"tenantId" text,"userId" text,"isActive" boolean);
CREATE TABLE "StaffMember"(LIKE "Lawyer");
CREATE TABLE "CaseLawyer"("caseId" text,"lawyerId" text);
CREATE TABLE "CaseStaff"("caseId" text,"staffMemberId" text,"canView" boolean);
CREATE TABLE "Case"(id text PRIMARY KEY,"tenantId" text,"fileNumber" text,"createdById" text,"responsibleLawyerId" text,"responsibleStaffId" text);
CREATE TABLE "Task"(id text PRIMARY KEY,"tenantId" text,title text,status status,priority priority,"dueDate" timestamp,
  "taskCategory" text,"reviewStatus" text,"createdById" text,"assigneeId" text,"caseId" text);
CREATE TABLE "TaskHistoryEvent"(id text,"tenantId" text,"taskId" text,"eventType" text,"actorUserId" text,"createdAt" timestamp,"fromValue" text,"toValue" text);
CREATE TABLE "TaskCancellationEvent"(id text,"tenantId" text,"taskId" text,"actorUserId" text,"createdAt" timestamp,"fromStatus" status,"toStatus" status);
INSERT INTO "Tenant" VALUES ('t','alpha','ACTIVE'),('b','beta','ACTIVE'),('z','closed','SUSPENDED');
INSERT INTO "User" SELECT id,t,email,id,'Demo','ADMIN',NULL,enabled,1,'private' FROM (VALUES
 ('a','t','a@example.test',true),('other','t','inactive@example.test',false),
 ('b','b','a@example.test',true),('z','z','a@example.test',true)) s(id,t,email,enabled);
INSERT INTO "Case" VALUES ('ca','t','D-01',NULL,NULL,NULL),('ch','t','NO-DISCLOSURE',NULL,NULL,NULL),
 ('cb','b','FOREIGN',NULL,NULL,NULL),('cl','t','D-02',NULL,NULL,NULL);
INSERT INTO "StaffMember" VALUES ('s','t','a',true);
INSERT INTO "CaseStaff" VALUES ('ca','s',true),('ch','s',false);
INSERT INTO "Lawyer" VALUES ('l','t','a',true);
INSERT INTO "CaseLawyer" VALUES ('cl','l');
INSERT INTO "Task" VALUES
 ('one','t','İncele','IN_PROGRESS','HIGH',now(),'LEGAL_WORKFLOW','AWAITING','other','a','ch'),
 ('two','t','Yanıt','PENDING','LOW',NULL,'OPERATIONAL_COMPLETENESS',NULL,'other','other','ca'),
 ('three','t','Ulaşım','IN_PROGRESS','HIGH',NULL,'LEGAL_WORKFLOW',NULL,'a','other',NULL),
 ('four','t','Kapalı','CANCELLED','LOW',now(),'LEGAL_WORKFLOW',NULL,'other','other','cl'),
 ('hidden','t','OUTSIDE','PENDING','MEDIUM',NULL,'LEGAL_WORKFLOW',NULL,'other','other','ch'),
 ('foreign','b','FOREIGN','PENDING','LOW',NULL,'LEGAL_WORKFLOW',NULL,'b','b','cb'),
 ('bad','t','CROSS-LINK','PENDING','LOW',NULL,'LEGAL_WORKFLOW',NULL,'a','a','cb');
INSERT INTO "TaskHistoryEvent" VALUES
 ('h1','t','one','CASE_LINK_CHANGED','a',now(),'ch','ca'),
 ('h2','b','one','FOREIGN','b',now(),NULL,NULL),
 ('h3','t','one','REVIEW_SUBMITTED','a',now(),NULL,NULL);
INSERT INTO "TaskCancellationEvent" VALUES ('h4','t','one','a',now(),'IN_PROGRESS','CANCELLED');
