/**
 * K-EK-23 (dinleme adresi kolu): API hangi ağ arayüzünde dinler?
 *
 * `main.ts` bootstrap'ı gerçekten çalışır; yalnız `AppModule` küçük bir modülle değişir (DB yok, boş port).
 * Ölçüm soketin kendisinden yapılır: dinleme adresi, geri döngüden erişim ve makinenin ağ adresinden erişim.
 */
import type { INestApplication } from "@nestjs/common";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect, createServer, isIP, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve as resolvePath } from "node:path";
import { listenAlsoOn, resolveListenHosts } from "../listen-address";

const mockWatchRedis = jest.fn();
jest.mock("../modules/client-intake-public/public-intake-rate-limit.store", () => ({
  PublicIntakeRateLimitStore: class {},
}));
jest.mock("../app.module", () => {
  const { Controller, Get, Module } = jest.requireActual("@nestjs/common");
  const { PublicIntakeRateLimitStore } = jest.requireMock(
    "../modules/client-intake-public/public-intake-rate-limit.store",
  );
  class PingController {
    ping() {
      return { ok: true };
    }
  }
  Controller("ping")(PingController);
  Get()(PingController.prototype, "ping", Object.getOwnPropertyDescriptor(PingController.prototype, "ping"));
  class AppModule {}
  Module({
    controllers: [PingController],
    providers: [{ provide: PublicIntakeRateLimitStore, useValue: { watch: mockWatchRedis } }],
  })(AppModule);
  return { AppModule };
});

const addresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
const networkIpv4 = addresses.filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
const ipv6Loopback = addresses.some((a) => a.address === "::1");

const envBefore = { PORT: process.env.PORT, API_LISTEN_HOST: process.env.API_LISTEN_HOST };
let app: INestApplication | undefined;

function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(8_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** `main.ts` dosyasını temiz bir modül kaydında çalıştırır ve "çalışıyor" satırını bekler. */
async function startMain(listenHost?: string) {
  process.env.PORT = "0";
  if (listenHost === undefined) delete process.env.API_LISTEN_HOST;
  else process.env.API_LISTEN_HOST = listenHost;

  const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  await jest.isolateModulesAsync(async () => {
    const { Logger } = await import("@nestjs/common");
    const { NestFactory } = await import("@nestjs/core");
    Logger.overrideLogger(false);
    const create = jest.spyOn(NestFactory, "create");
    await import("../main");
    for (let i = 0; i < 200 && log.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    app = await (create.mock.results[0].value as Promise<INestApplication>);
  });
  const { address, port } = app!.getHttpServer().address() as AddressInfo;
  return { address, port, log: log.mock.calls.flat().join(" ") };
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  jest.restoreAllMocks();
  for (const [key, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("K-EK-23 API dinleme adresi", () => {
  it("ayar yokken yalnız bu bilgisayardan erişilir; ağ adresinden bağlanılamaz", async () => {
    const { address, port } = await startMain();

    expect(address).toBe("127.0.0.1");
    await expect((await fetch(`http://127.0.0.1:${port}/api/ping`)).json()).resolves.toEqual({ ok: true });
    expect(await Promise.all(networkIpv4.map((host) => reachable(host, port)))).toEqual(networkIpv4.map(() => false));
  }, 60_000);

  it("`localhost` adını ::1 olarak çözen istemci de aynı porttan yanıt alır", async () => {
    const { port } = await startMain();

    expect(await reachable("::1", port)).toBe(ipv6Loopback);
    if (ipv6Loopback) await expect((await fetch(`http://[::1]:${port}/api/ping`)).json()).resolves.toEqual({ ok: true });
  }, 60_000);

  it("API_LISTEN_HOST ile ağa açmak bilinçli bir seçimdir", async () => {
    const { address, port } = await startMain("0.0.0.0");

    expect(address).toBe("0.0.0.0");
    expect(await Promise.all(networkIpv4.map((host) => reachable(host, port)))).toEqual(networkIpv4.map(() => true));
  }, 60_000);

  it("uygulama kapanınca iki adres de kapanır", async () => {
    const { port } = await startMain();
    await app!.close();
    app = undefined;

    expect(await Promise.all(["127.0.0.1", "::1"].map((host) => reachable(host, port)))).toEqual([false, false]);
  }, 60_000);
});

describe("K-EK-15 Redis izlemesi", () => {
  it("API açılınca izleme bir kez başlar", async () => {
    mockWatchRedis.mockClear();
    await startMain();

    expect(mockWatchRedis).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe("K-EK-23 dinleme ayarı", () => {
  it.each(["herkes", "localhost", "127.0.0.1:8080", "http://0.0.0.0", "0.0.0.0, ::1"])(
    "IP adresi olmayan değer reddedilir: %s",
    (value) => {
      expect(() => resolveListenHosts({ API_LISTEN_HOST: value })).toThrow(/^API_LISTEN_HOST geçersiz: tek bir IP adresi yazın/);
    },
  );

  it("boş bırakılan ayar ağa açmaz", () => {
    expect(resolveListenHosts({ API_LISTEN_HOST: "  " })).toEqual(resolveListenHosts({}));
  });

  it("kapsayıcı imajı yayımlanan bağlantı noktası için bütün arayüzleri dinler", () => {
    const dockerfile = readFileSync(resolvePath(__dirname, "../../../../docker/Dockerfile.api"), "utf8");
    const host = /^ENV API_LISTEN_HOST=(\S+)\s*$/m.exec(dockerfile)?.[1];

    expect(resolveListenHosts({ API_LISTEN_HOST: host })).toEqual(["0.0.0.0"]);
  });

  it("örnek ortam dosyası dinleme adresini ve form Redis adresini değersiz anlatır", () => {
    const example = readFileSync(resolvePath(__dirname, "../../.env.example"), "utf8");

    for (const key of ["API_LISTEN_HOST", "PUBLIC_INTAKE_REDIS_URL"]) {
      expect(example).toMatch(new RegExp(`^#[^\\r\\n]+\\r?\\n${key}=\\r?$`, "m"));
    }
  });

  it("canlı başlatıcının beklediği bütün adres aileleri varsayılanda vardır", () => {
    const launcher = readFileSync(resolvePath(__dirname, "../../../../ops/runtime-launcher/start-api.ps1"), "utf8");
    const families = /ListenFamilies\s*=\s*@\(([^)]*)\)/.exec(launcher)?.[1].match(/V[46]/g);

    expect(resolveListenHosts({}).map((host) => `V${isIP(host)}`)).toEqual(families);
  });
});

describe("K-EK-23 ikinci adres", () => {
  async function smallApp() {
    const { NestFactory } = await import("@nestjs/core");
    const { AppModule } = await import("../app.module");
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    return { app, port: (app.getHttpServer().address() as AddressInfo).port };
  }

  it("IPv6 adresi olmayan makinede API 127.0.0.1 ile çalışmayı sürdürür", async () => {
    const small = await smallApp();

    // 2001:db8::/32 belgeleme önekidir; bu makineye atanmış olamaz.
    await expect(listenAlsoOn(small.app, ["2001:db8::1"])).resolves.toBeUndefined();
    expect(await reachable("127.0.0.1", small.port)).toBe(true);
  });

  (ipv6Loopback ? it : it.skip)("aynı portu ::1 üzerinde başka süreç tutuyorsa açılış durur", async () => {
    const small = await smallApp();
    const other = createServer().listen(small.port, "::1");
    await once(other, "listening");
    try {
      await expect(listenAlsoOn(small.app, ["::1"])).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      await new Promise((r) => other.close(r));
    }
  });
});
