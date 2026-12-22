import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import PortalMessagesPage from "@/app/portal/messages/page";

/**
 * CLIENT-P2-U03-I03 — portal messages sayfasının, backend'in artık explicit-select ile
 * döndüğü daraltılmış response şekline uyumunu doğrular: onaylı alanlar render edilir,
 * senderId response'ta bulunsa bile (legacy/beklenmedik alan) hiç render edilmez veya
 * kullanılmaz, mevcut send/mark-read/polling/loading/empty davranışı DEĞİŞMEDİ.
 */
const CLIENT_MSG = {
  id: "msg-1",
  content: "Merhaba, dosyam hakkında bilgi alabilir miyim?",
  senderType: "CLIENT",
  senderName: "Müvekkil",
  isRead: false,
  createdAt: "2026-01-01T10:00:00.000Z",
};

const OFFICE_MSG = {
  id: "msg-2",
  content: "Elbette, size yardımcı olalım.",
  senderType: "OFFICE",
  senderName: "Av. Test Avukat",
  isRead: true,
  createdAt: "2026-01-01T10:05:00.000Z",
};

function buildFetchRouter(opts: {
  list: any;
  listAfterSend?: any;
  sendResponse?: any;
}) {
  let listCallCount = 0;
  return vi.fn((url: string, init?: any) => {
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/portal/messages/mark-read")) {
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
    }
    if (url.endsWith("/api/portal/messages")) {
      if (method === "GET") {
        listCallCount++;
        const body = listCallCount === 1 ? opts.list : (opts.listAfterSend ?? opts.list);
        return Promise.resolve({ ok: true, json: async () => body });
      }
      if (method === "POST") {
        return Promise.resolve({ ok: true, json: async () => opts.sendResponse ?? {} });
      }
    }
    return Promise.reject(new Error(`Unhandled fetch: ${method} ${url}`));
  });
}

