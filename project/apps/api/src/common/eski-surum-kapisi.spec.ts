/** `scripts/geri-donus/4-eski-surum-kapisi.cjs`: gerçek bir Node sunucusunun önüne `node -r` ile yüklenir, gerçek HTTP ile ölçülür (D10-01). */
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const KAPI = resolve(__dirname, '../../scripts/geri-donus/4-eski-surum-kapisi.cjs');
const { izinli, denetle } = require(KAPI) as { izinli(method: string, url: string): boolean; denetle(base: string): Promise<string[]> };
/** Eski derlemenin yerine: her isteği karşılar; oturumsuz okumada 401 verir. */
const UYGULAMA = `const s = require('node:http').createServer((q, r) => { r.statusCode = q.headers.authorization ? 200 : 401; r.setHeader('x-interactive', String(process.env.HUKUK_INTERACTIVE_ONLY)); r.end(JSON.stringify({ belge: 'ÜRETİLDİ' })); }).listen(0, '127.0.0.1', () => process.stdout.write('http://127.0.0.1:' + s.address().port + '\\n'));`;

const acilan: ChildProcess[] = [];
const ac = (kapili: boolean) => new Promise<string>((done, fail) => {
  const env = { ...process.env, HUKUK_INTERACTIVE_ONLY: '0' };
  delete (env as NodeJS.ProcessEnv).JEST_WORKER_ID;
  const child = spawn(process.execPath, [...(kapili ? ['-r', KAPI] : []), '-e', UYGULAMA], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  acilan.push(child);
  child.stdout!.once('data', (data) => done(String(data).trim()));
  child.once('error', fail);
  child.stderr!.once('data', (data) => fail(new Error(String(data))));
});
afterAll(() => acilan.forEach((child) => child.kill()));

describe('eski sürüm kapısı', () => {
  it.each([
    ['GET', '/api/tasks'], ['GET', '/api/tasks/abc-1/history?x=/pdf'], ['GET', '/api/auth/me'], ['HEAD', '/api/clients/c1'], ['GET', '/API/calendar/upcoming'], ['POST', '/api/auth/login'], ['OPTIONS', '/api/tasks'],
  ])('%s %s açık', (method, url) => { expect(izinli(method, url)).toBe(true); });

  it.each([
    ['POST', '/api/template-engine/odeme-emri'], ['GET', '/api/template-engine/odeme-emri/case/1'], ['GET', '/api/uyap/xml/case/1'], ['POST', '/api/interest-engine/preview'],
    ['GET', '/api/cases'], ['GET', '/api/yeni-uc'], ['POST', '/api/tasks'], ['PATCH', '/api/tasks/1'], ['DELETE', '/api/clients/1'], ['POST', '/api/auth/register'],
    ['GET', '/api/clients/1/accounting/summary'], ['GET', '/api/office/smtp-settings'], ['GET', '/api/tasks/../uyap/xml/case/1'], ['GET', '/api/tasks/%2e%2e/uyap'], ['GET', '/api//uyap'], ['GET', 'http://x/api/tasks'], ['GET', '/'], ['GET', '/api'],
  ])('%s %s kapalı', (method, url) => { expect(izinli(method, url)).toBe(false); });

  it('kapıyla açılan sunucuda belge ve faiz uçları 503, izinli okuma çalışır, zamanlanmış işler kapalıdır', async () => {
    const taban = await ac(true);
    const headers = { authorization: 'Bearer sentetik', 'content-type': 'application/json' };
    const belge = await fetch(`${taban}/api/template-engine/odeme-emri`, { method: 'POST', headers, body: JSON.stringify({ tutar: 777.43 }) });
    expect(belge.status).toBe(503);
    expect(await belge.json()).toMatchObject({ code: 'ESKI_SURUM_KAPALI' });
    const gorev = await fetch(`${taban}/api/tasks`, { headers });
    expect([gorev.status, gorev.headers.get('x-interactive')]).toEqual([200, '1']);
    expect(await denetle(taban)).toEqual([]);
    expect(spawnSync(process.execPath, [KAPI, '--denetle', taban], { encoding: 'utf8' })).toMatchObject({ status: 0 });
  }, 30_000);

  it('kapısız açılan sunucuda ve kapalı adreste denetim durur', async () => {
    const taban = await ac(false);
    expect(await denetle(taban)).toContain('POST /api/template-engine/odeme-emri → 401');
    expect(spawnSync(process.execPath, [KAPI, '--denetle', taban], { encoding: 'utf8' }).status).toBe(1);
    expect(spawnSync(process.execPath, [KAPI, '--denetle', 'http://127.0.0.1:1'], { encoding: 'utf8' }).status).toBe(1);
    expect(spawnSync(process.execPath, [KAPI], { encoding: 'utf8' }).status).toBe(2);
  }, 30_000);
});
