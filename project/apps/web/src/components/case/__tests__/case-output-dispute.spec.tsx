import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { CaseOutputDisputeCard } from "../CaseOutputDisputeCard";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const mocked = api as unknown as Record<"get" | "post", ReturnType<typeof vi.fn>>;

const FARK = { alan: "yan kalem faizi", takipTalebi: "yalnız asıl alacağa istenir", uyap: "61,17 TRY yan kaleme de yazılıyor" };
const view = (extra: object = {}) => ({ durum: "FARK_VAR", farklar: [FARK], imza: "imza-1", karar: null, kararVerebilir: true, engeller: [], ...extra });
const ac = async () => fireEvent.click(await screen.findByRole("button", { name: /Takip talebi ve UYAP farkı/ }));

/** Owner kararı 27.12.2026, soru 22 ve 23 — iki belgenin farkı, engeller ve avukat kararı. */
describe("Takip talebi / UYAP farkı kartı", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("dosya sayfasına bağlıdır", () => {
    expect(readFileSync(resolve(process.cwd(), "src/app/(dashboard)/cases/[id]/page.tsx"), "utf8")).toContain("<CaseOutputDisputeCard caseId={caseData.id} />");
  });

  it("fark varken kapalı başlıkta da uyarır, iki değeri yan yana gösterir", async () => {
    mocked.get.mockResolvedValue({ data: view() });
    render(<CaseOutputDisputeCard caseId="c1" />);
    expect(await screen.findByText("Takip belgeleri duruyor")).toBeInTheDocument();
    await ac();
    for (const text of [FARK.alan, FARK.takipTalebi, FARK.uyap]) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByText(/aynı alacağı yazan ödeme ve icra emri de oluşturulmaz/)).toBeInTheDocument();
    expect(mocked.get).toHaveBeenCalledWith("/template-engine/cases/c1/uyap-farki");
  });

  it("avukat, seçim ve gerekçe olmadan karar yazamaz; karar görülen farkla gönderilir ve belgenin açılmadığı söylenir", async () => {
    mocked.get.mockResolvedValue({ data: view() });
    mocked.post.mockResolvedValue({ data: view({ karar: { karar: "TAKIP_TALEBI_DOGRU", gerekce: "Masraf faizsiz istenecek.", kararVeren: "Sentetik Avukat", tarih: "2026-12-27T09:00:00.000Z" } }) });
    render(<CaseOutputDisputeCard caseId="c1" />);
    await ac();
    const kaydet = await screen.findByRole("button", { name: "Kararı yaz" });
    fireEvent.change(screen.getByLabelText("Hangisi doğru?"), { target: { value: "TAKIP_TALEBI_DOGRU" } });
    fireEvent.change(screen.getByLabelText("Gerekçe"), { target: { value: "kısa" } });
    expect(kaydet).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Gerekçe"), { target: { value: " Masraf faizsiz istenecek. " } });
    fireEvent.click(kaydet);
    await waitFor(() => expect(mocked.post).toHaveBeenCalledWith("/template-engine/cases/c1/uyap-farki/karar", { karar: "TAKIP_TALEBI_DOGRU", gerekce: "Masraf faizsiz istenecek.", imza: "imza-1" }));
    expect(await screen.findByText(/Belgeler fark giderilince açılır/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Kararı yaz" })).toBeNull();
    expect(screen.getByText("Takip belgeleri duruyor")).toBeInTheDocument();
  });

  it("fark yokken belge engeli varsa kapalı başlıkta uyarır, açılınca nedeni yazar (soru 28)", async () => {
    const engel = "Dosya kartında asıl alacak 900,00 TL, alacak kayıtlarında 777,43 TL yazılı.";
    mocked.get.mockResolvedValue({ data: view({ durum: "FARK_YOK", farklar: [], engeller: [engel] }) });
    render(<CaseOutputDisputeCard caseId="c1" />);
    expect(await screen.findByText("Belge engeli var")).toBeInTheDocument();
    await ac();
    expect(screen.getByText(engel)).toBeInTheDocument();
  });

  it("avukat olmayan kullanıcıya form değil neden gösterilir", async () => {
    mocked.get.mockResolvedValue({ data: view({ durum: "KARAR_BEKLIYOR", kararVerebilir: false }) });
    render(<CaseOutputDisputeCard caseId="c1" />);
    expect(await screen.findByText("Avukat kararı bekleniyor")).toBeInTheDocument();
    await ac();
    expect(screen.getByText(/yalnız büroda avukat olarak kayıtlı kullanıcı karar verebilir/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Gerekçe")).toBeNull();
  });

  it("kararla giderilemeyen farkta karar formu göstermez, yalnız nedeni yazar", async () => {
    const neden = "Bu fark alacak kaydı düzeltilerek ya da avukat kararı yazılarak giderilemez.";
    // Eski sunucu yanıtında kararVerebilir açık gelse de form çizilmez
    mocked.get.mockResolvedValue({ data: view({ cozulemezNeden: neden }) });
    render(<CaseOutputDisputeCard caseId="c1" />);
    await ac();
    expect(await screen.findByText(new RegExp(neden))).toBeInTheDocument();
    for (const label of ["Hangisi doğru?", "Gerekçe"]) expect(screen.queryByLabelText(label)).toBeNull();
    expect(screen.queryByRole("button", { name: "Kararı yaz" })).toBeNull();
    expect(screen.queryByText(/avukat gerekçesini yazana kadar|yalnız büroda avukat/)).toBeNull();
    expect(screen.getByText(FARK.uyap)).toBeInTheDocument();
  });

  it("fark yokken doğrulanmamış faiz kodu engelini, karşılaştırılamayan dosyada nedeni yazar", async () => {
    mocked.get.mockResolvedValue({ data: view({ durum: "FARK_YOK", farklar: [], imza: "", engeller: ["Dosyada ticari faiz isteniyor."] }) });
    const { unmount } = render(<CaseOutputDisputeCard caseId="c1" />);
    await ac();
    expect(await screen.findByText("Dosyada ticari faiz isteniyor.")).toBeInTheDocument();
    unmount();
    mocked.get.mockResolvedValue({ data: view({ durum: "KARSILASTIRILAMADI", farklar: [], neden: "Aktif borçlu bulunmuyor" }) });
    render(<CaseOutputDisputeCard caseId="c2" />);
    await ac();
    expect(await screen.findByText(/Karşılaştırma yapılamadı: Aktif borçlu bulunmuyor/)).toBeInTheDocument();
  });

  it("karar reddedilirse neden görünür, yazılan gerekçe kaybolmaz", async () => {
    mocked.get.mockResolvedValue({ data: view() });
    mocked.post.mockRejectedValue(new Error("Farklar siz bakarken değişti."));
    render(<CaseOutputDisputeCard caseId="c1" />);
    await ac();
    fireEvent.change(await screen.findByLabelText("Hangisi doğru?"), { target: { value: "UYAP_DOGRU" } });
    fireEvent.change(screen.getByLabelText("Gerekçe"), { target: { value: "Yeterince uzun gerekçe" } });
    fireEvent.click(screen.getByRole("button", { name: "Kararı yaz" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByLabelText("Gerekçe")).toHaveValue("Yeterince uzun gerekçe");
  });
});
