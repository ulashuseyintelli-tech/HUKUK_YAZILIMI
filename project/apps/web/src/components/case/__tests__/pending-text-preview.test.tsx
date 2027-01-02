import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApiHttpError } from "@/lib/api-error";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(async () => ({ data: [] })), downloadApprovalPreview: vi.fn() } }));
vi.mock("@/lib/error-reporter", () => ({ reportClientError: vi.fn() }));
import { api } from "@/lib/api";
import { DocumentGenerator } from "../DocumentGenerator";
import { PendingTextPreview } from "../PendingTextPreview";

const preview = (api as unknown as { downloadApprovalPreview: ReturnType<typeof vi.fn> }).downloadApprovalPreview;
const createObjectURL = vi.fn(() => "blob:sentetik");

describe("onay bekleyen belge taslağı", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("dosya sayfasına bağlıdır; seçilen belgenin PDF ya da Word taslağını indirir, UYAP biçimi sunmaz", async () => {
    expect(readFileSync(resolve(process.cwd(), "src/app/(dashboard)/cases/[id]/page.tsx"), "utf8")).toContain("<PendingTextPreview key={caseData.id} caseId={caseData.id} />");
    preview.mockResolvedValue(new Blob(["x"]));
    render(<PendingTextPreview caseId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: /Onay bekleyen belge taslağı/ }));
    fireEvent.change(screen.getByLabelText(/Belge/), { target: { value: "odeme-emri" } });
    fireEvent.click(screen.getByRole("button", { name: "Word taslağı gör" }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(preview).toHaveBeenCalledWith("c1", "odeme-emri", "docx");
    expect(screen.queryByRole("button", { name: /XML|UDF/ })).toBeNull();
  });

  it("taslak çıkmazsa sunucunun nedeni yazılır, dosya inmez", async () => {
    preview.mockRejectedValue(buildApiHttpError({ message: "Bu belgede onay bekleyen metin yok; belgeyi doğrudan indirebilirsiniz." }, 400));
    render(<PendingTextPreview caseId="c1" initiallyOpen />);
    fireEvent.click(screen.getByRole("button", { name: "PDF taslağı gör" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("onay bekleyen metin yok");
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it.each([[[{ anahtar: "FAIZ_KARMA", baslik: "x" }], true], [undefined, false]])("belge ekranı taslağı yalnız metin onayı yüzünden durunca önerir (%j)", async (onayBekleyenMetinler, visible) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ message: "Belge üretilmedi: sentetik neden", onayBekleyenMetinler }, { status: 400 })));
    render(<DocumentGenerator caseId="dosya-1" hasArticle4Request onArticle4Change={() => undefined} />);
    await screen.findByText((text) => text.includes("sentetik neden"));
    expect(screen.queryByRole("button", { name: "PDF taslağı gör" }) !== null).toBe(visible);
  });
});
