/** `scripts/geri-donus/4-eski-surum-kapisi.cjs`: gerçek bir Node sunucusunun önüne `node -r` ile yüklenir, gerçek HTTP ile ölçülür (D10-01). */
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
const dizinler: string[] = [];
/** Eski yayının dizin düzeni: <paket>/dist/apps/api/src/main.js (package.json `start:prod`, start-api.ps1 `EntryJs`). */
const yan = (paket: string, ad: string) => join(paket, 'dist', 'apps', 'api', 'src', ad);
const giris = (paket: string) => yan(paket, 'main.js');
const yayin = (kaynak: string) => {
  const paket = mkdtempSync(join(tmpdir(), 'eski-surum-'));
  dizinler.push(paket);
  mkdirSync(yan(paket, ''), { recursive: true });
  writeFileSync(join(paket, 'package.json'), '{"name":"api"}');
  writeFileSync(giris(paket), kaynak);
  return paket;
};
const kur = (dosya: string) => spawnSync(process.execPath, [KAPI, '--kur', dosya], { encoding: 'utf8' });
const kaldir = (dosya: string) => spawnSync(process.execPath, [KAPI, '--kaldir', dosya], { encoding: 'utf8' });
const BASLATICI = resolve(__dirname, '../../../../ops/runtime-launcher/start-api.ps1');
const SURUCU = `param([string]$Baslatici, [string]$Giris, [string]$NodeExe, [string]$Gunluk)
$ErrorActionPreference = 'Stop'
. $Baslatici
$Cfg = Get-HLApiDefaultConfig
$Cfg.EntryJs = $Giris; $Cfg.NodeExe = $NodeExe; $Cfg.WorkDir = (Get-Item $Giris).Directory.Parent.Parent.Parent.Parent.FullName
New-Item -ItemType Directory -Force -Path $Gunluk | Out-Null
$c = New-HLChildProcess -Exe $Cfg.NodeExe -Args (@($Cfg.EntryJs) + $Cfg.EntryArgs) -WorkDir $Cfg.WorkDir -Mode file -OutFile (Join-Path $Gunluk 'out.log') -ErrFile (Join-Path $Gunluk 'err.log')
try { [void][Console]::In.ReadLine() } finally { $c.Proc.Kill($true); $c.Proc.WaitForExit(); Close-HLChildStreams -Child $c }
`;
afterAll(() => {
  acilan.forEach((child) => child.kill());
  dizinler.forEach((dizin) => rmSync(dizin, { recursive: true, force: true }));
});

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

  it('girişten sonra yazılan -r kapıyı YÜKLEMEZ: başlatıcının EntryArgs alanı kullanılamaz', () => {
    const dizin = yayin("console.log('kod=' + (process.env.HUKUK_INTERACTIVE_ONLY ?? 'yok'))");
    const env = { ...process.env }; delete env.HUKUK_INTERACTIVE_ONLY; delete env.JEST_WORKER_ID;
    const kos = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8', env }).stdout.trim();
    expect([kos(giris(dizin), '-r', KAPI), kos('-r', KAPI, giris(dizin))]).toEqual(['kod=yok', 'kod=1']);
    expect(kur(giris(dizin)).status).toBe(0);
    expect(kos(giris(dizin))).toBe('kod=1');
  }, 30_000);

  describe('--kur / --kaldir: kapı eski sürümün giriş dosyasına yerleşir', () => {
    const KAYNAK = "console.log('eski sürüm');\n";
    it('kurar, yinelemeye dayanır, aynen geri verir', () => {
      const dizin = yayin(KAYNAK);
      expect(kur(giris(dizin)).status).toBe(0);
      expect(kur(giris(dizin))).toMatchObject({ status: 0, stdout: expect.stringContaining('zaten kurulu') });
      expect(readFileSync(yan(dizin, 'main.kapisiz.js'), 'utf8')).toBe(KAYNAK);
      expect(kaldir(giris(dizin)).status).toBe(0);
      expect(readFileSync(giris(dizin), 'utf8')).toBe(KAYNAK);
      expect([existsSync(yan(dizin, 'main.kapisiz.js')), existsSync(yan(dizin, 'eski-surum-kapisi.cjs'))]).toEqual([false, false]);
      expect(kaldir(giris(dizin)).status).toBe(1);
    }, 30_000);

    it('yarıda kalırsa sürüm açılmaz; yineleyince tamamlanır', () => {
      const dizin = yayin(KAYNAK);
      renameSync(giris(dizin), yan(dizin, 'main.kapisiz.js'));
      expect(spawnSync(process.execPath, [giris(dizin)]).status).not.toBe(0);
      expect(kur(giris(dizin)).status).toBe(0);
      expect(readFileSync(yan(dizin, 'main.kapisiz.js'), 'utf8')).toBe(KAYNAK);
    }, 30_000);

    it('kapı dosyası silinirse sürüm kapısız açılmaz', () => {
      const dizin = yayin(KAYNAK);
      kur(giris(dizin));
      unlinkSync(yan(dizin, 'eski-surum-kapisi.cjs'));
      expect(spawnSync(process.execPath, [giris(dizin)], { encoding: 'utf8' })).toMatchObject({ status: 1, stdout: '' });
    }, 30_000);

    it('yanlış yolda, yeni sürümde ve belirsiz durumda hiçbir şey yazmaz', () => {
      expect(kur(join(tmpdir(), 'dist', 'main.js')).status).toBe(1);
      const yeni = yayin(KAYNAK);
      mkdirSync(join(yeni, 'scripts', 'geri-donus'), { recursive: true });
      expect(kur(giris(yeni))).toMatchObject({ status: 1, stderr: expect.stringContaining('yeni sürüm') });
      expect(readFileSync(giris(yeni), 'utf8')).toBe(KAYNAK);
      const belirsiz = yayin(KAYNAK);
      writeFileSync(yan(belirsiz, 'main.kapisiz.js'), 'baska');
      expect(kur(giris(belirsiz)).status).toBe(1);
      expect([readFileSync(giris(belirsiz), 'utf8'), readFileSync(yan(belirsiz, 'main.kapisiz.js'), 'utf8')]).toEqual([KAYNAK, 'baska']);
    }, 30_000);
  });

  /** Depodaki gerçek start-api.ps1'in süreç açma işlevi ve varsayılan ayarı; yalnız giriş ve Node yolu değişir. */
  it('gerçek başlatıcı kapı kurulmadan eski sürümü açık, kurulunca kapalı açar; yeniden başlatınca da kapalıdır', async () => {
    const dizin = yayin(`const http = require('node:http'); const yanit = (q, r) => { r.statusCode = q.headers.authorization ? 200 : 401; r.end('{}'); };
      const s = http.createServer(yanit).listen(0, '127.0.0.1', () => require('node:fs').writeFileSync(__dirname + '/port.txt', String(s.address().port)));`);
    const surucu = join(dizin, 'surucu.ps1');
    writeFileSync(surucu, SURUCU);
    const olc = async () => {
      const p = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', surucu, '-Baslatici', BASLATICI, '-Giris', giris(dizin), '-NodeExe', process.execPath, '-Gunluk', join(dizin, 'log')],
        { env: { ...process.env, JEST_WORKER_ID: undefined }, stdio: ['pipe', 'pipe', 'pipe'] });
      acilan.push(p);
      let cikti = '';
      p.stdout.on('data', (d) => { cikti += String(d); }); p.stderr.on('data', (d) => { cikti += String(d); });
      const bitti = new Promise<void>((done) => p.once('close', () => done()));
      const portu = () => (existsSync(yan(dizin, 'port.txt')) ? readFileSync(yan(dizin, 'port.txt'), 'utf8') : '');
      try {
        for (let i = 0; !portu(); i++) {
          if (i > 200 || p.exitCode !== null) throw new Error(`başlatıcı sunucuyu açmadı (${p.exitCode}): ${cikti}`);
          await new Promise((r) => setTimeout(r, 200));
        }
        return await denetle(`http://127.0.0.1:${portu()}`);
      } finally { p.stdin.end('\n'); await bitti; rmSync(yan(dizin, 'port.txt'), { force: true }); }
    };
    expect(await olc()).toHaveLength(12);
    expect(kur(giris(dizin)).status).toBe(0);
    expect(await olc()).toEqual([]);
    expect(await olc()).toEqual([]);
  }, 120_000);
});