describe("Portal messages page — CLIENT-P2-U03-I03 explicit projection", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("portal_token", "test-token");
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("[1] CLIENT mesajı render edilir", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());
  });

  it("[2] OFFICE mesajı render edilir", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [OFFICE_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(OFFICE_MSG.content)).toBeTruthy());
  });

  it("[3] senderName render edilir", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG, OFFICE_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText("Müvekkil")).toBeTruthy());
    expect(screen.getByText("Av. Test Avukat")).toBeTruthy();
  });

  it("[4] content render edilir", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());
  });

  it("[5] timestamp render edilir", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());
    const expectedTimestamp = new Date(CLIENT_MSG.createdAt).toLocaleString("tr-TR");
    expect(screen.getByText(expectedTimestamp)).toBeTruthy();
  });

  it("[6] CLIENT/OFFICE görsel yönelimi korunur", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG, OFFICE_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());

    const clientBubble = screen.getByText(CLIENT_MSG.content).parentElement;
    const clientOuter = clientBubble?.parentElement;
    expect(clientOuter?.className).toContain("justify-end");
    expect(clientBubble?.className).toContain("bg-blue-600");

    const officeBubble = screen.getByText(OFFICE_MSG.content).closest('.rounded-lg');
    const officeOuter = officeBubble?.parentElement;
    expect(officeOuter?.className).toContain("justify-start");
    expect(officeBubble?.className).toContain("bg-gray-100");
  });

  it("[7] senderId fixture'da olsa bile hiçbir yerde render edilmez (legacy alan)", async () => {
    const legacyMsg = { ...CLIENT_MSG, senderId: "leaked-internal-actor-id" };
    vi.stubGlobal("fetch", buildFetchRouter({ list: [legacyMsg] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());
    expect(screen.queryByText(/leaked-internal-actor-id/)).toBeNull();
  });

  it("[8] sayfa clientId/tenantId/caseId'e bağımlı değildir (fixture'da hiç yok, çökme olmaz)", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [CLIENT_MSG, OFFICE_MSG] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());
    expect(screen.getByText(OFFICE_MSG.content)).toBeTruthy();
  });

  it("[9] mesaj gönderme başarılı olunca input temizlenir", async () => {
    const fetchMock = buildFetchRouter({ list: [] });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText("Henüz mesaj yok")).toBeTruthy());

    const textarea = screen.getByPlaceholderText("Mesajınızı yazın...") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Yeni mesajım" } });
    expect(textarea.value).toBe("Yeni mesajım");

    fireEvent.click(screen.getByText("Gönder"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/portal/messages"),
        expect.objectContaining({ method: "POST" })
      )
    );
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("[10] mesaj gönderme başarılı olunca liste yenilenir", async () => {
    const fetchMock = buildFetchRouter({ list: [CLIENT_MSG], listAfterSend: [CLIENT_MSG, OFFICE_MSG] });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText(CLIENT_MSG.content)).toBeTruthy());

    const textarea = screen.getByPlaceholderText("Mesajınızı yazın...");
    fireEvent.change(textarea, { target: { value: "Yeni mesajım" } });
    fireEvent.click(screen.getByText("Gönder"));

    await waitFor(() => expect(screen.getByText(OFFICE_MSG.content)).toBeTruthy());
  });

  it("[11] Enter gönderir; Shift+Enter göndermez", async () => {
    const fetchMock = buildFetchRouter({ list: [] });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText("Henüz mesaj yok")).toBeTruthy());

    const textarea = screen.getByPlaceholderText("Mesajınızı yazın...") as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: "Shift enter denemesi" } });
    fireEvent.keyPress(textarea, { key: "Enter", code: "Enter", charCode: 13, keyCode: 13, shiftKey: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(
      fetchMock.mock.calls.some(
        ([url, init]: any) => url.endsWith("/api/portal/messages") && (init?.method || "GET").toUpperCase() === "POST"
      )
    ).toBe(false);

    fireEvent.keyPress(textarea, { key: "Enter", code: "Enter", charCode: 13, keyCode: 13, shiftKey: false });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/portal/messages"),
        expect.objectContaining({ method: "POST" })
      )
    );
  });

  it("[11b] F09 R03 PR-6: mesaj girişi sunucudaki üst sınırla (5000) sınırlıdır", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText("Henüz mesaj yok")).toBeTruthy());
    expect(screen.getByPlaceholderText("Mesajınızı yazın...").getAttribute("maxlength")).toBe("5000");
  });

  it("[12] 4d listing does not acknowledge; only the opened incoming ID is sent", async () => {
    const fetchMock = buildFetchRouter({ list: [{ ...OFFICE_MSG, isRead: false }, CLIENT_MSG] });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    await screen.findByText(OFFICE_MSG.content);
    expect(fetchMock.mock.calls.filter(([url]: any) => url.includes('/mark-read'))).toHaveLength(0);
    const details = screen.getByText(OFFICE_MSG.content).closest('details')!;
    expect(details.open).toBe(false); details.open = true; fireEvent(details, new Event("toggle"));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/portal/messages/mark-read"),
        expect.objectContaining({ method: "POST", body: JSON.stringify({ messageId: OFFICE_MSG.id }) })
      )
    );
  });

  it("[13] mevcut loading davranışı korunur (fetch çözülmeden spinner görünür)", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const { container } = render(<PortalMessagesPage />);
    expect(container.querySelector(".animate-spin")).toBeTruthy();
  });

  it("[14] mevcut boş-liste davranışı korunur", async () => {
    vi.stubGlobal("fetch", buildFetchRouter({ list: [] }));
    render(<PortalMessagesPage />);
    await waitFor(() => expect(screen.getByText("Henüz mesaj yok")).toBeTruthy());
  });

  it("[15] 10 saniyelik polling korunur ve unmount interval'ı temizler", async () => {
    vi.useFakeTimers();
    const fetchMock = buildFetchRouter({ list: [CLIENT_MSG] });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<PortalMessagesPage />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const listCallsBefore = fetchMock.mock.calls.filter(([u]: any) => u.endsWith("/api/portal/messages")).length;

    await vi.advanceTimersByTimeAsync(10000);
    const listCallsAfterOneTick = fetchMock.mock.calls.filter(([u]: any) => u.endsWith("/api/portal/messages")).length;
    expect(listCallsAfterOneTick).toBeGreaterThan(listCallsBefore);

    unmount();
    const listCallsAtUnmount = fetchMock.mock.calls.filter(([u]: any) => u.endsWith("/api/portal/messages")).length;
    await vi.advanceTimersByTimeAsync(30000);
    const listCallsAfterUnmount = fetchMock.mock.calls.filter(([u]: any) => u.endsWith("/api/portal/messages")).length;
    expect(listCallsAfterUnmount).toBe(listCallsAtUnmount);
  });
});

