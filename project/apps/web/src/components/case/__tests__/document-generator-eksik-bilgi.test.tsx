/**
 * YR-1 / YR-1b (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak) — belge ekranı: sunucu eksik ilam / kira bilgisi
 * nedeniyle belge vermezse neden ekranda yazar, dosya inmez. Ağ taklitlidir, değerler sentetiktir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DocumentGenerator } from "../DocumentGenerator";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(async () => ({ data: [] })) } }));
vi.mock("@/lib/error-reporter", () => ({ reportClientError: vi.fn() }));

const createObjectURL = vi.fn(() => "blob:sentetik");
let block: string | null;

beforeEach(() => {
  createObjectURL.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async () => (block ? Response.json({ message: block }, { status: 400 }) : Response.json({ content: "sentetik" }))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = () => render(<DocumentGenerator caseId="dosya-1" hasArticle4Request onArticle4Change={() => undefined} />);
const buttons = async () => {
  await waitFor(() => expect(screen.getAllByRole("button").some((b) => /PDF/.test(b.textContent ?? ""))).toBe(true));
  return screen.getAllByRole("button").filter((b) => /^\s*(PDF|Word|UDF)/.test(b.textContent ?? ""));
};

describe("belge ekranı", () => {
  it.each(["Dosyada ilam bilgisi eksik (mahkeme adı).", "Dosyada kira bilgisi eksik."])("%s → neden görünür, hiçbir biçimde dosya inmez", async (message) => {
    block = message;
    show();
    expect(await screen.findByText((text) => text.includes(message))).toBeTruthy();
    const all = (await buttons()) as HTMLButtonElement[];
    expect(all).toHaveLength(2); // UDF düğmesi yok: .udf dosyası verilmez (D08-03)
    expect(screen.getByText(/UYAP'a yüklenecek dosya \(UDF, XML\) şu an verilmiyor/)).toBeTruthy();
    for (const button of all) {
      fireEvent.click(button);
      await waitFor(() => expect(button.disabled).toBe(false));
    }
    expect(fetch).toHaveBeenCalledTimes(4); // durum denetimi + kayıtlı eski belgeler (soru 56-A) + PDF + Word
    await waitFor(() => expect(screen.getAllByText((text) => text.includes(message)).length).toBeGreaterThan(0));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("bilgisi tam dosyada belge iner", async () => {
    block = null;
    show();
    fireEvent.click((await buttons())[0]);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  });
});
