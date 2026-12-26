import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import DashboardLayout from "@/app/(dashboard)/layout";

/**
 * Oturum denetimi (`/auth/me`) sonuç vermediğinde belirteç silinmez; yalnız sunucunun 401 yanıtı siler.
 * Gerçek `api` istemcisi kullanılır, yalnız `fetch` taklit edilir: durum kodunun istemciden geçişi de sınanır.
 */
const pushMock = vi.fn();
const routerMock = { push: pushMock };
let currentPathname = "/cases";

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
  usePathname: () => currentPathname,
}));
vi.mock("@/components/layout/sidebar", () => ({ Sidebar: () => null }));
vi.mock("@/components/layout/header", () => ({ Header: () => null }));
vi.mock("@/components/keyboard-shortcuts", () => ({ KeyboardShortcuts: () => null }));
vi.mock("@/components/quick-actions", () => ({ QuickActions: () => null }));
vi.mock("@/components/tasks/OverdueReviewAlerts", () => ({ OverdueReviewAlerts: () => null }));

const PROTECTED = "korumalı içerik";
const UNVERIFIED = "Oturumunuz doğrulanamadı";
const userOf = (id: string) => ({
  id, email: `${id}@example.test`, name: "Deneme", surname: "Kişi", role: "ADMIN", tenantId: "t1",
  tenant: { id: "t1", name: "Deneme Büro", slug: "deneme" },
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** `/auth/me` yanıtları sırayla verilir; öteki istekler (hata bildirimi) boş 200 alır. */
let meResponses: Array<() => Promise<Response>> = [];
let meTokens: Array<string | undefined> = [];
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  if (String(url).endsWith("/api/auth/login")) return json(200, { token: "yeni", user: userOf("yeni"), tenant: null });
  if (!String(url).endsWith("/api/auth/me")) return json(200, {});
  meTokens.push((init?.headers as Record<string, string>)?.Authorization);
  const next = meResponses.shift();
  if (!next) throw new Error("beklenmeyen /auth/me isteği");
  return next();
});

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

let auth: ReturnType<typeof useAuth>;
function Probe() {
  auth = useAuth();
  return null;
}
const renderApp = () =>
  render(
    <AuthProvider>
      <Probe />
      <DashboardLayout><p>{PROTECTED}</p></DashboardLayout>
    </AuthProvider>,
  );

beforeEach(() => {
  pushMock.mockClear();
  currentPathname = "/cases";
  meResponses = [];
  meTokens = [];
  vi.stubGlobal("fetch", fetchMock);
  api.clearToken();
  localStorage.setItem("token", "eski");
});
afterEach(() => {
  cleanup();
  api.clearToken();
  vi.unstubAllGlobals();
});

describe("AuthProvider — oturum denetimi başarısız", () => {
  it.each<[string, () => Promise<Response>]>([
    ["ağ hatası", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["iptal", () => Promise.reject(new DOMException("The operation was aborted.", "AbortError"))],
    ["500", async () => json(500, { message: "hata" })],
    ["502", async () => json(502, { message: "hata" })],
    ["503", async () => json(503, { message: "hata" })],
    ["429", async () => json(429, { message: "çok istek" })],
    ["403", async () => json(403, { message: "yasak" })],
    ["bozuk gövde", async () => new Response("<html>", { status: 200 })],
    ["kullanıcısız gövde", async () => new Response("", { status: 200 })],
  ])("%s: belirteç korunur, girişe yönlendirilmez, korumalı içerik açılmaz", async (_name, response) => {
    meResponses = [response];
    renderApp();
    expect(await screen.findByText(UNVERIFIED)).toBeTruthy();
    expect(localStorage.getItem("token")).toBe("eski");
    expect(pushMock).not.toHaveBeenCalled();
    expect(screen.queryByText(PROTECTED)).toBeNull();
  });

  it("401: belirteç silinir, girişe yönlendirilir, korumalı içerik açılmaz", async () => {
    meResponses = [async () => json(401, { message: "Unauthorized" })];
    renderApp();
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/auth/login"));
    expect(localStorage.getItem("token")).toBeNull();
    expect(screen.queryByText(PROTECTED)).toBeNull();
    expect(screen.queryByText(UNVERIFIED)).toBeNull();
  });

  it("'Yeniden dene' başarılı olunca içerik açılır", async () => {
    meResponses = [async () => json(503, {}), async () => json(200, { user: userOf("u1") })];
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Yeniden dene" }));
    expect(await screen.findByText(PROTECTED)).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    expect(meTokens).toEqual(["Bearer eski", "Bearer eski"]);
  });

  it("'Yeniden dene' 401 alırsa oturum kapanır", async () => {
    meResponses = [async () => json(503, {}), async () => json(401, {})];
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Yeniden dene" }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/auth/login"));
    expect(localStorage.getItem("token")).toBeNull();
    expect(screen.queryByText(PROTECTED)).toBeNull();
  });

  it("'Çıkış yap' belirteci siler ve girişe götürür", async () => {
    meResponses = [async () => json(503, {})];
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Çıkış yap" }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/auth/login"));
    expect(localStorage.getItem("token")).toBeNull();
    expect(screen.queryByText(PROTECTED)).toBeNull();
  });
});

describe("AuthProvider — geciken oturum denetimi", () => {
  it("bu arada giriş yapıldıysa eski isteğin 401'i yeni belirteci silmez", async () => {
    currentPathname = "/auth/login";
    const late = deferred();
    meResponses = [() => late.promise];
    renderApp();
    await act(() => auth.login("a@example.test", "x", "deneme", true));
    await act(async () => late.resolve(json(401, {})));
    expect(localStorage.getItem("token")).toBe("yeni");
    expect(auth.user?.id).toBe("yeni");
  });

  it("bu arada çıkış yapıldıysa geç gelen başarı oturumu geri açmaz", async () => {
    const late = deferred();
    meResponses = [() => late.promise];
    renderApp();
    act(() => auth.logout());
    await act(async () => late.resolve(json(200, { user: userOf("u1") })));
    expect(auth.user).toBeNull();
    expect(screen.queryByText(PROTECTED)).toBeNull();
  });

  it("başka sekme belirteci değiştirdiyse denetim yeni belirteçle yinelenir", async () => {
    const late = deferred();
    meResponses = [() => late.promise, async () => json(200, { user: userOf("yeni") })];
    renderApp();
    localStorage.setItem("token", "yeni");
    await act(async () => late.resolve(json(401, {})));
    expect(await screen.findByText(PROTECTED)).toBeTruthy();
    expect(localStorage.getItem("token")).toBe("yeni");
    expect(meTokens).toEqual(["Bearer eski", "Bearer yeni"]);
  });
});