/**
 * F09 R03 PR-7 (tercih 12, paket §7 madde 10) — sunucu EN YENİ sayfayı (50 kayıt, artan sırada) döndürür; eski
 * mesajlar `?before=<mesajId>` ile okunur. 51+ mesajlı yazışmada en yeni büro mesajı ekranda görünür, açılınca
 * okundu kaydı o kimlikle gider; eski sayfa ve yoklama birbirinin satırlarını silmez.
 */
describe("Portal messages page — F09 R03 PR-7 en yeni sayfa ve sayfalama", () => {
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    id: `m-${String(n).padStart(3, "0")}`,
    content: `Sentetik mesaj ${n}`,
    senderType: n % 2 ? "CLIENT" : "OFFICE",
    senderName: n % 2 ? "Müvekkil" : "Sentetik Büro",
    isRead: true,
    createdAt: new Date(Date.UTC(2026, 2, 1, 8, 0, n)).toISOString(),
    ...over,
  });
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
  /** 51 mesajlı yazışmanın en yeni sayfası: 2..51; en yenisi (51) okunmamış büro mesajı. */
  const NEWEST_PAGE = [...range(2, 50), row(51, { senderType: "OFFICE", senderName: "Sentetik Büro", isRead: false })];
  const OLDER_PAGE = [row(1)];

  function pagedRouter(opts: { latest: () => any[]; older?: (before: string) => Promise<any> | any }) {
    return vi.fn((url: string, init?: any) => {
      const method = (init?.method || "GET").toUpperCase();
      const u = new URL(url);
      if (u.pathname === "/api/portal/messages/mark-read") return Promise.resolve({ ok: true, status: 201, json: async () => ({ success: true }) });
      if (u.pathname === "/api/portal/messages" && method === "POST") return Promise.resolve({ ok: true, status: 201, json: async () => ({}) });
      if (u.pathname === "/api/portal/messages" && u.searchParams.has("before")) {
        return Promise.resolve(opts.older ? opts.older(u.searchParams.get("before")!) : { ok: true, status: 200, json: async () => OLDER_PAGE });
      }
      if (u.pathname === "/api/portal/messages") return Promise.resolve({ ok: true, status: 200, json: async () => opts.latest() });
      return Promise.reject(new Error(`Unhandled fetch: ${method} ${url}`));
    });
  }
  const olderCalls = (mock: ReturnType<typeof pagedRouter>) => mock.mock.calls.filter(([u]: any) => String(u).includes("?before="));
  const shownContents = (container: HTMLElement) => Array.from(container.querySelectorAll("p.whitespace-pre-wrap")).map(p => p.textContent);

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("portal_token", "test-token");
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("[P7-1] 51 mesajlı yazışmada en yeni büro mesajı görünür; açılınca okundu kaydı TAM o kimlikle gider", async () => {
    const fetchMock = pagedRouter({ latest: () => NEWEST_PAGE });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<PortalMessagesPage />);
    const newest = await screen.findByText("Sentetik mesaj 51");
    expect(shownContents(container)).toHaveLength(50);
    expect(shownContents(container).at(-1)).toBe("Sentetik mesaj 51");
    // İlk okuma sorgu parametresizdir ve listeleme okundu kaydı üretmez (4d).
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/portal\/messages$/);
    expect(fetchMock.mock.calls.filter(([u]: any) => String(u).includes("/mark-read"))).toHaveLength(0);
    const details = newest.closest("details")!;
    details.open = true; fireEvent(details, new Event("toggle"));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]: any) => String(u).includes("/mark-read"))).toHaveLength(1));
    const [, init] = fetchMock.mock.calls.find(([u]: any) => String(u).includes("/mark-read"))!;
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ messageId: "m-051" }) });
  });

  it("[P7-2] tam sayfa (50) geldiyse 'Daha eski mesajları göster' görünür; eksik sayfada görünmez", async () => {
    vi.stubGlobal("fetch", pagedRouter({ latest: () => NEWEST_PAGE }));
    const first = render(<PortalMessagesPage />);
    expect(await screen.findByRole("button", { name: "Daha eski mesajları göster" })).toBeTruthy();
    first.unmount();
    vi.stubGlobal("fetch", pagedRouter({ latest: () => range(1, 49) }));
    render(<PortalMessagesPage />);
    await screen.findByText("Sentetik mesaj 49");
    expect(screen.queryByRole("button", { name: "Daha eski mesajları göster" })).toBeNull();
  });

  it("[P7-3] eski sayfa en eski yüklü kimlikle istenir, listenin BAŞINA eklenir; en yeni mesaj kalır, alta kaydırılmaz", async () => {
    const fetchMock = pagedRouter({ latest: () => NEWEST_PAGE });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<PortalMessagesPage />);
    const button = await screen.findByRole("button", { name: "Daha eski mesajları göster" });
    const scrollsBefore = (Element.prototype.scrollIntoView as any).mock.calls.length;
    fireEvent.click(button);
    await screen.findByText("Sentetik mesaj 1");
    const [url, init] = olderCalls(fetchMock)[0];
    expect(String(url)).toMatch(/\/api\/portal\/messages\?before=m-002$/);
    expect(init).toMatchObject({ headers: { Authorization: "Bearer test-token" } });
    expect(shownContents(container)).toHaveLength(51);
    expect(shownContents(container)[0]).toBe("Sentetik mesaj 1");
    expect(shownContents(container).at(-1)).toBe("Sentetik mesaj 51");
    expect((Element.prototype.scrollIntoView as any).mock.calls.length).toBe(scrollsBefore);
    // Dönen sayfa eksik (1 < 50): daha eski mesaj kalmadı.
    expect(screen.queryByRole("button", { name: "Daha eski mesajları göster" })).toBeNull();
    expect(fetchMock.mock.calls.filter(([u]: any) => String(u).includes("/mark-read"))).toHaveLength(0);
  });

  it("[P7-4] mesaj kimliği sorguya kodlanarak yazılır", async () => {
    const odd = [row(1, { id: "a/b?c&d=e" }), ...range(2, 50)];
    const fetchMock = pagedRouter({ latest: () => odd, older: () => ({ ok: true, status: 200, json: async () => [] }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Daha eski mesajları göster" }));
    await waitFor(() => expect(olderCalls(fetchMock)).toHaveLength(1));
    expect(String(olderCalls(fetchMock)[0][0])).toMatch(/\?before=a%2Fb%3Fc%26d%3De$/);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Daha eski mesajları göster" })).toBeNull());
  });

  it("[P7-5] 10 sn yoklaması yüklenmiş eski sayfayı SİLMEZ; yeni gelen mesaj sona eklenir", async () => {
    vi.useFakeTimers();
    let latest: any[] = NEWEST_PAGE;
    const fetchMock = pagedRouter({ latest: () => latest });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<PortalMessagesPage />);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Daha eski mesajları göster" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Daha eski mesajları göster" }));
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 1")).toBeTruthy());
    // Sunucu artık 3..52'yi döndürür (bir yeni mesaj geldi); 1 ve 2 daha önce yüklendi.
    latest = [...NEWEST_PAGE.slice(1), row(52)];
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 52")).toBeTruthy());
    expect(shownContents(container)).toHaveLength(52);
    expect(shownContents(container).slice(0, 3)).toEqual(["Sentetik mesaj 1", "Sentetik mesaj 2", "Sentetik mesaj 3"]);
    expect(new Set(shownContents(container)).size).toBe(52);
  });

  it("[P7-6] yoklama sayfası yüklü listeyle hiç kesişmiyorsa liste tümüyle yenilenir (arada görünmeyen boşluk kalmaz)", async () => {
    vi.useFakeTimers();
    let latest: any[] = NEWEST_PAGE;
    vi.stubGlobal("fetch", pagedRouter({ latest: () => latest }));
    const { container } = render(<PortalMessagesPage />);
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 51")).toBeTruthy());
    latest = range(101, 150);
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 150")).toBeTruthy());
    expect(shownContents(container)).toHaveLength(50);
    expect(screen.queryByText("Sentetik mesaj 51")).toBeNull();
    expect(screen.getByRole("button", { name: "Daha eski mesajları göster" })).toBeTruthy();
  });

  it("[P7-7] eski sayfa okuma hatası görünür olur, yüklü liste korunur; yeniden deneme başarılı olur", async () => {
    let attempt = 0;
    const fetchMock = pagedRouter({
      latest: () => NEWEST_PAGE,
      older: () => (++attempt === 1 ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => OLDER_PAGE }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<PortalMessagesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Daha eski mesajları göster" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Daha eski mesajlar yüklenemedi");
    expect(shownContents(container)).toHaveLength(50);
    expect(screen.getByText("Sentetik mesaj 51")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Daha eski mesajları göster" }));
    await screen.findByText("Sentetik mesaj 1");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("[P7-8] eski sayfa gövdesi dizi değilse başarı sayılmaz; liste değişmez", async () => {
    vi.stubGlobal("fetch", pagedRouter({ latest: () => NEWEST_PAGE, older: () => ({ ok: true, status: 200, json: async () => ({ messages: OLDER_PAGE }) }) }));
    const { container } = render(<PortalMessagesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Daha eski mesajları göster" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(shownContents(container)).toHaveLength(50);
  });

  it("[P7-9] bekleyen eski sayfa isteği varken ikinci tıklama yeni istek göndermez", async () => {
    let release!: (value: unknown) => void;
    const fetchMock = pagedRouter({ latest: () => NEWEST_PAGE, older: () => new Promise(resolve => { release = resolve; }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Daha eski mesajları göster" }));
    const waiting = await screen.findByRole("button", { name: "Yükleniyor..." });
    expect(waiting).toHaveProperty("disabled", true);
    fireEvent.click(waiting);
    expect(olderCalls(fetchMock)).toHaveLength(1);
    release({ ok: true, status: 200, json: async () => OLDER_PAGE });
    await screen.findByText("Sentetik mesaj 1");
  });

  it("[P7-10] eski sayfa yanıtı beklenirken oturum değişirse bayat sayfa listeye yazılmaz", async () => {
    let release!: (value: unknown) => void;
    vi.stubGlobal("fetch", pagedRouter({ latest: () => NEWEST_PAGE, older: () => new Promise(resolve => { release = resolve; }) }));
    render(<PortalMessagesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Daha eski mesajları göster" }));
    await screen.findByRole("button", { name: "Yükleniyor..." });
    localStorage.setItem("portal_token", "other-session-token");
    release({ ok: true, status: 200, json: async () => OLDER_PAGE });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Yükleniyor..." })).toBeNull());
    expect(screen.queryByText("Sentetik mesaj 1")).toBeNull();
  });

  it("[P7-11] eski sayfa yüklüyken yeni mesaj getirmeyen yoklama ve okundu kaydı alta KAYDIRMAZ; yeni mesaj kaydırır", async () => {
    vi.useFakeTimers();
    let latest: any[] = NEWEST_PAGE;
    const oldUnread = row(1, { senderType: "OFFICE", senderName: "Sentetik Büro", isRead: false });
    const fetchMock = pagedRouter({ latest: () => latest, older: () => ({ ok: true, status: 200, json: async () => [oldUnread] }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalMessagesPage />);
    const scroll = Element.prototype.scrollIntoView as any;
    const markReadCalls = () => fetchMock.mock.calls.filter(([u]: any) => String(u).includes("/mark-read"));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Daha eski mesajları göster" })).toBeTruthy());
    // İlk okuma en yeni mesaja iner.
    expect(scroll.mock.calls.length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Daha eski mesajları göster" }));
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 1")).toBeTruthy());
    // Yoklama aynı sayfayı getirir (yeni mesaj yok): kullanıcı okuduğu eski sayfadan en alta atılmaz.
    const listReadsBefore = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock.mock.calls.length).toBe(listReadsBefore + 2);
    expect(screen.getByText("Sentetik mesaj 1")).toBeTruthy();
    expect(scroll.mock.calls.length).toBe(1);
    // Eski sayfadaki okunmamış büro mesajı açılır: okundu kaydı başarıyla döner, görünüm yerinde kalır.
    const details = screen.getByText("Sentetik mesaj 1").closest("details")!;
    details.open = true; fireEvent(details, new Event("toggle"));
    await vi.waitFor(() => expect(markReadCalls()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(markReadCalls()[0][1]).toMatchObject({ body: JSON.stringify({ messageId: "m-001" }) });
    // Okundu durumu listeye işlendi: yeniden açmak ikinci kayıt göndermez.
    fireEvent(screen.getByText("Sentetik mesaj 1").closest("details")!, new Event("toggle"));
    await vi.advanceTimersByTimeAsync(0);
    expect(markReadCalls()).toHaveLength(1);
    expect(scroll.mock.calls.length).toBe(1);
    // Yeni mesaj gelince en yeni mesaja inilir.
    latest = [...NEWEST_PAGE.slice(1), row(52)];
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(() => expect(screen.getByText("Sentetik mesaj 52")).toBeTruthy());
    expect(scroll.mock.calls.length).toBe(2);
  });

  it("[P7-12] eski sayfa yanıtı ile yoklama yanıtı aynı anda çözülürse eklenen eski sayfa EZİLMEZ", async () => {
    vi.useFakeTimers();
    let releaseOlder!: (value: unknown) => void;
    let releasePoll!: (value: unknown) => void;
    let listReads = 0;
    const base = pagedRouter({ latest: () => NEWEST_PAGE, older: () => new Promise(resolve => { releaseOlder = resolve; }) });
    const fetchMock = vi.fn((url: string, init?: any) => {
      const u = new URL(url);
      const isLatestRead = u.pathname === "/api/portal/messages" && !u.searchParams.has("before") && (init?.method || "GET").toUpperCase() === "GET";
      if (isLatestRead && ++listReads === 2) return new Promise(resolve => { releasePoll = resolve; });
      return base(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<PortalMessagesPage />);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Daha eski mesajları göster" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Daha eski mesajları göster" }));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Yükleniyor..." })).toBeTruthy());
    await vi.advanceTimersByTimeAsync(10000);
    expect(listReads).toBe(2);
    // İki yanıt aynı render aralığında çözülür: önce eski sayfa, hemen ardından yoklama.
    await act(async () => {
      releaseOlder({ ok: true, status: 200, json: async () => OLDER_PAGE });
      releasePoll({ ok: true, status: 200, json: async () => NEWEST_PAGE });
    });
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Yükleniyor..." })).toBeNull());
    expect(shownContents(container)).toHaveLength(51);
    expect(shownContents(container)[0]).toBe("Sentetik mesaj 1");
    expect(shownContents(container).at(-1)).toBe("Sentetik mesaj 51");
  });
});
