import type { INestApplication } from "@nestjs/common";
import { createServer, type Server } from "node:http";
import { isIP, type AddressInfo } from "node:net";

/**
 * K-EK-23: API varsayılan olarak yalnız çalıştığı bilgisayardan erişilir. Personel ve portal istekleri aynı
 * makinedeki web sunucusundan ya da ters vekilden gelir; API portunun ağa açılması gerekmez.
 *
 * İki adres ailesi birlikte dinlenir: `localhost` bazı istemcilerde `::1` olarak çözülür ve canlı başlatıcı
 * (`ops/runtime-launcher/start-api.ps1`, `ListenFamilies`) ikisini de görmeden API'yi başladı saymaz.
 */
const LOOPBACK_HOSTS = ["127.0.0.1", "::1"];

/**
 * `API_LISTEN_HOST` ağa açma ayarıdır ve tek bir IP adresi alır: kapsayıcıda `0.0.0.0`, bütün arayüzler için `::`
 * (IPv4 + IPv6). Geçersiz değerde API başlamaz; sessizce başka bir adreste dinlemez.
 */
export function resolveListenHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.API_LISTEN_HOST?.trim();
  if (!configured) return LOOPBACK_HOSTS;
  if (!isIP(configured)) {
    throw new Error(
      "API_LISTEN_HOST geçersiz: tek bir IP adresi yazın (örneğin 0.0.0.0) ya da ayarı kaldırın. Ayar yokken API yalnız bu bilgisayardan erişilir.",
    );
  }
  return [configured];
}

/** Nest tek soket açar. Kalan adresler aynı portta, aynı istek işleyicisiyle dinlenir ve uygulamayla birlikte kapanır. */
export async function listenAlsoOn(app: INestApplication, hosts: string[]): Promise<void> {
  const primary: Server = app.getHttpServer();
  const { port } = primary.address() as AddressInfo;
  for (const host of hosts) {
    const server = createServer(app.getHttpAdapter().getInstance());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      // IPv6'sı kapalı makinede ilk adres yeter. Portu başka bir süreç tutuyorsa açılış durur.
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    primary.once("close", () => server.close());
  }
}
