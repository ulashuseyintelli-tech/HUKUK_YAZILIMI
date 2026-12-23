import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { AbsenceDialog } from "../absence-dialog";
import { DepartureDialog } from "../departure-dialog";
import OfficeSettingsPage from "../page";

/**
 * FINAL-R01 D03-e — ayrılmış (pasif) personelin / avukatın izin ve devir geçmişi pasif listeden salt okunur açılır.
 *  - Yetkisiz kullanıcıda giriş hiç görünmez ve pasif liste istenmez. Yetki sonradan düşerse pencere ve liste kapanır.
 *  - Okuma hatası "kayıt yok" gibi gösterilmez. Pencereler hiçbir yazma düğmesi sunmaz.
 * Kanıt sınıfı: jsdom + sahte api. Sunucu kapısı: passive-card-history-d03e.http.db-gated.integration.spec.ts (API).
 */
let search = "section=staff";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/settings/office",
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const get = vi.mocked(api.get);
const people = "/office-lifecycle/people/";
const passiveStaff = "/staff?includeInactive=true";
const passiveLawyers = "/lawyers?includeInactive=true";
const today = "2026-12-23";
const staffRow = (id: string, firstName: string, isActive: boolean) =>
  ({ id, firstName, lastName: "Test", staffType: "SEKRETER", isActive, tckn: "100****46", phone: "PRIVATE" });
const activeStaff = staffRow("s1", "Aktif", true), oldStaff = staffRow("s2", "Pasif", false);
const oldLawyer = { id: "l2", name: "Eski", surname: "Avukat", barCity: "Ankara", barNumber: "S-1", isActive: false };
const receipt = { at: "2026-12-20T09:30:00.000Z", transferred: 3, unassigned: 1, addedToCase: 0 };
const absences = {
  asOf: today, canManage: false, canReadHistory: true, candidates: [],
  periods: [{
    id: "p1", startsAt: "2026-12-01", endsAt: "2026-12-05", version: "2026-12-01T08:00:00.000Z", historyRestricted: false,
    cancelled: false, active: false, substituteUserId: null, substituteLabel: null, transfers: [{ ...receipt, transferred: 2, unassigned: 0 }],
  }],
};
const departure = {
  state: "COMPLETED", frozen: false, receiptId: "r1", accountActive: false, canAddToCase: true, fingerprint: "a".repeat(64),
  items: [], restricted: [], counts: { total: 0, transfer: 0, separate: 0, info: 0, noEligibleReviewer: 0 },
};
let replies: Record<string, unknown>;
const fail = (status: number) => Object.assign(new Error("PRIVATE"), { status });

