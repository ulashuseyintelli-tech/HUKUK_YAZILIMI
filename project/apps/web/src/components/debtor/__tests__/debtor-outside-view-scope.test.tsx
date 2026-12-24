import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock("@/lib/api", () => ({ api: { get: (...a: unknown[]) => apiGet(...a), post: (...a: unknown[]) => apiPost(...a) } }));

import { DebtorStep } from "../DebtorStep";
import { NewDebtorModal } from "../NewDebtorModal";
import { DebtorType, type CaseDebtor } from "@/types/debtor";
import { sanitizeCaseDebtorsForSubmit } from "@/lib/case-wizard-draft";

/**
 * FINAL R04 8-A: girilen kimlik numarası büroda, kullanıcının göremediği bir borçluya aitse ikinci kayıt açılmaz. Sunucu id / ad / dosya
 * bilgisi vermez; sihirbaz kendi ürettiği kimlik başvurusuyla devam eder ve kimlik numarasını dosya açma isteğine taşır.
 */
const IDENTITY = "10000000146";
const conflict = () => Object.assign(new Error("Kayıt görünüm kapsamınızda değil"), {
  body: { code: "DUPLICATE_IDENTITY", message: "Kayıt görünüm kapsamınızda değil", outsideViewScope: true },
});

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

  it("sihirbaz: onayla kayıtlı borçlu eklenir, kart istenmez, kimlik no dosya açma isteğine kalır, düzenleme kapalıdır", async () => {
    const { container } = render(<Harness />);
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/debtors?limit=500"));
    fireEvent.click(screen.getAllByText("Şahıs")[0]);
    await screen.findByText("Yeni Borçlu Ekle");
    await fillAndSave(container);
    fireEvent.click(await screen.findByRole("button", { name: "Kayıtlı borçluyla devam et" }));
    await waitFor(() => expect(current).toHaveLength(1));
    const ref = current[0].debtorId;
    expect(ref).toMatch(/^kimlik-ref:/);
    expect(ref).not.toContain(IDENTITY);
    expect(current[0]).toMatchObject({ identityNo: IDENTITY, debtor: { name: "Sentetik Borçlu", type: DebtorType.INDIVIDUAL } });
    expect(apiGet.mock.calls.map(([url]) => url).filter((url) => String(url).includes(ref))).toEqual([]);
    expect(screen.queryByTitle("Düzenle")).toBeNull();
    // Adresler kullanıcıya kapalıdır; kart "adres yok" demez, varsayılanı sunucu seçer (ADR-3).
    expect(screen.queryByText("Adres yok")).toBeNull();
    expect(screen.getByText(/adreslerini göremezsiniz; adresi sistem dosya açılırken seçer/i)).toBeTruthy();
    // Rehber listesinde bulunmayan borçlu gönderimden düşmez.
    expect(sanitizeCaseDebtorsForSubmit(current, [])).toMatchObject([{ debtorId: ref, identityNo: IDENTITY }]);

    // Aynı kimlik ikinci kez girilirse listeye ikinci satır eklenmez.
    fireEvent.click(screen.getAllByText("Şahıs")[0]);
    await screen.findByText("Yeni Borçlu Ekle");
    await fillAndSave(container);
    fireEvent.click(await screen.findByRole("button", { name: "Kayıtlı borçluyla devam et" }));
    await waitFor(() => expect(screen.queryByText("Yeni Borçlu Ekle")).toBeNull());
    expect(current).toHaveLength(1);
  });

  it("vazgeçilirse borçlu eklenmez", async () => {
    const { container } = render(<Harness />);
    fireEvent.click(screen.getAllByText("Şahıs")[0]);
    await screen.findByText("Yeni Borçlu Ekle");
    await fillAndSave(container);
    fireEvent.click(await screen.findByRole("button", { name: "Vazgeç" }));
    expect(screen.queryByRole("button", { name: "Kayıtlı borçluyla devam et" })).toBeNull();
    expect(current).toHaveLength(0);
  });

  it("dosyaya bağlamayan ekranda (Borçlular) yalnız sunucu iletisi görünür", async () => {
    const { container } = render(<NewDebtorModal initialType={DebtorType.INDIVIDUAL} onSave={vi.fn()} onClose={vi.fn()} />);
    await fillAndSave(container);
    expect(await screen.findByText("Kayıt görünüm kapsamınızda değil")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Kayıtlı borçluyla devam et" })).toBeNull();
  });
});
