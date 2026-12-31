/** D04-Y01: tek borçluya ilişkin şablon çok borçlu dosyada borçlu sorar; seçim isteğe yazılır. Ağ taklitlidir, değerler sentetiktir. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DocumentGenerator } from "../DocumentGenerator";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn() } }));
vi.mock("@/lib/error-reporter", () => ({ reportClientError: vi.fn() }));

const TEMPLATE = { id: "1", code: "HACIZ_BANKA", name: "Banka Haciz Müzekkeresi", title: "HACİZ", category: "HACIZ_MUZEKKERESI" };
const uretimler = () => vi.mocked(api.get).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/generate/"));

async function onizle(uret: (url: string) => unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ content: "sentetik" })));
  vi.mocked(api.get).mockReset().mockImplementation((async (url: string) => (url.includes("/generate/") ? uret(url) : { data: url.includes("available-templates") ? [TEMPLATE] : [] })) as never);
  render(<DocumentGenerator caseId="dosya-1" hasArticle4Request onArticle4Change={() => undefined} />);
  await screen.findByText(TEMPLATE.name);
  fireEvent.click(screen.getByTitle("Önizle"));
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("kayıtlı şablonda borçlu seçimi", () => {
  it("borçlu sorulur, seçilen borçlunun belgesi açılır", async () => {
    await onizle((url) => {
      if (url.includes("caseDebtorId=")) return { data: { content: "ikinci borçlunun belgesi", title: "HACİZ" } };
      throw Object.assign(new Error("borçlu seçin"), { body: { code: "BORCLU_SECILMEDI", borclular: [{ id: "cd-1", name: "Birinci Sentetik" }, { id: "cd-2", name: "İkinci Sentetik" }] } });
    });
    fireEvent.click(await screen.findByRole("button", { name: "İkinci Sentetik" }));
    expect(await screen.findByText("ikinci borçlunun belgesi")).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(uretimler()).toEqual(["", "?caseDebtorId=cd-2"].map((son) => `/documents/case/dosya-1/generate/HACIZ_BANKA${son}`));
  });

  it("öteki retlerde neden yazılır, seçim açılmaz", async () => {
    await onizle(() => { throw Object.assign(new Error("Belge üretilmedi: sentetik neden"), { body: { code: "BASKA" } }); });
    await waitFor(() => expect(screen.getByText("Belge üretilmedi: sentetik neden")).toBeTruthy());
    expect(screen.queryByRole("group")).toBeNull();
  });
});