beforeEach(() => {
  vi.resetAllMocks();
  search = "section=staff";
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  replies = {
    "/office": { name: "Test", lawyers: [{ id: "l1", name: "Aktif", surname: "Avukat", isActive: true }], bankAccounts: [] },
    "/staff": { data: [activeStaff] },
    [passiveStaff]: { data: [activeStaff, oldStaff] },
    [passiveLawyers]: [oldLawyer],
    [people + "on-leave"]: { asOf: today, people: [], departureHistory: ["LAWYER", "STAFF"] },
    [people + "STAFF/s2/absences"]: absences,
    [people + "STAFF/s2/open-work"]: departure,
    [people + "STAFF/s2/transfer-history"]: { restricted: false, transfers: [receipt] },
    [people + "LAWYER/l2/absences"]: { ...absences, periods: [] },
    [people + "LAWYER/l2/open-work"]: { ...departure, state: "INACTIVE", receiptId: null },
    [people + "LAWYER/l2/transfer-history"]: { restricted: false, transfers: [] },
  };
  get.mockImplementation(async (url: string) => {
    const reply = url in replies ? replies[url] : {};
    if (reply instanceof Error) throw reply;
    return { data: reply };
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const writes = () => [api.post, api.put, api.delete].flatMap(fn => vi.mocked(fn).mock.calls);
const asked = (url: string) => get.mock.calls.filter(([path]) => path === url).length;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const click = async (scope: Pick<typeof screen, "findByRole">, name: string) => {
  const control = await scope.findByRole("button", { name });
  await act(async () => { fireEvent.click(control); });
};
async function open(section: "staff" | "lawyers") {
  search = "section=" + section;
  render(<OfficeSettingsPage />);
  await screen.findByRole("heading", { name: "Büro Ayarları" });
  await settle();
  return within(screen.getAllByRole("dialog")[0]);
}
const historyWindow = async (name: string) => within(await screen.findByRole("dialog", { name }));
/** Salt okunur pencerede yalnız yenileme ve kapatma düğmeleri bulunur. */
const onlyReading = (panel: Pick<typeof screen, "getAllByRole">, names: string[]) =>
  expect(panel.getAllByRole("button").map(el => el.getAttribute("aria-label") ?? el.textContent?.trim()).sort()).toEqual([...names].sort());

describe("D03-e — pasif listeden geçmiş", () => {
  it("yetkili kullanıcı pasif personelin izin geçmişini ve devir kaydını salt okunur açar", async () => {
    const drawer = await open("staff");
    expect(asked(passiveStaff)).toBe(0);
    await click(drawer, "Pasif personeli göster");
    const list = within(await drawer.findByRole("region", { name: "Pasif personel" }));
    expect(list.getByText("Pasif Test")).toBeTruthy();
    expect(list.queryByText("Aktif Test")).toBeNull();
    expect(document.body.textContent).not.toMatch(/100\*\*\*\*46|PRIVATE/);

    await click(list, "Pasif Test izin geçmişi");
    const leave = await historyWindow("İzin geçmişi");
    expect(await leave.findByText(/01\.12\.2026 → İşe dönüş 05\.12\.2026/)).toBeTruthy();
    expect(leave.getByText(/2 iş devredildi, 0 görev atamasız bırakıldı/)).toBeTruthy();
    expect(leave.getByText(/yalnız görüntülenir/)).toBeTruthy();
    expect(leave.queryByRole("button", { name: /İzin ekle|Düzenle|İzni iptal et|İşleri devret/ })).toBeNull();
    onlyReading(leave, ["Kapat", "Yenile"]);
    await click(leave, "Kapat");
    expect(screen.queryByRole("dialog", { name: "İzin geçmişi" })).toBeNull();

    await click(list, "Pasif Test ayrılış ve devir kaydı");
    const record = await historyWindow("Ayrılış ve devir kaydı");
    expect(await record.findByText(/Ayrılış tamamlandı/)).toBeTruthy();
    expect(await record.findByText(/20\.12\.2026.*2 iş devredildi, 1 görev atamasız bırakıldı/)).toBeTruthy();
    expect(record.queryByRole("button", { name: /Erişimi kapat|Ayrılışı|Devri|Seçimi/ })).toBeNull();
    onlyReading(record, ["Kapat", "Yenile", "Pencereyi kapat"]);
    expect(writes()).toEqual([]);
  });

  it("pasif avukatta aynı pencereler açılır; devir kaydı yoksa açıkça söylenir", async () => {
    const drawer = await open("lawyers");
    await click(drawer, "Pasif avukatları göster");
    await click(drawer, "Eski Avukat izin geçmişi");
    expect(await (await historyWindow("İzin geçmişi")).findByText("İzin kaydı yok.")).toBeTruthy();
    await click(await historyWindow("İzin geçmişi"), "Kapat");
    await click(drawer, "Eski Avukat ayrılış ve devir kaydı");
    const record = await historyWindow("Ayrılış ve devir kaydı");
    expect(await record.findByText(/doğrulanmış bir ayrılış kaydı yok/)).toBeTruthy();
    expect(await record.findByText("Bu kart için ayrılış devri kaydı yok.")).toBeTruthy();
    // Kartı etkinleştirme ayrı bir işlemdir ve yerinde kalır.
    expect(drawer.getByRole("button", { name: "Eski Avukat kartını incele" })).toBeTruthy();
    expect(writes()).toEqual([]);
  });
});

describe("D03-e — yetkisiz kullanıcı", () => {
  it.each([403, 401])("büro yetkisi reddedilince (%s) hiçbir pasif giriş görünmez, pasif liste ve geçmiş istenmez", async status => {
    replies["/office"] = fail(status);
    replies[people + "on-leave"] = fail(status);
    replies[passiveStaff] = fail(status);
    await open("staff");
    // Aktif personel listesi büro yetkisi istemez ve çalışmaya devam eder.
    expect(screen.getAllByText(/Aktif Test/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Pasif personel/ })).toBeNull();
    cleanup();
    await open("lawyers");
    expect(screen.queryByRole("button", { name: /Pasif avukat/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /izin geçmişi|devir kaydı/ })).toBeNull();
    expect(get.mock.calls.map(([url]) => String(url)).filter(url => /includeInactive|STAFF|LAWYER/.test(url))).toEqual([]);
  });

  it.each([403, 401])("yetki sonradan düşünce (%s) açık pencere ve pasif kişi adları kaldırılır; yeniden okuma sürerken de dönmez", async status => {
    const drawer = await open("staff");
    await click(drawer, "Pasif personeli göster");
    await click(drawer, "Pasif Test izin geçmişi");
    await (await historyWindow("İzin geçmişi")).findByText(/01\.12\.2026/);
    replies[people + "on-leave"] = fail(status);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(screen.queryByRole("dialog", { name: "İzin geçmişi" })).toBeNull();
    expect(document.body.textContent).not.toContain("Pasif Test");
    expect(screen.queryByRole("button", { name: /Pasif personel/ })).toBeNull();
    // Yeni yetki okuması bitmeden giriş geri gelmez.
    let finish = (_: { data: unknown }) => undefined as void;
    get.mockImplementation((url: string) => url === people + "on-leave"
      ? new Promise(resolve => { finish = resolve as typeof finish; }) as never : Promise.resolve({ data: {} }) as never);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(screen.queryByRole("button", { name: /Pasif personel/ })).toBeNull();
    await act(async () => { finish({ data: { asOf: today, people: [] } }); });
    expect(await screen.findByRole("button", { name: "Pasif personeli göster" })).toBeTruthy();
  });

  it("geçici hata yetki reddi sayılmaz: izin durumları okunamasa da açık geçmiş kapanmaz", async () => {
    const drawer = await open("staff");
    await click(drawer, "Pasif personeli göster");
    await click(drawer, "Pasif Test izin geçmişi");
    replies[people + "on-leave"] = fail(503);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(screen.getByRole("dialog", { name: "İzin geçmişi" })).toBeTruthy();
  });
});

describe("D03-e — ayrılış ve devir kaydı girişi sunucunun kart türüne verdiği yetkiye bağlıdır", () => {
  const buttons = (drawer: Pick<typeof screen, "queryAllByRole">) =>
    drawer.queryAllByRole("button", { name: /izin geçmişi|devir kaydı/ }).map(el => el.getAttribute("aria-label"));

  it.each([
    ["avukat kartı olmayan yönetici", ["STAFF"], true], ["onay bayrağı olmayan MANAGER", ["STAFF"], true],
    ["büro okuması açık VIEWER", [], false], ["yetkiyi bildirmeyen eski sunucu", undefined, false],
  ])("%s", async (_who, departureHistory, staffRecord) => {
    replies[people + "on-leave"] = { asOf: today, people: [], departureHistory };
    const lawyers = await open("lawyers");
    await click(lawyers, "Pasif avukatları göster");
    expect(buttons(lawyers)).toEqual(["Eski Avukat izin geçmişi"]);
    cleanup();
    const staff = await open("staff");
    await click(staff, "Pasif personeli göster");
    expect(buttons(staff)).toEqual(["Pasif Test izin geçmişi", ...(staffRecord ? ["Pasif Test ayrılış ve devir kaydı"] : [])]);
    expect(get.mock.calls.map(([url]) => String(url)).filter(url => /open-work|transfer-history/.test(url))).toEqual([]);
  });

  it("yetki sonradan daralınca açık ayrılış penceresi ve girişi kapanır, izin geçmişi kalır", async () => {
    const drawer = await open("lawyers");
    await click(drawer, "Pasif avukatları göster");
    await click(drawer, "Eski Avukat ayrılış ve devir kaydı");
    await historyWindow("Ayrılış ve devir kaydı");
    replies[people + "on-leave"] = { asOf: today, people: [], departureHistory: ["STAFF"] };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(screen.queryByRole("dialog", { name: "Ayrılış ve devir kaydı" })).toBeNull();
    expect(buttons(drawer)).toEqual(["Eski Avukat izin geçmişi"]);
  });
});

describe("D03-e — okuma hatası boş kayıt değildir", () => {
  it.each([
    [fail(403), "Pasif personeli görme yetkiniz yok."], [fail(500), "Pasif personel yüklenemedi. Yeniden deneyin."],
    [{ data: [{ id: "s2" }] }, "Pasif personel yüklenemedi. Yeniden deneyin."], [{}, "Pasif personel yüklenemedi. Yeniden deneyin."],
  ])("pasif personel listesi %#", async (reply, message) => {
    replies[passiveStaff] = reply;
    const drawer = await open("staff");
    await click(drawer, "Pasif personeli göster");
    expect((await drawer.findByRole("alert")).textContent).toBe(message);
    expect(document.body.textContent).not.toMatch(/Pasif personel yok|PRIVATE/);
  });

  it("gerçek boş liste ayrı bir durumdur; aynı adlı kartlar kart numarasıyla ayrılır", async () => {
    replies[passiveStaff] = { data: [activeStaff] };
    const drawer = await open("staff");
    await click(drawer, "Pasif personeli göster");
    expect(await drawer.findByText("Pasif personel yok.")).toBeTruthy();
    await click(drawer, "Pasif personeli gizle");
    replies[passiveStaff] = { data: [oldStaff, { ...oldStaff, id: "s3" }] };
    await click(drawer, "Pasif personeli göster");
    expect(await drawer.findByRole("button", { name: "Pasif Test · Kart s2 izin geçmişi" })).toBeTruthy();
    expect(drawer.getByRole("button", { name: "Pasif Test · Kart s3 izin geçmişi" })).toBeTruthy();
  });

  const card = { cardType: "STAFF", cardId: "s2", label: "Pasif Test" } as const;
  const showDeparture = () => render(<DepartureDialog readOnly person={card} candidates={[]} onClose={vi.fn()} onCompleted={vi.fn()} />);

  it.each([[403, "Ayrılış kaydını görüntüleme yetkiniz yok."], [500, "Ayrılış kaydı yüklenemedi. Yeniden deneyin."]])(
    "ayrılış kaydı okunamazsa (%s) neden yazılır ve erişim kapatma sunulmaz", async (status, message) => {
      replies[people + "STAFF/s2/open-work"] = fail(status as number);
      showDeparture();
      expect((await screen.findByRole("alert")).textContent).toBe(message);
      expect(screen.queryByRole("button", { name: /Erişimi kapat|Ayrılışı/ })).toBeNull();
      expect(document.body.textContent).not.toMatch(/kaydı yok|PRIVATE/);
      replies[people + "STAFF/s2/open-work"] = departure;
      await click(screen, "Yenile");
      expect(await screen.findByText(/Ayrılış tamamlandı/)).toBeTruthy();
      expect(writes()).toEqual([]);
    });

  it.each([[fail(403), "Devir geçmişini görüntüleme yetkiniz yok."], [fail(500), "Devir geçmişi yüklenemedi. Yeniden deneyin."],
    [{ transfers: [] }, "Devir geçmişi yüklenemedi. Yeniden deneyin."]])("devir geçmişi okunamazsa ayrılış durumu kalır, geçmiş boş gösterilmez %#", async (reply, message) => {
    replies[people + "STAFF/s2/transfer-history"] = reply;
    showDeparture();
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(screen.getByText(/Ayrılış tamamlandı/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/devri kaydı yok|PRIVATE/);
  });

  it("görünüm dışındaki devir kaydı gizlendiğini söyler, kayıt yok demez", async () => {
    replies[people + "STAFF/s2/transfer-history"] = { restricted: true, transfers: [] };
    showDeparture();
    expect(await screen.findByText("Devir geçmişi kısıtlı. Yalnızca erişebildiğiniz kayıtlar gösterilir.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/devri kaydı yok/);
  });
});

describe("D03-e — salt okunur pencere yazma sunmaz", () => {
  const card = { cardType: "STAFF", cardId: "s2", label: "Pasif Test" } as const;
  const back = "Bu kart artık pasif değil. Pasif listeyi kapatıp yeniden açın.";

  it("kart bu arada etkinleşmişse izin penceresi yazma açmaz", async () => {
    replies[people + "STAFF/s2/absences"] = { ...absences, canManage: true, candidates: [{ cardType: "STAFF", cardId: "s1", userId: "u1", label: "Aktif Test" }],
      periods: [{ ...absences.periods[0], endsAt: null, active: true }] };
    render(<AbsenceDialog readOnly person={card} onClose={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(back)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /İzin ekle|Düzenle|İzni iptal et|İşleri devret/ })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it.each([
    { state: "ACTIVE", frozen: false, receiptId: null, accountActive: true }, { state: "FROZEN", frozen: true, receiptId: "r1", accountActive: false },
    { state: "NO_ACCOUNT", frozen: false, receiptId: null, accountActive: null },
  ])("kart bu arada etkinleşmişse ayrılış penceresi yazma açmaz ($state)", async state => {
    replies[people + "STAFF/s2/open-work"] = { ...departure, ...state };
    render(<DepartureDialog readOnly person={card} candidates={[]} onClose={vi.fn()} onCompleted={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toBe(back);
    expect(screen.queryByRole("button", { name: /Erişimi kapat|Ayrılışı|Devri/ })).toBeNull();
    await waitFor(() => expect(writes()).toEqual([]));
  });
});
