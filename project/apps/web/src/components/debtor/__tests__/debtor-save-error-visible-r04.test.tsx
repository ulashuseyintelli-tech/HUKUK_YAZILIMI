import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const apiPost = vi.fn();
vi.mock("@/lib/api", () => ({ api: { get: vi.fn().mockResolvedValue({ data: { data: [] } }), post: (...a: unknown[]) => apiPost(...a) } }));

import { NewDebtorModal } from "../NewDebtorModal";
import { DebtorType } from "@/types/debtor";

/** FINAL-R04: Kaydet formun altında, hata üstündeydi; kaydırılmış pencerede kayıt sessizce olmamış gibi görünüyordu. */
describe("borçlu kaydı reddi görünür", () => {
  it("hata, kaydırılan formda sabit durur ve ekran okuyucuya duyurulur", () => {
    const { container } = render(<NewDebtorModal initialType={DebtorType.INDIVIDUAL} onSave={vi.fn()} onClose={vi.fn()} />);
    fireEvent.submit(container.querySelector("form")!);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBeTruthy();
    expect(alert.className).toMatch(/(^|\s)sticky top-0(\s|$)/);
    // Sabit kalma, kaydırılan kutunun doğrudan çocuğu olmasına bağlıdır.
    expect(alert.parentElement!.className).toContain("overflow-y-auto");
  });

  it.each(["../../../app/(dashboard)/debtors/page.tsx", "../modals/AddressFormModal.tsx"])("%s: kaydırılan pencerede hata aynı biçimdedir", (file) => {
    const page = readFileSync(resolve(__dirname, file), "utf8");
    const block = page.slice(page.indexOf("{error && ("), page.indexOf("{error}", page.indexOf("{error && (")));
    expect(block).toContain('role="alert"');
    expect(block).toContain("sticky top-0");
  });
});
