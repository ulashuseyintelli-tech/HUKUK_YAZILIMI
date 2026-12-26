// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "module";
import path from "path";
import { NextRequest } from "next/server";
import * as route from "../app/api/[[...path]]/route";

/**
 * AYNI ORIGIN /api — hedef ÇALIŞMA ANINDA okunur (owner kararı R8-3; 2026-09-21 sözleşmesinin devamı).
 * Korunan iddialar: yalnız `/api` taşınır; hedef iç adrestir (varsayılan 127.0.0.1:8080); alan adı içermez.
 * Değişen: hedef artık derlemeye (`routes-manifest.json`) yazılmaz, bu yüzden `rewrites` yoktur.
 */
const require = createRequire(import.meta.url);
const CONFIG_PATH = path.resolve(__dirname, "../../next.config.js");

function loadConfig() {
  delete require.cache[CONFIG_PATH];
  return require(CONFIG_PATH);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("next.config — iç API hedefi", () => {
  it("derleme çıktısına yazılan yönlendirme kuralı ya da ortam değeri tanımlamaz", () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:9000");
    const config = loadConfig();
    expect(config.rewrites).toBeUndefined();
    expect(JSON.stringify(config)).not.toMatch(/https?:\/\//);
  });

  it("ayar yokken çalışma anı varsayılanı 127.0.0.1:8080'dir", () => {
    vi.stubEnv("API_INTERNAL_URL", "");
    loadConfig();
    expect(process.env.API_INTERNAL_URL).toBe("http://127.0.0.1:8080");
  });

  it("verilen değer kullanılır; sondaki / temizlenir", () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:9000/");
    loadConfig();
    expect(process.env.API_INTERNAL_URL).toBe("http://127.0.0.1:9000");
  });
});

