import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { JudgmentForm } from "../JudgmentForm";

vi.mock("@/lib/api", () => ({ api: { getJudgmentByCase: vi.fn(), createJudgment: vi.fn(), updateJudgment: vi.fn() } }));
const mocked = api as unknown as Record<"getJudgmentByCase" | "createJudgment" | "updateJudgment", ReturnType<typeof vi.fn>>;

/** Owner kararı 27.12.2026, soru 21 — takibin dayandığı belgenin türü ve zorunlu alanları. */
describe("Dayanak belge kartı", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("dosya sayfasına bağlıdır ve bilgiyi yalnız bölüm açılınca okur", async () => {
    const page = readFileSync(resolve(process.cwd(), "src/app/(dashboard)/cases/[id]/page.tsx"), "utf8");
    expect(page).toContain("<CaseBasisDocumentCard caseId={caseData.id} />");
    const { CaseBasisDocumentCard } = await import("../CaseBasisDocumentCard");
    mocked.getJudgmentByCase.mockResolvedValue(null);
    render(<CaseBasisDocumentCard caseId="c1" />);
    expect(mocked.getJudgmentByCase).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /İlam ya da ilam niteliğindeki belge/ }));
    expect(await screen.findByLabelText("Takibin dayandığı belge")).toHaveValue("MAHKEME_ILAMI");
  });

  it.each([
    ["NOTER_SENEDI", { "Noterlik *": "Sentetik 5. Noterliği", "Yevmiye no *": "77743", "Senet tarihi *": "2026-01-20" }, { courtName: "Sentetik 5. Noterliği", yevmiyeNo: "77743", decisionDate: "2026-01-20" }],
    ["MAHKEME_SULH_KABUL", { "Mahkeme adı *": "Sentetik Mahkeme", "Esas no *": "2025/1", "Tutanak tarihi *": "2026-01-20" }, { courtName: "Sentetik Mahkeme", caseNo: "2025/1", decisionDate: "2026-01-20" }],
    ["ICRA_KEFALETI", { "İcra dairesi *": "Sentetik Daire", "İcra dosya no *": "2025/2", "Kefalet tarihi *": "2026-01-20" }, { courtName: "Sentetik Daire", caseNo: "2025/2", decisionDate: "2026-01-20" }],
    ["AVUKAT_UZLASMASI", { "Taraflar *": "A ile B", "Uzlaşma tarihi *": "2026-01-20" }, { taraflar: "A ile B", decisionDate: "2026-01-20" }],
    ["ARABULUCULUK", { "Şerh bilgisi *": "2026/55 D.İş", "Anlaşma tarihi *": "2026-01-20" }, { serh: "2026/55 D.İş", decisionDate: "2026-01-20" }],
  ])("%s: yalnız kendi alanlarını ister ve türüyle kaydeder", async (belgeTuru, fields, sent) => {
    mocked.getJudgmentByCase.mockResolvedValue(null);
    render(<JudgmentForm caseId="c1" />);
    fireEvent.change(await screen.findByLabelText("Takibin dayandığı belge"), { target: { value: belgeTuru } });
    expect(screen.queryByText("Karar No")).toBeNull();
    for (const [label, value] of Object.entries(fields)) {
      expect(screen.getByLabelText(label)).toBeRequired();
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(mocked.createJudgment).toHaveBeenCalledWith(expect.objectContaining({ caseId: "c1", belgeTuru, ...sent })));
  });

  it("mahkeme ilamı eskisi gibi gönderilir; yeni alan eklenmez", async () => {
    mocked.getJudgmentByCase.mockResolvedValue(null);
    const { container } = render(<JudgmentForm caseId="c1" />);
    await screen.findByLabelText("Takibin dayandığı belge");
    fireEvent.change(screen.getByPlaceholderText("Istanbul 1. Asliye Hukuk Mahkemesi"), { target: { value: "Sentetik Mahkeme" } });
    fireEvent.change(container.querySelector('input[type="date"]')!, { target: { value: "2026-01-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    await waitFor(() => expect(mocked.createJudgment).toHaveBeenCalled());
    expect(mocked.createJudgment.mock.calls[0][0]).not.toHaveProperty("belgeTuru");
  });

  it("kayıtlı belgede eksik zorunlu alan ve sonucu yazılır; tür ve alanlar görünür", async () => {
    mocked.getJudgmentByCase.mockResolvedValue({
      id: "j1", caseId: "c1", courtName: "Sentetik 5. Noterliği", decisionDate: "2026-01-20T00:00:00.000Z", currency: "TRY", createdAt: "2026-01-21", metadata: { belge: { tur: "NOTER_SENEDI" } },
    });
    render(<JudgmentForm caseId="c1" />);
    expect(await screen.findByRole("status")).toHaveTextContent("Eksik bilgi: Yevmiye no. Tamamlanana kadar takip talebi ve icra emri üretilmez.");
    expect(screen.getByText("Noter senedi")).toBeTruthy();
    expect(screen.getByText("Sentetik 5. Noterliği")).toBeTruthy();
  });
});
