import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock("@/lib/api", () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: (...a: unknown[]) => apiPost(...a) } }));

import { DebtorStep } from "../DebtorStep";
import { NewDebtorModal } from "../NewDebtorModal";
import { DebtorType, type CaseDebtor } from "@/types/debtor";

/**
 * R06b S25: girilen kimlik numarası kullanıcının göremediği bir borçluya aitse sunucu nötr ret verir. Ekran yalnız bu iletiyi gösterir;
 * kayıtlı borçluyla devam etme yolu yoktur ve borçlu dosyaya eklenmez.
 */
const IDENTITY = "10000000146";
const REVIEW = "Bu işlem için yetkili incelemesi gerekiyor. Kayıt yapılmadı; büro yöneticinize başvurun.";
const conflict = () => Object.assign(new Error(REVIEW), { body: { code: "DEBTOR_REVIEW_REQUIRED", message: REVIEW } });

let current: CaseDebtor[] = [];
function Harness() {
  const [debtors, setDebtors] = useState<CaseDebtor[]>([]);
  current = debtors;
  return <DebtorStep selectedDebtors={debtors} onDebtorsChange={setDebtors} />;
}

const field = (label: string) => screen.getByText((_, el) => el?.tagName === "LABEL" && (el.textContent ?? "").replace(/\*/g, "").trim() === label).parentElement!.querySelector("input")!;
async function fillAndSave(container: HTMLElement) {
  fireEvent.change(field("Ad"), { target: { value: "Sentetik" } });
  fireEvent.change(field("Soyad"), { target: { value: "Borçlu" } });
  fireEvent.change(field("TCKN"), { target: { value: IDENTITY } });
  const form = container.querySelector("form")!;
  const street = form.querySelector<HTMLInputElement>('textarea, input[placeholder*="adde"], input[placeholder*="okak"], input[placeholder*="dres"]')!;
  fireEvent.change(street, { target: { value: "Sentetik Sk. 1" } });
  const city = Array.from(form.querySelectorAll("select")).find((s) => Array.from(s.options).some((o) => o.value === "Ankara"))!;
  fireEvent.change(city, { target: { value: "Ankara" } });
  fireEvent.submit(form);
  await waitFor(() => expect(apiPost).toHaveBeenCalled());
}

describe("mükerrer kimlik — kayıt görünüm kapsamı dışında", () => {
  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({ data: { data: [] } });
    apiPost.mockReset().mockRejectedValue(conflict());
  });

  it("sihirbaz: yalnız nötr ileti görünür; borçlu eklenmez, girilenler formda kalır", async () => {
    const { container } = render(<Harness />);
    fireEvent.click(screen.getAllByText("Şahıs")[0]);
    await screen.findByText("Yeni Borçlu Ekle");
    await fillAndSave(container);
    expect(await screen.findByText(REVIEW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Kayıtlı borçluyla devam et" })).toBeNull();
    expect(field("TCKN").value).toBe(IDENTITY);
    expect(current).toHaveLength(0);
  });

  it("eski sunucu yanıtı da kayıtlı borçluyla devam seçeneği açmaz", async () => {
    apiPost.mockReset().mockRejectedValue(Object.assign(new Error("ret"), { body: { code: "DUPLICATE_IDENTITY", message: "ret", outsideViewScope: true } }));
    const { container } = render(<Harness />);
    fireEvent.click(screen.getAllByText("Şahıs")[0]);
    await screen.findByText("Yeni Borçlu Ekle");
    await fillAndSave(container);
    expect(await screen.findByText("ret")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Kayıtlı borçluyla devam et" })).toBeNull();
  });

  it("dosyaya bağlamayan ekranda (Borçlular) aynı ileti görünür", async () => {
    const { container } = render(<NewDebtorModal initialType={DebtorType.INDIVIDUAL} onSave={vi.fn()} onClose={vi.fn()} />);
    await fillAndSave(container);
    expect(await screen.findByText(REVIEW)).toBeTruthy();
  });
});
