/** S44 (owner 31.12.2026): şablondan üretilen belgenin yasal metni onay bekliyorsa önizlemede yazar. Ağ taklitlidir, değerler sentetiktir. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DocumentGenerator } from "../DocumentGenerator";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn() } }));
vi.mock("@/lib/error-reporter", () => ({ reportClientError: vi.fn() }));

const MESSAGE = "Bu belgedeki yasal ihtar metni (sürüm sentetik) avukat onayını bekliyor.";
const TEMPLATE = { id: "1", code: "ODEME_EMRI_GENEL", name: "Ödeme Emri - Genel", title: "ÖDEME EMRİ", category: "ODEME_EMRI", subCategory: "GENEL", iikMaddesi: "İİK m.60", isRecommended: true };

async function preview(officialText?: { message: string }) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ content: "sentetik" })));
  vi.mocked(api.get).mockImplementation(
    (async (url: string) => ({ data: url.includes("/generate/") ? { content: "sentetik ihtar", title: "ÖDEME EMRİ", ...(officialText ? { officialText } : {}) } : url.includes("available-templates") ? [TEMPLATE] : [] })) as never,
  );
  const { container } = render(<DocumentGenerator caseId="dosya-1" hasArticle4Request onArticle4Change={() => undefined} />);
  await screen.findAllByText("Ödeme Emri - Genel");
  const buttons = [...container.querySelectorAll("button")];
  for (const button of buttons.filter((b) => /Önizle/i.test(`${b.textContent} ${b.title}`))) fireEvent.click(button);
  await screen.findByText("sentetik ihtar");
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("belge önizlemesi", () => {
  it("onay bekleyen metin sürümüyle birlikte yazar", async () => {
    await preview({ message: MESSAGE });
    expect(screen.getByRole("note").textContent).toBe(MESSAGE);
  });

  it("sunucu metin durumu bildirmediyse uyarı uydurulmaz", async () => {
    await preview();
    expect(screen.queryByRole("note")).toBeNull();
  });
});
