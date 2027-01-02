import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ apiClient: { get, post } }));
import DocumentTextsPage from "@/app/(dashboard)/settings/document-texts/page";

const row = (extra: object = {}) => ({
  anahtar: "FAIZ_KARMA", baslik: "Faizli ve faizsiz kalem birlikte", neZaman: "Karma dosyada", dayanak: "Soru 11", surum: "2026-12-31.1", ozet: "ozet-1",
  ornek: "yalnız 777,43 TL tutarındaki kısmına", durum: "ONAY_BEKLIYOR", onaysizkenBelgeDurur: true, gecmis: [], ...extra,
});
const list = (kararVerebilir: boolean, ...metinler: object[]) => ({ data: { kararVerebilir, metinler } });

/** Owner kararları 31.12.2026, sorular 11, 12-A, 43 — belge metninin tek tek onayı. */
describe("Belge Metinleri ekranı", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("metin tam gösterilir; karar ekranda görülen sürüm ve özetle gönderilir", async () => {
    get.mockResolvedValue(list(true, row()));
    post.mockResolvedValue(list(true, row({ durum: "ONAYLI", gecmis: [{ karar: "ONAY", surum: "2026-12-31.1", kim: "Sentetik Sahip", ne_zaman: "2026-12-31T09:00:00.000Z", not: "uygundur", metin: "m" }] })));
    render(<DocumentTextsPage />);
    const card = await screen.findByRole("region", { name: "Faizli ve faizsiz kalem birlikte" });
    expect(within(card).getByText("yalnız 777,43 TL tutarındaki kısmına")).toBeInTheDocument();
    expect(within(card).getByText(/Onaylanana kadar bu durumdaki belge çıkmaz/)).toBeInTheDocument();
    fireEvent.change(within(card).getByLabelText(/için not/), { target: { value: " uygundur " } });
    fireEvent.click(within(card).getByRole("button", { name: "Bu metni onayla" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/document-texts/FAIZ_KARMA/karar", { surum: "2026-12-31.1", ozet: "ozet-1", karar: "ONAY", not: "uygundur" }));
    expect(await screen.findByText("Onaylı")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Onayı geri al" })).toBeInTheDocument();
    expect(screen.getByText(/Sentetik Sahip · onayladı/)).toBeInTheDocument();
  });

  it("mali yetki sahibi olmayan metni okur ama düğme görmez; değişen metin yeniden onay ister", async () => {
    get.mockResolvedValue(list(false, row({ durum: "METIN_DEGISTI", onaysizkenBelgeDurur: false })));
    render(<DocumentTextsPage />);
    expect(await screen.findByText("Metin değişti, yeniden onay bekliyor")).toBeInTheDocument();
    expect(screen.getByText(/bu açıklama olmadan çıkar/)).toBeInTheDocument();
    expect(screen.getByText(/yalnız büronun mali yetki sahibi/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /onayla/ })).toBeNull();
  });

  it("sunucu kararı yazmazsa neden görünür, durum değişmez", async () => {
    get.mockResolvedValue(list(true, row()));
    post.mockRejectedValue(buildApiHttpError({ code: "BELGE_METNI_DEGISTI", message: "Metin siz ekranı açtıktan sonra değişti; karar yazılmadı." }, 409));
    render(<DocumentTextsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Bu metni onayla" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("karar yazılmadı");
    expect(screen.getByText("Onay bekliyor")).toBeInTheDocument();
  });
});
