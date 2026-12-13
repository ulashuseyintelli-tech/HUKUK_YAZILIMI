'use strict';
const bcrypt = require('bcrypt');
const { randomBytes, createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const sql = require('./queries.cjs');

const PROFILE = 'F03_AUTHENTICATED_READONLY';
const hash = token => createHash('sha256').update(PROFILE).update(token).digest('hex');
const filters = new Set(['ALL','PENDING','IN_PROGRESS','AWAITING','COMPLETED','CANCELLED','OPERATIONAL']);
const text = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n && !s.includes('\0');
const exact = (o, fields) => o && Object.getPrototypeOf(o) === Object.prototype &&
  Object.keys(o).length === fields.length && fields.every(f => Object.hasOwn(o, f));
const bad = status => ({ status, body: { error: status } });

function makeBroker(connection, observe, now = () => performance.now()) {
  const sessions = new Map();
  let attempts = 0, until = 0, failed = false;
  const dummy = bcrypt.hashSync(randomBytes(24).toString('hex'), 10);
  async function login(req) {
    const { office, email, password } = req;
    if (!exact(req,['op','office','email','password']) || !text(office,128) || !text(email,254) ||
        !text(password,1024) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(400);
    const time = now();
    if (time >= until) { until = time + 60000; attempts = 0; }
    if (attempts >= 10) return bad(429);
    if (++attempts === 10) until = time + 300000;
    const rows = (await connection.query(sql.login,[office,email])).rows;
    const u = rows.length === 1 ? rows[0] : null;
    const pass = await bcrypt.compare(password, u?.passwordHash || dummy);
    if (!pass || !u?.passwordHash || !u.isActive || u.lifecycle !== 'ACTIVE') return bad(401);
    // This credential cannot be interpreted as a product JWT. Never persist tokens or password hashes.
    const token = randomBytes(32).toString('base64url');
    sessions.clear();
    sessions.set(hash(token), { actor:[u.id,u.tenantId,u.tokenVersion,u.role], expires:time+3600000 });
    return { status:200, body:{ token, profile:PROFILE } };
  }
  async function handle(req) {
    if (req.op === 'login') return login(req);
    if (!text(req.token,43) || !/^[a-zA-Z0-9_-]{43}$/.test(req.token)) return bad(401);
    const key = hash(req.token), session = sessions.get(key);
    if (!session) return bad(401);
    if (req.op === 'logout' && exact(req,['op','token'])) {
      sessions.delete(key);
      return { status:200, body:{ closed:true } };
    }
    if (session.expires <= now() || (await connection.query(sql.actor,session.actor)).rowCount !== 1) {
      sessions.delete(key);
      return bad(401);
    }
    const { page, op, filter, mine, search, task } = req;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return bad(400);
    const args = session.actor.slice(0,2);
    let result;
    if (op === 'list' && exact(req,['op','token','page','mine','search','filter']) &&
        filters.has(filter) && typeof mine === 'boolean' && (search === '' || text(search,80))) {
      result = await connection.query(sql.list, [...args,mine,filter,search,(page-1)*25]);
    } else if (op === 'history' && exact(req,['op','token','page','task']) &&
               text(task,128) && /^[A-Za-z0-9_-]+$/.test(task) && page <= 80) {
      result = await connection.query(sql.history,[...args,task,(page-1)*25]);
    } else return bad(400);
    if (session.expires <= now()) { sessions.delete(key); return bad(401); }
    return result.rowCount === 1 ? { status:200, body:result.rows[0] } : bad(404);
  }
  let busy = false;
  return async req => {
    if (failed) return bad(503);
    if (req.op==='lease' && exact(req,['op','token']) && text(req.token,43)) {
      const session=sessions.get(hash(req.token));
      // The supervisor supplies a separate, expiring observer heartbeat.
      return session && now()<session.expires ? {status:200,body:{alive:true}} : bad(401);
    }
    if (busy) return bad(429);
    busy = true;
    try {
      await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await observe();
      const answer = await handle(req);
      await connection.query('ROLLBACK');
      await observe();
      return answer;
    } catch {
      failed = true;
      sessions.clear();
      return bad(503);
    } finally { busy = false; }
  };
}
module.exports = { makeBroker, PROFILE };
