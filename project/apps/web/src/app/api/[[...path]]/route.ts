import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { NextRequest } from "next/server";

/**
 * AYNI ORIGIN /api → iç API (owner kararı R8-3: API adresi web derlemesine gömülmez).
 *
 * `next.config.js` yönlendirmesi hedefi derleme anında `routes-manifest.json` içine yazıyordu; middleware
 * yönlendirmesi ise iç adresi yanıt başlığında tarayıcıya gösterir. Burada hedef her istekte ortamdan okunur.
 * Ayar yokken kullanılan varsayılan `next.config.js` içindedir (çalışma anında yüklenir, derleme çıktısına girmez).
 * Dış erişimde kenar katmanı `/api`'yi doğrudan API'ye yollar; bu yol kenarsız erişim içindir (ör. localhost).
 *
 * Gövdeler iki yönde akıtılır; zaman sınırı konmaz, yanıt sıkıştırılmaz (API'ye doğrudan bağlanmakta olduğu gibi).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Yalnız tek bağlantıya ait başlıklar; iki yönde de taşınmaz. */
const CONNECTION_HEADERS = new Set([
  "connection", "expect", "host", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);

/**
 * `agent: false`: her istek yeni bağlantı açar; API'nin o an kapattığı boş bağlantıya yazma isteği düşüp sonucu belirsiz kalmaz.
 *
 * API gövdeyi okumadan da yanıt verebilir (yüklemeden önce çalışan 401 / 403 denetimi). O yanıt kaybolmasın diye:
 * - `connection: keep-alive` gönderilir; yoksa API yanıttan hemen sonra soketi kapatır ve süren yazma hatası yanıtı ezer.
 * - Yanıt bitince API bağlantısı burada kapanır, tarayıcının gönderdiği kalan gövde okunup atılır; okunmazsa tarayıcının
 *   bağlantısı takılır ve sonraki isteği kopar.
 */
function openUpstream(request: NextRequest): Promise<IncomingMessage> {
  const url = new URL(`${process.env.API_INTERNAL_URL}${request.nextUrl.pathname}${request.nextUrl.search}`);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (!CONNECTION_HEADERS.has(name)) headers[name] = value;
  });
  headers.connection = "keep-alive";
  headers["x-forwarded-host"] = request.headers.get("host") ?? "";
  const hasBody = request.headers.has("transfer-encoding") || Number(request.headers.get("content-length")) > 0;
  const upload = hasBody ? request.body : null;
  // Next, GET / HEAD gövdesini vermez. Gövde gitmiyorsa uzunluğu da gitmez; yoksa API gelmeyecek baytları bekler.
  if (!upload) delete headers["content-length"];
  // Uzunluğu bilinmeyen gövde parçalı gider. Node, DELETE / OPTIONS için bunu kendiliğinden yazmaz; API gövdeyi ikinci istek sanabilir.
  else if (!headers["content-length"]) headers["transfer-encoding"] = "chunked";

  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = send(url, { method: request.method, headers, agent: false, signal: request.signal }, (response) => {
      response.once("end", () => {
        if (!outgoing.writableFinished) outgoing.destroy();
      });
      resolve(response);
    });
    outgoing.on("error", reject);
    if (upload) {
      const body = Readable.fromWeb(upload as NodeReadableStream);
      body.on("error", (error) => outgoing.destroy(error));
      outgoing.once("close", () => body.unpipe(outgoing).resume());
      body.pipe(outgoing);
    } else {
      outgoing.end();
    }
  });
}

async function forward(request: NextRequest): Promise<Response> {
  try {
    const upstream = await openUpstream(request);
    const status = upstream.statusCode ?? 502;
    const headers = new Headers();
    for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
      const name = upstream.rawHeaders[i];
      if (!CONNECTION_HEADERS.has(name.toLowerCase())) headers.append(name, upstream.rawHeaders[i + 1]);
    }
    const bodyless = request.method === "HEAD" || status === 204 || status === 205 || status === 304;
    if (bodyless) upstream.resume();
    return new Response(bodyless ? null : (Readable.toWeb(upstream) as ReadableStream), {
      status, statusText: upstream.statusMessage, headers,
    });
  } catch (error) {
    // İstek API'ye ulaşmış olabilir: ileti "yapılmadı" demez. Ayrıntı yalnız sunucu günlüğündedir.
    if (!request.signal.aborted) console.error("API isteği iletilemedi", error);
    return Response.json(
      { statusCode: 502, message: "Sunucudan yanıt alınamadı. Sorun sürerse büro yöneticisine bildirin." },
      { status: 502 },
    );
  }
}

export {
  forward as DELETE,
  forward as GET,
  forward as HEAD,
  forward as OPTIONS,
  forward as PATCH,
  forward as POST,
  forward as PUT,
};
