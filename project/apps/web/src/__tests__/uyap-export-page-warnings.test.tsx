import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UyapExportPage from "@/app/(dashboard)/uyap-export/page";
import { api } from "@/lib/api";

/** Toplu UYAP indirme ekranı: indirilen dosyaların uyarıları görünür, hatalı toplu çıktı indirilmez. Değerler sentetiktir. */
vi.mock("@/lib/api", () => ({
  api: { getExportableCases: vi.fn(), exportBatchToUyap: vi.fn(), downloadBatchXml: vi.fn(), validateCaseForUyapExport: vi.fn() },
}));
const apiMock = api as unknown as Record<"getExportableCases" | "exportBatchToUyap" | "downloadBatchXml" | "validateCaseForUyapExport", ReturnType<typeof vi.fn>>;
const UYARI = "Dosyada ilam kaydı var ama takip yolu ilamsız seçilmiş.";
const gecerli = (warnings: string[]) => ({ isValid: true, errors: [], warnings });

async function indir() {
  render(<UyapExportPage />);
  fireEvent.click(await screen.findByText("SNT-1"));
  fireEvent.click(screen.getByText("1 Dosyayı Denetle"));
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getExportableCases.mockResolvedValue({ total: 1, cases: [{ id: "c1", fileNumber: "SNT-1", clientName: "Sentetik", debtorCount: 1, hasWarnings: false }] });
  apiMock.downloadBatchXml.mockResolvedValue(new Blob(["<a/>"]));
  // Kısıtlı kurulumda bu uç kapalıdır (izin matrisinde yalnız `batch/download` var); ekran ona dayanamaz
  apiMock.exportBatchToUyap.mockRejectedValue(new Error("F03_READ_ONLY"));
  window.URL.createObjectURL = vi.fn(() => "blob:x");
  window.URL.revokeObjectURL = vi.fn();
});

describe("UYAP toplu indirme ekranı", () => {
  it("takip yolu uyarısını dosya numarasıyla gösterir ve XML'i indirir", async () => {
    apiMock.validateCaseForUyapExport.mockResolvedValue(gecerli([UYARI]));
    await indir();
    expect(await screen.findByText(`SNT-1: ${UYARI}`)).toBeInTheDocument();
    expect(window.URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("uyarı yoksa uyarı kutusu çıkmaz", async () => {
    apiMock.validateCaseForUyapExport.mockResolvedValue(gecerli([]));
    await indir();
    expect(await screen.findByText("XML başarıyla indirildi")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("uyarılar okunamazsa indirme sürer ama uyarı yokmuş gibi gösterilmez", async () => {
    apiMock.validateCaseForUyapExport.mockRejectedValue(new Error("bağlantı"));
    await indir();
    expect(await screen.findByText(/SNT-1: Uyarılar okunamadı/)).toBeInTheDocument();
    expect(window.URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("UYAP'a yüklenebilir dosya vaat etmez; dosya verilmediğini ve ne yapılacağını söyler", async () => {
    render(<UyapExportPage />);
    await screen.findByText("SNT-1");
    expect(screen.getByRole("note")).toHaveTextContent(/yüklenecek dosya şu an verilmiyor.*elle\s+girebilirsiniz/);
    expect(document.body.textContent).not.toMatch(/yüklenebilir|Hazır/);
  });

  it("bir dosya hatalıysa hiçbir şey indirilmez, neden gösterilir", async () => {
    apiMock.downloadBatchXml.mockRejectedValue(new Error("UYAP dosyası oluşturulamadı, hiçbir dosya indirilmedi: SNT-1: Sentetik neden"));
    await indir();
    await waitFor(() => expect(screen.getByText(/hiçbir dosya indirilmedi: SNT-1: Sentetik neden/)).toBeInTheDocument());
    expect(window.URL.createObjectURL).not.toHaveBeenCalled();
  });
});
