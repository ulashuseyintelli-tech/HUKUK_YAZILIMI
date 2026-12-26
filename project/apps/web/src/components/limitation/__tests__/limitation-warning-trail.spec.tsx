/** R06 / S30 — zamanaşımı uyarısı: oluştu, gösterildi ve "gördüm" ayrı kaydedilir; "gördüm" yalnız açık tıklamadır. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), previewCekFormation: vi.fn(), getToken: vi.fn(() => "jeton") } }));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: vi.fn(), post: vi.fn().mockRejectedValue(new Error("kapalı")) } }));

import { api } from "@/lib/api";
import { CaseLimitationWarnings } from "@/components/case/CaseLimitationWarnings";
import { ProfessionalClaimItemForm } from "@/components/claim-item/ProfessionalClaimItemForm";
import { LimitationWarningTrail } from "../LimitationWarningTrail";
import { LIMITATION_LINK_FAILED, limitationWarningIdsOf, linkLimitationWarnings } from "../limitation-warnings";

const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const ID = "11111111-1111-4111-8111-111111111111";
const calls = () => post.mock.calls.map(([url, body]) => [url, (body as { event?: string })?.event]);

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe("yeni dosya formu", () => {
  const show = () => render(<LimitationWarningTrail warningId={ID} caseType="KAMBIYO" instrumentType="CEK" startDate="2010-01-15" />);

  it("gösterim kendiliğinden, 'gördüm' yalnız tıklamayla yazılır; kayıt risk kabulü taşımaz", async () => {
    post.mockResolvedValue({ data: { recorded: true, canMarkSeen: true, seen: false } });
    show();
    const button = await screen.findByRole("button", { name: "Gördüm" });
    expect(calls()).toEqual([["/limitation-engine/warnings", undefined], [`/limitation-engine/warnings/${ID}/events`, "SHOWN"]]);
    await act(async () => { fireEvent.click(button); });
    expect(calls().at(-1)).toEqual([`/limitation-engine/warnings/${ID}/events`, "SEEN"]);
    expect(screen.getByText(/riskin kabulü değildir/)).toBeTruthy();
    expect(JSON.stringify(post.mock.calls)).not.toMatch(/ackAction|PROCEED/);
  });

  it("avukat olmayana 'gördüm' düğmesi çıkmaz; ret nedeni yazılır ve kayıt yapılmış gibi görünmez", async () => {
    post.mockResolvedValue({ data: { recorded: true, canMarkSeen: false, seen: false } });
    show();
    expect(await screen.findByText(/yalnız avukat yapabilir/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();

    post.mockResolvedValueOnce({ data: { recorded: true, canMarkSeen: true, seen: false } }).mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce(buildApiHttpError({ message: "Sentetik ret nedeni" }, 409));
    show();
    const button = await screen.findByRole("button", { name: "Gördüm" });
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole("alert")).toHaveTextContent("Sentetik ret nedeni");
    expect(screen.getByRole("button", { name: "Gördüm" })).toBeEnabled();
  });

  it("gösterim kaydı yazılamazsa bu açıkça söylenir", async () => {
    post.mockRejectedValue(new Error("x"));
    show();
    expect(await screen.findByRole("alert")).toHaveTextContent("kaydedilemedi");
  });

  it("form: süresi dolmuş tarihte uyarı kaydı kalemle taşınır; tarih uygun hale gelince kalkar", async () => {
    let level = "RED";
    post.mockImplementation(async (url: string) => url === "/limitation-engine/check"
      ? { data: { status: { level, daysLeft: -1, message: "Sentetik uyarı", legalBasis: "" } } }
      : { data: { recorded: true, canMarkSeen: true, seen: false } });
    const onItemsChange = vi.fn();
    const item = { id: "k1", kalemTuru: "ASIL_ALACAK", toplamTutar: 100, bakiyeTutar: 100, currency: "TRY", vadeTarihi: "2010-01-15", takipOncesiFaiz: "YOK", takipSonrasiFaiz: "YOK", faizOrani: null, faizsizGerekce: "", hesaplanmisFaiz: false, aciklama: "" };
    const { container } = render(<ProfessionalClaimItemForm caseType="GENEL_ICRA" currency="TRY" takipTuruCode="ILAMSIZ_GENEL" takipTarihi="2026-10-01" hesapTarihi="2026-10-01" borcluSayisi={1} caseDebtors={[]} initialItems={[item]} onItemsChange={onItemsChange} />);
    await screen.findByRole("button", { name: "Gördüm" }, { timeout: 4000 });
    const created = post.mock.calls.find(([url]) => url === "/limitation-engine/warnings")![1] as { warningId: string };
    expect(created).toMatchObject({ caseType: "GENEL", startDate: "2010-01-15" });
    await waitFor(() => expect(onItemsChange.mock.calls.at(-1)?.[0][0].limitationWarning?.id).toBe(created.warningId), { timeout: 4000 });

    level = "GREEN";
    fireEvent.change(container.querySelector('input[type="date"][value="2010-01-15"]')!, { target: { value: "2026-09-01" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Gördüm" })).toBeNull(), { timeout: 4000 });
    await waitFor(() => expect(onItemsChange.mock.calls.at(-1)?.[0][0].limitationWarning).toBeUndefined(), { timeout: 4000 });
    expect(post.mock.calls.filter(([url]) => url === "/limitation-engine/warnings")).toHaveLength(1);
  }, 20_000);
});

describe("dosyaya bağlama", () => {
  it("yalnız kalemlerin taşıdığı uyarılar bir kez bağlanır; uyarı yoksa istek atılmaz", async () => {
    const items = [{ limitationWarning: { id: ID, key: "a" } }, { limitationWarning: { id: ID, key: "a" } }, {}, null];
    expect(limitationWarningIdsOf(items)).toEqual([ID]);
    post.mockResolvedValue({ data: {} });
    expect(await linkLimitationWarnings("d1", items)).toBeNull();
    expect(post.mock.calls).toEqual([["/limitation-engine/cases/d1/warnings", { warningIds: [ID] }]]);
    expect(await linkLimitationWarnings("d1", [{}])).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("bağlanamazsa kullanıcıya takip görevinin açılmadığı söylenir", async () => {
    post.mockRejectedValue(new Error("x"));
    expect(await linkLimitationWarnings("d1", [{ limitationWarning: { id: ID, key: "a" } }])).toBe(LIMITATION_LINK_FAILED);
  });
});

describe("dosya sayfası", () => {
  const row = { warningId: ID, message: "Sentetik uyarı", createdAt: "2026-05-05T09:00:00.000Z", firstShownAt: null, seenBy: [] as { name: string; at: string }[], seenByMe: false };
  const open = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: /Zamanaşımı uyarıları/ })); });

  it("kapalıyken yanıt bekleyen sayılır, gösterim yazılmaz; açılınca gösterimi kaydeder; 'gördüm' ayrı tıklamadır ve görevi kapatmadığı yazılır", async () => {
    get.mockResolvedValue({ data: { available: true, canMarkSeen: true, warnings: [row] } });
    post.mockResolvedValue({ data: {} });
    render(<CaseLimitationWarnings caseId="d1" />);
    // B5: kapalı bölüm yanıtsız uyarıyı saklamaz; okuma "gösterildi" kaydı değildir.
    expect(await screen.findByText("1 uyarı yanıt bekliyor")).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
    await open();
    expect(screen.getByText(/Gördüm: yanıt bekliyor/)).toBeTruthy();
    expect(screen.getByText(/takip görevini kapatmaz/)).toBeTruthy();
    expect(calls().map(([, event]) => event)).toEqual(["SHOWN"]);
    get.mockResolvedValue({ data: { available: true, canMarkSeen: true, warnings: [{ ...row, seenByMe: true, seenBy: [{ name: "Sentetik Avukat", at: row.createdAt }] }] } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Gördüm" })); });
    expect(post.mock.calls.at(-1)).toEqual([`/limitation-engine/warnings/${ID}/events`, { event: "SEEN", caseId: "d1" }]);
    expect(screen.getByText(/Sentetik Avukat/)).toBeTruthy();
    expect(screen.queryByText(/yanıt bekliyor/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Gördüm" })).toBeNull();
  });

  it("kapalıyken: yanıtsız uyarı yoksa sayı yazılmaz; okunamazsa sessiz kalınmaz", async () => {
    get.mockResolvedValueOnce({ data: { available: true, canMarkSeen: true, warnings: [{ ...row, seenBy: [{ name: "Sentetik Avukat", at: row.createdAt }] }] } });
    render(<CaseLimitationWarnings caseId="d1" />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/yanıt bekliyor/)).toBeNull();
    cleanup();
    get.mockRejectedValueOnce(new Error("x"));
    render(<CaseLimitationWarnings caseId="d1" />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Zamanaşımı uyarıları/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("başka dosyaya geçilince önceki dosyanın geç gelen yanıtı gösterilmez", async () => {
    let late!: (value: unknown) => void;
    get.mockImplementation((url: string) => url.includes("/d1/")
      ? new Promise((resolve) => { late = resolve; }) as never
      : Promise.resolve({ data: { available: true, canMarkSeen: true, warnings: [] } }) as never);
    const view = render(<CaseLimitationWarnings caseId="d1" />);
    view.rerender(<CaseLimitationWarnings caseId="d2" />);
    await act(async () => { late({ data: { available: true, canMarkSeen: true, warnings: [row] } }); });
    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/yanıt bekliyor/)).toBeNull();
  });

  it("kapalı kullanım, boş liste ve okuma hatası birbirinden ayrılır", async () => {
    for (const [response, text] of [
      [{ available: false, canMarkSeen: false, warnings: [] }, /uyarı olmadığı anlamına gelmez/],
      [{ available: true, canMarkSeen: true, warnings: [] }, /sürenin dolmadığını göstermez/],
      [null, /./],
    ] as const) {
      if (response) get.mockResolvedValue({ data: response }); else get.mockRejectedValue(new Error("x"));
      render(<CaseLimitationWarnings caseId="d1" />);
      await open();
      if (response) expect(screen.getByText(text)).toBeTruthy(); else expect(screen.getByRole("alert")).toBeTruthy();
      cleanup();
    }
  });
});
