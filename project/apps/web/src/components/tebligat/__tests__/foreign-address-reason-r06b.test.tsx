import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TebligatPanel as CasePanel } from "@/components/case/TebligatPanel";
import { api } from "@/lib/api";
import { TebligatPanel } from "../TebligatPanel";

/** FINAL R06b S21 K6: sunucu adresin borçluya ait sayılmadığını bildirince form gerekçe ve dayanak alanlarını açar, yazılanı gönderir. */
const REFUSAL = Object.assign(new Error("Bu adres borçluya ait sayılmıyor. Kullanmak için gerekçe ve dayanak yazın."), { body: { code: "FOREIGN_ADDRESS_JUSTIFICATION_REQUIRED" } });
const FAILED = {
  id: "t1", caseId: "c1", caseDebtorId: "cd1", tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı", nextAction: "MERNIS_TEBLIGAT",
  channel: "PTT", status: "IADE_GELDI", pttResult: "ADRESTE_BULUNAMADI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z",
};
beforeEach(() => void vi.stubGlobal("alert", vi.fn()));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const fill = (form: HTMLFormElement) => {
  for (const input of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[type=text], textarea")) fireEvent.change(input, { target: { value: "Sentetik" } });
};
const justifyAndResend = async (form: HTMLFormElement, sent: () => unknown[]) => {
  expect(screen.queryByLabelText("Gerekçe *")).toBeNull();
  fireEvent.submit(form);
  fireEvent.change(await screen.findByLabelText("Gerekçe *"), { target: { value: "Sentetik gerekçe" } });
  fireEvent.change(screen.getByLabelText("Dayanak *"), { target: { value: "Sentetik dayanak" } });
  fireEvent.submit(form);
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1]).toMatchObject({ addressReason: "Sentetik gerekçe", addressBasis: "Sentetik dayanak" });
};

describe("tebligat formlarında adres gerekçesi", () => {
  it.each([
    ["yeni tebligat", /Yeni Tebligat/, [] as object[]],
    ["MERNİS tebligatı", /MERNİS Tebligatı/, [FAILED]],
  ])("tebligat paneli: %s", async (_label, button, rows) => {
    vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: /\/tebligat\/case/.test(url) ? rows : null })) as never);
    const post = vi.spyOn(api, "post").mockRejectedValueOnce(REFUSAL).mockResolvedValue({ data: {} } as never);
    render(<TebligatPanel caseId="c1" caseDebtorId="cd1" />);
    fireEvent.click((await screen.findAllByRole("button", { name: button }))[0]);
    const form = document.querySelector("form")!;
    fill(form);
    await justifyAndResend(form, () => post.mock.calls.map(([, body]) => body));
  });

  it("dosya ekranındaki panel", async () => {
    vi.spyOn(api, "getTebligatsByCaseDebtor").mockResolvedValue([] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(null as never);
    const create = vi.spyOn(api, "createTebligat").mockRejectedValueOnce(REFUSAL).mockResolvedValue({} as never);
    render(<CasePanel caseId="c1" caseDebtorId="cd1" />);
    fireEvent.click((await screen.findAllByRole("button", { name: /Yeni/ }))[0]);
    const form = document.querySelector("form")!;
    fill(form);
    await justifyAndResend(form, () => create.mock.calls.map(([body]) => body));
  });
});
