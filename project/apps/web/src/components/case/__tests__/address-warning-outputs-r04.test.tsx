import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { BulkXmlExport } from "../BulkXmlExport";
import { DocumentGenerator } from "../DocumentGenerator";
import { UyapXmlPanel } from "../UyapXmlPanel";

/** FINAL R04 ADR-3 ikinci tur: sunucunun adres uyarısı belge ve UYAP çıktısını alan ekranda görünür, indirme sessiz geçmez. */
const WARNING = "Sentetik Borçlu: Adres uyarısı: sentetik";
const xml = { xml: "<x/>", validation: { isValid: true, errors: [] }, generatedAt: "2026-02-01T10:00:00.000Z" };

describe("adres uyarısı çıktı ekranlarında", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("alert", vi.fn());
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("UYAP XML paneli: önizleme uyarıyı gösterir; uyarı yoksa kutu çıkmaz", async () => {
    const get = vi.spyOn(api, "get").mockResolvedValue({ data: { ...xml, addressWarnings: [WARNING] } });
    render(<UyapXmlPanel caseId="c1" fileNumber="S-1" hasUyapCode />);
    fireEvent.click(screen.getByText("Önizle"));
    expect(await screen.findByText(WARNING)).toBeTruthy();
    cleanup();
    get.mockResolvedValue({ data: xml });
    render(<UyapXmlPanel caseId="c1" fileNumber="S-1" hasUyapCode />);
    fireEvent.click(screen.getByText("Önizle"));
    await screen.findByText("UYAP e-Takip XML Önizleme");
    expect(screen.queryByText(/Adres uyarısı/)).toBeNull();
  });

  it("toplu XML: başarılı dosyanın uyarısı sonuçlarda görünür", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: { ...xml, addressWarnings: [WARNING] } });
    render(<BulkXmlExport caseIds={["c1"]} />);
    fireEvent.click(screen.getByText(/Toplu XML İndir/));
    expect(await screen.findByText(new RegExp(WARNING))).toBeTruthy();
  });

  it("belge üretim ekranı uyarıyı indirmeden önce gösterir", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("template-engine") ? { title: "x", content: "x", addressWarnings: [WARNING] } : []), { status: 200 })));
    render(<DocumentGenerator caseId="c1" hasArticle4Request={false} onArticle4Change={vi.fn()} />);
    expect(await screen.findByText(WARNING)).toBeTruthy();
  });

  it("takip yolu uyarısı (ilamsız seçilmiş, ilam kaydı var) üç ekranda ve indirmede görünür", async () => {
    const PATH = "Dosyada ilam kaydı var: sentetik";
    const get = vi.spyOn(api, "get").mockResolvedValue({ data: { ...xml, pathWarnings: [PATH] } });
    render(<UyapXmlPanel caseId="c1" fileNumber="S-1" hasUyapCode />);
    fireEvent.click(screen.getByText("Önizle"));
    expect(await screen.findByText(PATH)).toBeTruthy();
    cleanup();
    render(<BulkXmlExport caseIds={["c1"]} />);
    fireEvent.click(screen.getByText(/Toplu XML İndir/));
    expect(await screen.findByText(new RegExp(PATH))).toBeTruthy();
    cleanup();
    get.mockRestore();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("template-engine") ? { title: "x", content: "x", pathWarnings: [PATH] } : []), { status: 200 })));
    render(<DocumentGenerator caseId="c1" hasArticle4Request={false} onArticle4Change={vi.fn()} />);
    expect(await screen.findByText(PATH)).toBeTruthy();

    vi.mocked(window.alert).mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 200, headers: { "X-Takip-Yolu-Uyari": "TAKIP_YOLU_ICIN_OZEL_SABLON_YOK,ILAMSIZ_SECILDI_ILAM_KAYDI_VAR" } })));
    await api.downloadPdfFromCase("c1");
    expect(vi.mocked(window.alert).mock.calls).toEqual([[expect.stringMatching(/ilam kaydı var/)]]);
  });

  it.each([
    ["dosyadan PDF", () => api.downloadPdfFromCase("c1")],
    ["dosyadan UDF", () => api.downloadUdfFromCase("c1")],
    ["UYAP XML indirme", () => api.get("/uyap/xml/case/c1/download", { responseType: "blob" })],
  ])("indirilen belgenin uyarı başlığı kullanıcıya söylenir (%s)", async (_label, download) => {
    const answer = (headers: Record<string, string>) => vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 200, headers })));
    answer({ "X-Adres-Uyari": "SELECTION_NOT_USABLE,SYSTEM_SELECTION_REPLACED" });
    await download();
    await waitFor(() => expect(window.alert).toHaveBeenCalledTimes(1));
    expect(vi.mocked(window.alert).mock.calls[0][0]).toMatch(/adres/i);
    answer({});
    await download();
    expect(window.alert).toHaveBeenCalledTimes(1);
  });
});
