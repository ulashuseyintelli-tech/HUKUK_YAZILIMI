import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TebligatCard } from "@/components/case/TebligatCard";
import { TebligatPanel as CasePanel } from "@/components/case/TebligatPanel";
import { api } from "@/lib/api";

/** FINAL R06b S21 K6–K8: ekran, dosyada birden çok borçlu varken tebligatın borçlusunu seçtirir ve gönderir. */
const OLD = {
  id: "t1", caseId: "c1", caseDebtorId: null, tebligatType: "ODEME_EMRI", addressType: "BILINEN", addressText: "Sentetik Sk. 1", recipientName: "Sentetik Alıcı",
  channel: "PTT", status: "GONDERILDI", preparedAt: "2026-07-01T10:00:00.000Z", createdAt: "2026-07-01T10:00:00.000Z",
};
const debtor = (caseDebtorId: string, over: object = {}) => ({ caseDebtorId, displayName: `Sentetik ${caseDebtorId}`, lifecycleStatus: "ACTIVE", ...over });
let debtors: object[] | Error;
let post: ReturnType<typeof vi.spyOn>;
let rows: object[];

beforeEach(() => {
  debtors = [debtor("cd1"), debtor("cd2")];
  rows = [];
  vi.stubGlobal("alert", vi.fn());
  vi.spyOn(api, "getCaseDebtors").mockImplementation((async () => {
    if (debtors instanceof Error) throw debtors;
    return { summary: {}, items: debtors };
  }) as never);
  vi.spyOn(api, "get").mockImplementation((async (url: string) => ({ data: url.includes("/tebligat/case") ? rows : {} })) as never);
  post = vi.spyOn(api, "post").mockResolvedValue({ data: {} } as never);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const open = async (button: RegExp) => {
  render(<TebligatCard caseId="c1" readOnly={false} />); // canlı dosya ekranının kullandığı kart
  fireEvent.click(screen.getByRole("button", { name: /Tebligat/ }));
  fireEvent.click((await screen.findAllByRole("button", { name: button })).at(-1)!);
  return document.querySelector("form")!;
};
const fill = (form: HTMLFormElement) => {
  for (const input of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[type=text], textarea")) fireEvent.change(input, { target: { value: "Sentetik" } });
};
const sent = async () => {
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  return post.mock.calls[0][1] as Record<string, unknown>;
};

describe("canlı dosya ekranı", () => {
  it("yeni tebligat: birden çok borçluda seçim zorunludur, seçilen gönderilir", async () => {
    const form = await open(/Yeni Tebligat/);
    const select = await screen.findByLabelText<HTMLSelectElement>(/^Borçlu \*/);
    fill(form);
    expect(form.checkValidity()).toBe(false);
    fireEvent.change(select, { target: { value: "cd2" } });
    expect(form.checkValidity()).toBe(true);
    fireEvent.submit(form);
    expect(await sent()).toMatchObject({ caseId: "c1", caseDebtorId: "cd2", tebligatType: "ODEME_EMRI" });
  });

  it("evrak 89 ihbarnamesine çevrilince borçlu sorulmaz ve önceki seçim gönderilmez; muhatabı belirsiz evrakta isteğe bağlıdır", async () => {
    const form = await open(/Yeni Tebligat/);
    fireEvent.change(await screen.findByLabelText(/^Borçlu \*/), { target: { value: "cd2" } });
    const type = form.querySelector("select")!;
    fireEvent.change(type, { target: { value: "SATIS_ILANI" } });
    expect(screen.getByLabelText<HTMLSelectElement>(/^Borçlu/).required).toBe(false);
    fireEvent.change(type, { target: { value: "HACIZ_IHBARNAMESI_89_1" } });
    expect(screen.queryByLabelText(/^Borçlu/)).toBeNull();
    fill(form);
    fireEvent.submit(form);
    expect((await sent()).caseDebtorId).toBeUndefined();
  });

  it("tek borçluda alan çizilmez (bağı sunucu kurar); liste yüklenemezse söylenir", async () => {
    debtors = [debtor("cd1")];
    const form = await open(/Yeni Tebligat/);
    await waitFor(() => expect(api.getCaseDebtors).toHaveBeenCalled());
    expect(screen.queryByLabelText(/^Borçlu/)).toBeNull();
    fill(form);
    fireEvent.submit(form);
    expect((await sent()).caseDebtorId).toBeUndefined();
    cleanup();
    debtors = new Error("sentetik");
    await open(/Yeni Tebligat/);
    expect(await screen.findByText(/Borçlu listesi yüklenemedi/)).toBeTruthy();
  });

  it.each([
    ["posta sonucu", /PTT Sonucu Gir/, {}, /ptt-result$/],
    ["MERNİS tebligatı", /MERNİS Tebligatı Oluştur/, { status: "IADE_GELDI", nextAction: "MERNIS_TEBLIGAT" }, /create-mernis$/],
  ])("borçlusu kayıtlı olmayan eski tebligat, %s: borçlu seçilir, ayrılmış borçlu da listelenir", async (_label, button, over, url) => {
    rows = [{ ...OLD, ...over }];
    debtors = [debtor("cd1"), debtor("cd2", { lifecycleStatus: "PASSIVE" })];
    const form = await open(button);
    const select = await screen.findByLabelText<HTMLSelectElement>(/^Borçlu \*/);
    expect([...select.options].map((option) => option.textContent)).toContain("Sentetik cd2 (pasif)");
    expect(api.getCaseDebtors).toHaveBeenCalledWith("c1", { includePassive: true });
    fireEvent.change(select, { target: { value: "cd1" } });
    fill(form);
    const result = [...form.querySelectorAll("select")].find((element) => element !== select);
    if (result) fireEvent.change(result, { target: { value: "TASINMIS" } });
    fireEvent.submit(form);
    expect((await sent()).caseDebtorId).toBe("cd1");
    expect(post.mock.calls[0][0]).toMatch(url);
  });

  it("borçlusu kayıtlı tebligatta sorulmaz; ilan yolu düğme ya da öneri diye yazılmaz (K5)", async () => {
    rows = [{ ...OLD, caseDebtorId: "cd1", nextAction: "ILANEN_TEBLIGAT" }];
    await open(/PTT Sonucu Gir/);
    expect(api.getCaseDebtors).not.toHaveBeenCalled();
    expect(screen.getByText("Tebligat yolunu avukat belirlesin")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[iİ]lanen tebligat/i);
  });
});

describe("sekmeli dosya ekranı", () => {
  it("yeni tebligatta ve eski tebligatın sonucunda borçlu seçtirir; ilan yolu önermez", async () => {
    vi.spyOn(api, "getTebligatsByCase").mockResolvedValue([OLD, { ...OLD, id: "t2", nextAction: "ILANEN_TEBLIGAT", status: "IADE_GELDI" }] as never);
    vi.spyOn(api, "getTebligatSummary").mockResolvedValue(null as never);
    const create = vi.spyOn(api, "createTebligat").mockResolvedValue({} as never);
    const record = vi.spyOn(api, "recordPttResult").mockResolvedValue({ message: "" } as never);
    render(<CasePanel caseId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Yeni Tebligat/ }));
    fireEvent.change(await screen.findByLabelText(/^Borçlu \*/), { target: { value: "cd2" } });
    const form = document.querySelector("form")!;
    fill(form);
    fireEvent.submit(form);
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ caseDebtorId: "cd2" })));
    expect(document.body.textContent).toContain("Tebligat yolunu avukat belirlesin");
    expect(document.body.textContent).not.toMatch(/[iİ]lanen tebligat/i);

    fireEvent.click(await screen.findByTitle("PTT Sonucu Gir"));
    fireEvent.change(await screen.findByLabelText(/^Borçlu \*/), { target: { value: "cd1" } });
    const result = document.querySelector("form")!;
    fireEvent.change(result.querySelector("select")!, { target: { value: "TASINMIS" } });
    fireEvent.submit(result);
    await waitFor(() => expect(record).toHaveBeenCalledWith("t1", expect.objectContaining({ caseDebtorId: "cd1" })));
  });
});
