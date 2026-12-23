/**
 * K-EK-15: Redis, müvekkil bilgi formunun yayın ön koşuludur. Redis yokken form güvenli biçimde kapanır (503); Redis
 * durunca uyarı üretilir ve yayın kontrol listesindeki betik geçmez.
 *
 * Gerçek ioredis istemcisi kullanılır. Karşısında yalnız gereken komutları yanıtlayan süreç içi bir sunucu vardır;
 * durma, yanıt vermeme ve geri gelme gerçekten yaşanır, paylaşılan bir Redis durdurulmaz.
 */
import { ExecutionContext, INestApplication, Logger, ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as ts from "typescript";
import { PublicIntakeRateLimitGuard } from "../../client-intake-public/public-intake-rate-limit.guard";
import {
  createPublicIntakeRedisClient,
  PUBLIC_INTAKE_REDIS_CLIENT,
  PublicIntakeRateLimitStore,
} from "../../client-intake-public/public-intake-rate-limit.store";
import { ErrorLogService } from "../error-log.service";
import { IntegrationErrorReporter } from "../integration-error-reporter";

const DOWN = "PUBLIC_INTAKE_REDIS_DOWN";
const UP = "PUBLIC_INTAKE_REDIS_UP";
const API_ROOT = resolve(__dirname, "../../../..");

/** Tampondaki ilk tam komutu (RESP dizisi) ve kalanını döndürür. */
function takeCommand(buffer: string): { name: string; rest: string } | undefined {
  const head = /^\*(\d+)\r\n/.exec(buffer);
  if (!head) return undefined;
  let at = head[0].length;
  let name = "";
  for (let i = 0; i < Number(head[1]); i++) {
    const size = /^\$(\d+)\r\n/.exec(buffer.slice(at));
    if (!size) return undefined;
    const start = at + size[0].length;
    const end = start + Number(size[1]);
    if (buffer.length < end + 2) return undefined;
    if (i === 0) name = buffer.slice(start, end).toUpperCase();
    at = end + 2;
  }
  return { name, rest: buffer.slice(at) };
}

class FakeRedis {
  port = 0;
  /** "normal": çalışır · "silent": bağlantıyı kabul eder, yanıt vermez · "full": belleği dolu, yazmayı reddeder. */
  mode: "normal" | "silent" | "full" = "normal";
  evals = 0;
  private server?: Server;
  private readonly sockets = new Set<Socket>();

  async start(): Promise<void> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("error", () => undefined);
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        for (let next = takeCommand(buffer); next; next = takeCommand(buffer)) {
          buffer = next.rest;
          if (this.mode !== "silent") socket.write(this.reply(next.name));
        }
      });
    }).listen(this.port, "127.0.0.1");
    await once(this.server, "listening");
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const closed = once(this.server, "close");
    this.server.close();
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }

  private reply(command: string): string {
    if (command === "INFO") return "$11\r\nloading:0\r\n\r\n";
    if (command !== "EVAL") return "+OK\r\n";
    this.evals++;
    if (this.mode === "full") return "-OOM command not allowed when used memory > 'maxmemory'.\r\n";
    return "*4\r\n:1\r\n:1\r\n:1\r\n:60000\r\n";
  }
}

