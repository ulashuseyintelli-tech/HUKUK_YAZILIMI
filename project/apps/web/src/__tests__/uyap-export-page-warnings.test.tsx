import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UyapExportPage from "@/app/(dashboard)/uyap-export/page";
import { api } from "@/lib/api";

/** Toplu UYAP indirme ekranı: indirilen dosyaların uyarıları görünür, hatalı toplu çıktı indirilmez. Değerler sentetiktir. */
vi.mock("@/lib/api", () => ({
  api: { getExportableCases: vi.fn(), exportBatchToUyap: vi.fn(), downloadBatchXml: vi.fn() },
}));
const apiMock = api as unknown as Record<"getExportableCases" | "exportBatchToUyap" | "downloadBatchXml", ReturnType<typeof vi.fn>>;
const UYARI = "SNT-1: Dosyada ilam kaydı var ama takip yolu ilamsız seçilmiş.";
const SONUC = { success: true, fileName: "x.xml", fileSize: 4, caseCount: 1, xml: "<a/>" };

async function indir() {
  render(<UyapExportPage />);
  fireEvent.click(await screen.findByText("SNT-1"));
  fireEvent.click(screen.getByText("1 Dosya İndir"));
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.getExportableCases.mockResolvedValue({ total: 1, cases: [{ id: "c1", fileNumber: "SNT-1", clientName: "Sentetik", debtorCount: 1, hasWarnings: false }] });
  apiMock.downloadBatchXml.mockResolvedValue(new Blob(["<a/>"]));
  window.URL.createObjectURL = vi.fn(() => "blob:x");
  window.URL.revokeObjectURL = vi.fn();
});

describe("UYAP toplu indirme ekranı", () => {
  it("takip yolu uyarısını dosya numarasıyla gösterir ve XML'i indirir", async () => {
    apiMock.exportBatchToUyap.mockResolvedValue({ ...SONUC, warnings: [UYARI] });
    await indir();
    expect(await screen.findByText(UYARI)).toBeInTheDocument();
    expect(window.URL.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("uyarı yoksa uyarı kutusu çıkmaz", async () => {
    apiMock.exportBatchToUyap.mockResolvedValue({ ...SONUC, warnings: [] });
    await indir();
    expect(await screen.findByText("XML başarıyla indirildi")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("bir dosya hatalıysa hiçbir şey indirilmez, neden gösterilir", async () => {
    apiMock.exportBatchToUyap.mockResolvedValue({ ...SONUC, success: false, xml: undefined, errors: ["SNT-1: Sentetik neden"] });
    await indir();
    await waitFor(() => expect(screen.getByText(/hiçbir dosya indirilmedi: SNT-1: Sentetik neden/)).toBeInTheDocument());
    expect(window.URL.createObjectURL).not.toHaveBeenCalled();
  });
});
