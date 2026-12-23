import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import PortalLayout from "@/app/portal/layout";

/**
 * F09 K19 — portal çıkışı oturumu sunucuda da kapatır.
 *
 * Önceden "Çıkış" yalnız tarayıcıdaki belirteci siliyordu; belirteç sunucuda yedi güne kadar geçerli kalıyordu.
 * Belirtecin sunucuda gerçekten geçersizleştiği API testindedir (`portal-session-security-k19.http.db-gated…`);
 * burada çerçevenin isteği göndermesi ve başarısızlığı gizlememesi ölçülür.
 */
const pushMock = vi.fn();
const routerMock = { push: pushMock };
let currentPathname = "/portal/messages";

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
  usePathname: () => currentPathname,
}));

type Reply = { status: number };
const fetchMock = vi.fn();
const LOGOUT = "/api/portal/logout";
const logoutCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(LOGOUT));

/** Çıkış ucunun yanıtı verilir; bildirim sayacı her zaman başarılıdır. */
function primeLogout(reply: () => Promise<Reply>) {
  fetchMock.mockImplementation(async (url: string) => {
    const { status } = String(url).endsWith(LOGOUT) ? await reply() : { status: 200 };
    return { ok: status >= 200 && status < 300, status, json: async () => ({ count: 0 }) };
  });
}

const openSession = (token: string) => {
  localStorage.setItem("portal_token", token);
  localStorage.setItem("portal_user", JSON.stringify({ clientName: "Sentetik Müvekkil" }));
};
const frame = (content: string) => <PortalLayout><div>{content}</div></PortalLayout>;

/** Çerçeveyi açar, "Çıkış"a basar ve yönlendirme gerçekleşmiş gibi giriş yoluna geçer. */
async function openAndLogout() {
  const view = render(frame("SAYFA"));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1)); // bildirim sayacı
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Çıkış" })); });
  await go(view, "/portal/login", "GİRİŞ FORMU");
  return view;
}
async function go(view: ReturnType<typeof render>, pathname: string, content: string) {
  currentPathname = pathname;
  await act(async () => { view.rerender(frame(content)); });
}

beforeEach(() => {
  pushMock.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
  openSession("T1");
  currentPathname = "/portal/messages";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("F09 K19 — portal çıkışı", () => {
  it("çıkış, kapatılan oturumun belirteciyle sunucuya tek istek gönderir; giriş sayfasında uyarı yoktur", async () => {
    primeLogout(async () => ({ status: 201 }));
    await openAndLogout();
    expect(logoutCalls()).toHaveLength(1);
    const init = logoutCalls()[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: "Bearer T1" });
    expect(init.body).toBeUndefined();
    expect(init.keepalive).toBe(true); // sekme hemen kapatılsa da istek tamamlanır
    expect(pushMock).toHaveBeenCalledWith("/portal/login");
    expect(screen.getByText("GİRİŞ FORMU")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("yerel oturum sunucunun yanıtını beklemeden kapanır", async () => {
    primeLogout(() => new Promise<Reply>(() => {})); // sunucu hiç yanıtlamıyor
    await openAndLogout();
    expect(logoutCalls()).toHaveLength(1);
    expect(localStorage.getItem("portal_token")).toBeNull();
    expect(localStorage.getItem("portal_user")).toBeNull();
    expect(pushMock).toHaveBeenCalledWith("/portal/login");
  });

  it("oturum sunucuda zaten kapalıysa (401) çıkış tamamdır: uyarı yok", async () => {
    primeLogout(async () => ({ status: 401 }));
    await openAndLogout();
    expect(logoutCalls()).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["ağ hatası", async (): Promise<Reply> => { throw new TypeError("Failed to fetch"); }],
    ["500", async (): Promise<Reply> => ({ status: 500 })],
    ["503 (oturum doğrulanamadı)", async (): Promise<Reply> => ({ status: 503 })],
    ["403 (dış erişim kuralı ya da salt okunur profil)", async (): Promise<Reply> => ({ status: 403 })],
    ["404 (eski sunucu)", async (): Promise<Reply> => ({ status: 404 })],
  ])("sunucudaki oturum kapatılamazsa başarı gibi gösterilmez — %s: neden ve ne yapılacağı yazılır, yerel oturum yine kapalıdır", async (_name, reply) => {
    primeLogout(reply);
    await openAndLogout();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Bu cihazdaki oturumunuz kapandı, ancak sunucudaki oturum kapatılamadı. Bağlantınızı denetleyin, yeniden giriş yapıp tekrar çıkın.",
    );
    expect(screen.getByText("GİRİŞ FORMU")).toBeTruthy();
    expect(localStorage.getItem("portal_token")).toBeNull();
    expect(localStorage.getItem("portal_user")).toBeNull();
  });

  it("uyarı yeni oturum açılınca kalkar ve başarılı ikinci çıkıştan sonra geri gelmez", async () => {
    primeLogout(async () => ({ status: 500 }));
    const view = await openAndLogout();
    await screen.findByRole("alert");

    openSession("T2");
    primeLogout(async () => ({ status: 201 }));
    await go(view, "/portal", "ANA SAYFA");
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Çıkış" })); });
    await go(view, "/portal/login", "GİRİŞ FORMU");
    expect((logoutCalls().at(-1)![1] as RequestInit).headers).toEqual({ Authorization: "Bearer T2" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("geciken çıkış yanıtı, bu arada açılmış yeni oturuma dokunmaz; sonraki başarılı çıkışta eski uyarı görünmez", async () => {
    let settle!: (reply: Reply) => void;
    primeLogout(() => new Promise<Reply>((resolve) => { settle = resolve; }));
    const view = await openAndLogout();
    openSession("T2");
    await go(view, "/portal", "ANA SAYFA");
    await act(async () => { settle({ status: 500 }); });
    expect(localStorage.getItem("portal_token")).toBe("T2");
    expect(screen.getByText("ANA SAYFA")).toBeTruthy();

    primeLogout(async () => ({ status: 201 }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Çıkış" })); });
    await go(view, "/portal/login", "GİRİŞ FORMU");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("çift tıklama tek istek üretir", async () => {
    primeLogout(async () => ({ status: 201 }));
    render(frame("SAYFA"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
      fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    });
    expect(logoutCalls()).toHaveLength(1);
  });

  it("belirteç tarayıcıdan zaten silinmişse istek gönderilmez, girişe gidilir", async () => {
    primeLogout(async () => ({ status: 201 }));
    render(frame("SAYFA"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    localStorage.clear();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Çıkış" })); });
    expect(logoutCalls()).toHaveLength(0);
    expect(pushMock).toHaveBeenCalledWith("/portal/login");
  });
});