const formRequest = {
  switchToHttp: () => ({
    getRequest: () => ({ params: { token: "ornek" }, socket: { remoteAddress: "127.0.0.1" } }),
    getResponse: () => ({ setHeader: () => undefined }),
  }),
} as unknown as ExecutionContext;

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("beklenen durum oluşmadı");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("K-EK-15 Redis durunca uyarı", () => {
  const envBefore = process.env.PUBLIC_INTAKE_REDIS_URL;
  const prisma = { errorLog: { upsert: jest.fn() } };
  let redis: FakeRedis;
  let app: INestApplication | undefined;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  const lines = (spy: jest.SpyInstance, code: string) =>
    spy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith(code));
  const rows = () => prisma.errorLog.upsert.mock.calls.map(([args]) => args.create);
  const form = () => app!.get(PublicIntakeRateLimitGuard).canActivate(formRequest);
  /** En az iki tam denetim geçti; bir uyarı üretilecek olsaydı üretilmişti. */
  const twoMoreChecks = async () => {
    const seen = redis.evals;
    await until(() => redis.evals >= seen + 2);
  };

  async function startApi(): Promise<void> {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PUBLIC_INTAKE_REDIS_CLIENT, useFactory: createPublicIntakeRedisClient },
        PublicIntakeRateLimitStore,
        PublicIntakeRateLimitGuard,
        { provide: ErrorLogService, useValue: new ErrorLogService(prisma as never) },
        IntegrationErrorReporter,
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    void app.get(PublicIntakeRateLimitStore).watch(20);
  }

  beforeEach(async () => {
    prisma.errorLog.upsert.mockReset().mockResolvedValue({});
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    redis = new FakeRedis();
    await redis.start();
    process.env.PUBLIC_INTAKE_REDIS_URL = `redis://kullanici:gizli-parola@127.0.0.1:${redis.port}`;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await redis.stop();
    jest.restoreAllMocks();
    if (envBefore === undefined) delete process.env.PUBLIC_INTAKE_REDIS_URL;
    else process.env.PUBLIC_INTAKE_REDIS_URL = envBefore;
  });

  it("Redis durunca, kimse formu açmadan uyarı üretilir: sunucu günlüğünde ve hata kayıtlarında", async () => {
    await startApi();
    await twoMoreChecks();
    expect(lines(warn, DOWN)).toEqual([]);
    expect(rows()).toEqual([]);

    await redis.stop();
    await until(() => rows().length === 1);

    const text = expect.stringMatching(/Müvekkiller bilgi formunu açamaz ve gönderemez\. Redis servisini denetleyin/);
    expect(lines(warn, DOWN)).toEqual([text]);
    expect(rows()).toEqual([
      expect.objectContaining({ level: "WARN", source: "API", endpoint: "publicIntake.redis", message: text }),
    ]);
    expect(rows()[0].metadata.safeErrorCode).toBe(DOWN);
  });

  it("kesinti sürerken uyarı yinelenmez; düzelince bildirilir ve yeni kesinti yeniden uyarır", async () => {
    await startApi();
    await twoMoreChecks();
    await redis.stop();
    await until(() => lines(warn, DOWN).length === 1);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(lines(warn, DOWN)).toHaveLength(1);

    await redis.start();
    await until(() => lines(log, UP).length === 1);
    await twoMoreChecks();
    expect(lines(warn, DOWN)).toHaveLength(1);

    await redis.stop();
    await until(() => lines(warn, DOWN).length === 2);
  }, 30_000);

  it("API, Redis yokken de açılır ve uyarır", async () => {
    await redis.stop();
    await startApi();

    await until(() => lines(warn, DOWN).length === 1);
  });

  it("Redis yokken form kapalı kalır (503); Redis gelince API yeniden başlatılmadan açılır", async () => {
    await startApi();
    await expect(form()).resolves.toBe(true);

    await redis.stop();
    await expect(form()).rejects.toBeInstanceOf(ServiceUnavailableException);

    await redis.start();
    await until(() => lines(log, UP).length === 1);
    await expect(form()).resolves.toBe(true);
  }, 30_000);

  it("bağlantıyı kabul edip yanıt vermeyen Redis de uyarı üretir ve form isteği askıda kalmaz (503)", async () => {
    redis.mode = "silent";
    await startApi();

    await expect(form()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await until(() => lines(warn, DOWN).length === 1);
  }, 30_000);

  it("belleği dolu Redis bağlantıyı kabul etse de uyarı üretilir; form kapalıdır (503)", async () => {
    redis.mode = "full";
    await startApi();

    await until(() => lines(warn, DOWN).length === 1);
    await expect(form()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("uyarıda Redis adresi, kullanıcı adı ve parola yer almaz", async () => {
    await startApi();
    await redis.stop();
    await until(() => rows().length === 1);

    const everything = JSON.stringify([warn, log, error].map((spy) => spy.mock.calls).concat([rows()]));
    expect(everything).not.toMatch(/gizli-parola|kullanici|redis:\/\/|127\.0\.0\.1/);
  });

  it("hata kaydı yazılamazsa API ve izleme sürer", async () => {
    prisma.errorLog.upsert.mockRejectedValue(new Error("veritabanı yok"));
    await startApi();
    await redis.stop();
    await until(() => lines(warn, DOWN).length === 1);

    await redis.start();
    await until(() => lines(log, UP).length === 1);
  });

  it("uygulama kapanınca izleme de durur", async () => {
    await startApi();
    await twoMoreChecks();
    await app!.close();
    app = undefined;
    await new Promise((r) => setTimeout(r, 300));
    const seen = redis.evals;
    await new Promise((r) => setTimeout(r, 300));

    expect(redis.evals).toBe(seen);
  });

  it("yalnız etkileşimli kipte uyarı sunucu günlüğünde kalır; zamanlanmış denetim veritabanına yazmaz", async () => {
    const modeBefore = process.env.HUKUK_INTERACTIVE_ONLY;
    process.env.HUKUK_INTERACTIVE_ONLY = "1";
    await redis.stop();
    try {
      await jest.isolateModulesAsync(async () => {
        const nest = await import("@nestjs/common");
        const limited = await import("../../client-intake-public/public-intake-rate-limit.store");
        const limitedWarn = jest.spyOn(nest.Logger.prototype, "warn").mockImplementation(() => undefined);
        const reporter = { report: jest.fn() };
        const store = new limited.PublicIntakeRateLimitStore({ disconnect: jest.fn() } as never, reporter as never);
        const watching = store.watch(20);
        await until(() => lines(limitedWarn, DOWN).length === 1);
        store.onModuleDestroy();
        await watching;

        expect(reporter.report).not.toHaveBeenCalled();
      });
    } finally {
      if (modeBefore === undefined) delete process.env.HUKUK_INTERACTIVE_ONLY;
      else process.env.HUKUK_INTERACTIVE_ONLY = modeBefore;
    }
  }, 30_000);
});

describe("K-EK-15 yayın kontrol listesi", () => {
  const STORE = "modules/client-intake-public/public-intake-rate-limit.store";
  let release: string;
  let redis: FakeRedis;

  /** Sürümün `apps/api` dizini: betiğin kullandığı iki kaynak gerçek dosyadan derlenir. */
  beforeAll(() => {
    release = mkdtempSync(join(tmpdir(), "kek15-yayin-"));
    const put = (file: string, text: string) => {
      const target = join(release, "dist/apps/api/src", `${file}.js`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    };
    for (const file of [STORE, "common/interactive-only"]) {
      const { outputText } = ts.transpileModule(readFileSync(join(API_ROOT, "src", `${file}.ts`), "utf8"), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2021,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
        },
      });
      put(file, outputText);
    }
    put("modules/error-log/integration-error-reporter", "exports.IntegrationErrorReporter = class {};");
  });

  afterAll(() => rmSync(release, { recursive: true, force: true }));

  beforeEach(async () => {
    redis = new FakeRedis();
    await redis.start();
  });

  afterEach(() => redis.stop());

  function runCheck(): Promise<{ code: number; output: string }> {
    return new Promise((done) => {
      execFile(
        process.execPath,
        [join(API_ROOT, "scripts/release-check-redis.cjs")],
        {
          cwd: release,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            NODE_PATH: join(API_ROOT, "node_modules"),
            PUBLIC_INTAKE_REDIS_URL: `redis://kullanici:gizli-parola@127.0.0.1:${redis.port}`,
          },
        },
        (failure, stdout, stderr) => done({ code: failure ? Number(failure.code) : 0, output: stdout + stderr }),
      );
    });
  }

  it("Redis çalışıyorsa denetim geçer", async () => {
    expect(await runCheck()).toEqual({ code: 0, output: expect.stringMatching(/^GEÇTİ: /) });
  }, 30_000);

  it("Redis duruyorsa denetim geçmez, ne yapılacağını söyler ve parolayı yazmaz", async () => {
    await redis.stop();
    const { code, output } = await runCheck();

    expect(code).toBe(1);
    expect(output).toMatch(/^GEÇMEDİ: .*Redis servisini ve PUBLIC_INTAKE_REDIS_URL \/ REDIS_URL ayarını denetleyip/);
    expect(output).not.toMatch(/gizli-parola|kullanici|redis:\/\//);
  }, 30_000);
});