describe("/api yolu — istek iç API'ye aynen taşınır", () => {
  let server: Server;
  let base: string;
  let seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[];

  beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (req.url === "/api/bos") return res.writeHead(204).end();
        if (req.url === "/api/red") return res.writeHead(403, { "content-type": "application/json" }).end('{"code":"X"}');
        if (req.url === "/api/yonlen") return res.writeHead(302, { location: "/baska" }).end();
        return res.writeHead(200, { "set-cookie": ["a=1", "b=2"], "x-address-warning": "uyari" }).end("tamam");
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv("API_INTERNAL_URL", base);
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("yol, sorgu, yöntem, gövde ve yetki başlığı değişmez; bağlantı başlıkları taşınmaz", async () => {
    const response = await route.POST(new NextRequest("http://localhost:3002/api/cases/a%2Fb?x=1&x=2&y=%C3%B6+z", {
      method: "POST", body: '{"ad":"ğ"}',
      headers: { host: "localhost:3002", authorization: "Bearer sentetik", "idempotency-key": "k1", "content-length": "11", upgrade: "x" },
    }));
    expect(await response.text()).toBe("tamam");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/cases/a%2Fb?x=1&x=2&y=%C3%B6+z", body: '{"ad":"ğ"}' });
    expect(seen[0].headers).toMatchObject({
      authorization: "Bearer sentetik", "idempotency-key": "k1", host: base.slice(7), connection: "keep-alive", "x-forwarded-host": "localhost:3002",
    });
    expect(seen[0].headers.upgrade).toBeUndefined();
  });

  // Next, GET / HEAD gövdesini rotaya vermez; uzunluk başlığı yine de taşınırsa API gelmeyecek baytları bekler.
  it.each(["GET", "HEAD"] as const)("gövdesi iletilmeyen %s isteği gövde başlığı taşımaz ve asılı kalmaz", async (method) => {
    const response = await route[method](new NextRequest("http://localhost:3002/api/x", {
      method, headers: { "content-length": "7", "transfer-encoding": "chunked" }, signal: AbortSignal.timeout(3000),
    }));
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers).not.toHaveProperty("content-length");
    expect(seen[0].headers).not.toHaveProperty("transfer-encoding");
  });

  it("çerezler ayrı ayrı, özel başlıklar aynen döner; iç adres yanıtta görünmez", async () => {
    const response = await route.GET(new NextRequest("http://localhost:3002/api/x"));
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(response.headers.get("x-address-warning")).toBe("uyari");
    expect(JSON.stringify([...response.headers])).not.toContain(base.slice(7));
  });

  it.each([["bos", 204], ["red", 403], ["yonlen", 302]])("durum kodu değişmez: %s → %i", async (name, status) => {
    const response = await route.GET(new NextRequest(`http://localhost:3002/api/${name}`));
    expect(response.status).toBe(status);
    if (status === 403) expect(await response.json()).toEqual({ code: "X" });
    if (status === 302) expect(response.headers.get("location")).toBe("/baska");
    expect(seen).toHaveLength(1);
  });

  it("API yanıt vermiyorsa 502 döner; ileti iç adres içermez ve işlemin yapılmadığını iddia etmez", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:1");
    const response = await route.POST(new NextRequest("http://localhost:3002/api/x", { method: "POST" }));
    expect(response.status).toBe(502);
    const { message } = await response.json();
    expect(message).toMatch(/yanıt alınamadı/);
    expect(message).not.toMatch(/127\.0\.0\.1|ECONN|yapılmadı/i);
  });

  // Oturum / yetki denetimi yükleme gövdesinden ÖNCE yanıt verir; kullanıcı 502 değil gerçek nedeni görmelidir.
  it.each([401, 403])("API gövdeyi okumadan %i dönerse büyük yüklemede de o yanıt iletilir", async (status) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(status, { "content-type": "application/json" }).end('{"message":"gerçek neden"}');
    });
    const size = 8 << 20;
    const results: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent === size) return controller.close();
          sent += 65536;
          controller.enqueue(new Uint8Array(65536));
        },
      });
      const response = await route.POST(new NextRequest("http://localhost:3002/api/yukle", {
        method: "POST", body, ...{ duplex: "half" }, headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(size) },
      }));
      results.push(`${response.status} ${(await response.json()).message}`);
      // Kalan gövde okunup atılır; okunmazsa tarayıcının bağlantısı takılır ve sonraki isteği kopar.
      await vi.waitFor(() => expect(sent).toBe(size));
    }
    expect(results).toEqual(Array(20).fill(`${status} gerçek neden`));
  });

  // Başarılı istekte API bağlantıyı açık bırakır; paylaşılan bağlantı havuzu olsaydı sonraki istek onu yeniden kullanırdı.
  it("ardışık başarılı isteklerin her biri yeni bağlantı açar: API'nin o an kapattığı boş bağlantıya yazma isteği düşmez", async () => {
    let connections = 0;
    server.on("connection", () => { connections += 1; });
    for (let i = 0; i < 10; i += 1) {
      const response = await route.POST(new NextRequest("http://localhost:3002/api/x", { method: "POST", body: "{}", headers: { "content-length": "2" } }));
      expect(await response.text()).toBe("tamam");
      await new Promise((done) => setTimeout(done, 20));
    }
    expect(seen).toHaveLength(10);
    expect(connections).toBe(10);
  });

  // Çerçevesiz yazılan gövde kaybolur ya da API onu aynı bağlantıdaki İKİNCİ istek olarak okur.
  it.each(["DELETE", "OPTIONS", "PATCH", "POST", "PUT"] as const)("uzunluğu bildirilmeyen %s gövdesi de tek istek olarak, eksiksiz gider", async (method) => {
    const body = "GET /api/ikinci HTTP/1.1\r\nHost: x\r\n\r\n";
    const response = await route[method](new NextRequest("http://localhost:3002/api/x", { method, body, headers: { "transfer-encoding": "chunked" } }));
    expect(response.status).toBe(200);
    await response.text();
    expect(seen.map((r) => [r.method, r.url, r.body])).toEqual([[method, "/api/x", body]]);
  });

  it("API'nin kullandığı bütün yöntemler taşınır", () => {
    expect(["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"].filter((method) => !(method in route))).toEqual([]);
  });
});
