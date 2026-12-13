'use strict';
const { Client } = require('pg');
const { isDeepStrictEqual } = require('node:util');
const policy = require('node:fs').readFileSync(require('node:path').join(__dirname,'policy.sql'),'utf8').replaceAll('\r','');
const expected = [...policy.matchAll(/^GRANT SELECT \(([^)]+)\) ON (.+) TO f03_ro_reader;$/gm)]
  .flatMap(([,fields,tables])=>tables.split(', ').flatMap(table=>
    fields.split(',').map(field=>(table+'.'+field).replaceAll('"','')))).sort();
const observed = `
 SELECT n.nspname||'.'||c.relname||'.'||a.attname AS field
 FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
 JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
 WHERE c.relkind IN ('r','p','f','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
 AND has_column_privilege(c.oid,a.attnum,'SELECT')`;
const metadata = `
 SELECT p.prosrc AS body, p.proconfig AS settings, p.prosecdef AND p.provolatile='s'
   AND l.lanname='sql' AND r.rolname='f03_ro_metadata' AND NOT r.rolcanlogin AND NOT r.rolsuper
   AND NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid=r.oid)
   AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid AND
     (roleid<>'pg_read_all_stats'::regrole OR set_option OR admin_option))
   AND NOT EXISTS (SELECT FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner)))
     WHERE grantee NOT IN (p.proowner,'f03_ro_watch'::regrole) OR (grantee<>p.proowner AND is_grantable))
   AS safe
 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_language l ON l.oid=p.prolang
 WHERE p.oid='f03_ro_guard.peer()'::regprocedure`;
const identity = `
 SELECT current_user AS actor, session_user AS login, current_database() AS db, d.oid::text AS oid,
        r.oid::text AS role, pg_backend_pid() AS pid,
        (extract(epoch FROM a.backend_start)*1000000)::bigint::text AS birth,
        (extract(epoch FROM pg_postmaster_start_time())*1000000)::bigint::text AS boot,
        current_setting('server_version_num') AS version,
        NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='on' AND
        current_setting('default_transaction_read_only')='on' AND
        NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
        AND r.rolconnlimit=1 AND r.oid<>d.datdba AND NOT has_database_privilege(d.oid,'CREATE')
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid)
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE has_schema_privilege(oid,'CREATE'))
        AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND
            (c.relowner=r.oid OR (c.relkind IN ('r','p','v','f') AND
            (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR
             has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES'))) OR
            (c.relkind='S' AND has_sequence_privilege(c.oid,'USAGE,SELECT,UPDATE'))))
        AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND
          (p.proowner=r.oid OR (p.prosecdef AND has_schema_privilege(n.oid,'USAGE')
           AND has_function_privilege(p.oid,'EXECUTE') AND NOT (current_user='f03_ro_watch'
               AND n.nspname='f03_ro_guard' AND p.proname='peer' AND p.pronargs=0)))) AS safe
 FROM pg_roles r JOIN pg_stat_activity a ON a.usesysid=r.oid JOIN pg_database d ON d.oid=a.datid
 WHERE a.pid=pg_backend_pid() AND a.backend_type='client backend'`;

async function open(kind, config, lost) {
  const user = kind==='watch'?'f03_ro_watch':'f03_ro_reader';
  const { database, port, password, oid, role, boot } = config;
  if (!['watch','broker'].includes(kind) || !((database==='f03_isolated' && port===5432) || (database==='hukuk_db' && port===55432)) ||
    typeof password!=='string' || !password || !Number.isInteger(port) || port<1 || port>65535 ||
    ![oid,role,boot].every(s=>typeof s==='string' && /^[1-9][0-9]+$/.test(s)) ||
    Object.keys(process.env).some(k=>/^PG|^DATABASE_URL$|^NODE_OPTIONS$/i.test(k))) throw Error('CONFIG');
  const db = new Client({user, password, database, port, host:'127.0.0.1', application_name:'F03_'+kind,
    options:'-c search_path=pg_catalog -c default_transaction_read_only=on -c idle_in_transaction_session_timeout=6000',
    connectionTimeoutMillis:3000, statement_timeout:3000, query_timeout:4000});
  db.on('error',lost);
  await db.connect();
  const { rows } = await db.query(identity);
  const self=rows[0];
  if (rows.length!==1 || !self.safe || self.actor!==user || self.login!==user || self.db!==database ||
      self.version!=='160014' || self.oid!==oid || self.role!==role || self.boot!==boot ||
      !self.pid || !self.birth) { await db.end();throw Error('IDENTITY'); }
  const fields=(await db.query(observed)).rows.map(row=>row.field).sort();
  if (expected.length!==64 || !isDeepStrictEqual(fields,kind==='watch'?[]:expected)) {
    await db.end();throw Error('COLUMN_SCOPE');
  }
  if (kind==='watch') {
    const {rows:[fn]}=await db.query(metadata);
    if(!fn?.safe || fn.body.replaceAll('\r','')!==policy.split('$body$')[1] ||
        !isDeepStrictEqual(fn.settings,['search_path=pg_catalog, pg_temp'])) {
      await db.end();throw Error('OBSERVATION_SCOPE');
    }
  }
  const peer = { pid:self.pid, birth:self.birth, actor:user, db:database };
  const observe = async target => {
    if (kind!=='watch') throw Error('WATCH_ONLY');
    const { rows }=await db.query('SELECT pid,birth,actor,db FROM f03_ro_guard.peer() WHERE healthy');
    if (rows.length!==1 || !isDeepStrictEqual(rows[0],target)) throw Error('PEER_MISMATCH');
  };
  return { db, peer, observe };
}
module.exports={open};
