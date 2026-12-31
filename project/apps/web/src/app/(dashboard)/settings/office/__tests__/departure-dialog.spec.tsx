import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { api } from "@/lib/api";
import { DepartureDialog } from "../departure-dialog";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const person = { cardType: "LAWYER", cardId: "old", label: "Deniz Test" } as const;
const recipient = { cardType: "LAWYER", cardId: "next" } as const;
const candidates = [person, { ...recipient, label: "Ece Test" }, { cardType: "STAFF", cardId: "next", label: "Ali Test" }] as const;
const onClose = vi.fn();
const onCompleted = vi.fn();
const props = { person, candidates, onClose, onCompleted };
const base = "/office-lifecycle/people/LAWYER/old/";
const fingerprint = "a".repeat(64);
const task = { kind: "TASK", id: "task1", stage: "OPEN", resolution: "TRANSFER" };
const legal = { kind: "LEGAL", id: "legal1", caseId: "case1", resolution: "TRANSFER" };
const operation = { kind: "OPERATION", id: "case1", caseId: "case1", resolution: "TRANSFER" };
type Row = { resolution: string; [key: string]: unknown };
function inventory(items: Row[] = [], changes: Record<string, unknown> = {}) {
  const count = (type: string) => items.filter(item => item.resolution === type).length;
  return {
    state: "FROZEN", receiptId: "receipt", accountActive: false, frozen: true, fingerprint, canAddToCase: true, items,
    counts: {
      total: items.length, transfer: count("TRANSFER"), separate: count("SEPARATE"), info: count("INFO"),
      noEligibleReviewer: items.filter(item => item.noEligibleReviewer).length,
    },
    ...changes,
  };
}
const active = inventory([task], { state: "ACTIVE", frozen: false, receiptId: null, accountActive: true });
const complete = inventory([], { state: "COMPLETED", frozen: false, receiptId: "done" });
const receipt = { transferred: 1, addedToCase: 0, warnings: [], unassigned: 0 };
const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const button = (name: string) => screen.findByRole("button", { name });
const click = async (name: string) => { const control = await button(name); await act(async () => { fireEvent.click(control); }); };
const choose = async (value = "LAWYER:next") => fireEvent.change(await screen.findByRole("combobox", { name: "Devralan" }), { target: { value } });
const send = async () => { await click("Seçimi incele"); await click("Devri onayla"); };
const show = (data: unknown) => { get.mockResolvedValue({ data }); return render(<DepartureDialog {...props} />); };
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Bürodan ayrılış", () => {
  it.each([403, 503])("keeps the last-manager rejection when the refresh fails (%s)", async status => {
    get.mockResolvedValueOnce({ data: active }).mockRejectedValue({ status });
    post.mockRejectedValue({ status: 409, body: { code: "LAST_ACTIVE_ADMIN" } });
    render(<DepartureDialog {...props} />);
    await click("Erişimi kapat");
    await click("Erişimi kapatmayı onayla");
    expect(await screen.findByRole("alert")).toHaveTextContent(/son etkin yöneticisinin/);
    expect(document.body).not.toHaveTextContent("Liste yenilendi");
    expect(document.body).toHaveTextContent(status === 403 ? /görüntüleme yetkiniz yok/ : /yüklenemedi/);
  });

  it("keeps an unavailable list distinct from an empty one", async () => {
    get.mockResolvedValue({ data: inventory([legal]) });
    render(<DepartureDialog {...props} candidates={[]} candidateWarning="Avukat listesini görme yetkiniz yok." />);
    await screen.findByRole("combobox");
    expect(document.body).toHaveTextContent("Avukat listesini görme yetkiniz yok.");
    expect(document.body).not.toHaveTextContent(/Listede uygun devralan yok/);
  });

  it("names the recipient and membership change at confirmation", async () => {
    show(inventory([legal]));
    await choose();
    fireEvent.click(screen.getByRole("checkbox"));
    await click("Seçimi incele");
    expect(await screen.findByRole("list", { name: "Devir özeti" })).toHaveTextContent("Ece Test · Avukat · Üyeliği yoksa dosyaya ekle");
  });

  it("does not send POA expiry recipients to escalation settings", async () => {
    show(inventory([{ kind: "OFFICE_RECIPIENT", id: "o1", channel: "POA_EXPIRY", resolution: "SEPARATE" }]));
    await screen.findByText(/Vekâlet süresi alıcılarını/);
    expect(screen.queryByRole("link", { name: /bildirim ayarlarında/ })).toBeNull();
  });

  it("warns about the last and future recipients before the freeze removes them, without showing work", async () => {
    const items = [
      task, legal, { kind: "INVITE", id: "hidden-invite", resolution: "SEPARATE" },
      { kind: "OFFICE_RECIPIENT", id: "o1", channel: "ESCALATION_MANAGER", lastRecipient: true, resolution: "SEPARATE" },
      { kind: "OFFICE_RECIPIENT", id: "o2", channel: "ESCALATION_FOUNDER", scheduled: true, resolution: "SEPARATE" },
    ];
    get.mockResolvedValueOnce({ data: inventory(items, {
      state: "ACTIVE", frozen: false, receiptId: null, accountActive: true,
    }) }).mockResolvedValue({ data: inventory([task]) });
    post.mockResolvedValue({ data: { state: "FROZEN", receiptId: "receipt" } });
    render(<DepartureDialog {...props} />);
    await button("Erişimi kapat");
    expect(document.body).toHaveTextContent(/son alıcı/i);
    expect(document.body).toHaveTextContent(/Kurucu · İleri tarihli/);
    expect(document.body).not.toHaveTextContent(/task1|case1|hidden-invite/);
    expect(screen.queryByRole("link", { name: /bildirim ayarlarında/ })).toBeNull();
    await click("Erişimi kapat");
    expect(document.body).toHaveTextContent(/son alıcı/i);
    await click("Erişimi kapatmayı onayla");
    await screen.findByRole("combobox", { name: "Devralan" });
    expect(document.body).not.toHaveTextContent(/son alıcı|İleri tarihli/i);
  });

  it("explains the task review conflict on transfer even for a task still open", async () => {
    post.mockRejectedValue({ status: 409, body: { code: "TASK_REVIEW_NO_ELIGIBLE_REVIEWER" } });
    show(inventory([task]));
    await choose(); await send();
    expect(await screen.findByText(/Uygun kontrolcü yok/)).toHaveTextContent(/yetkilerini/);
    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("combobox", { name: "Devralan" })).toHaveValue("");
  });

  it("opens outside transfer, confirms the selected card and freezes only once before showing the work", async () => {
    get.mockResolvedValueOnce({ data: active }).mockResolvedValue({ data: inventory([task]) });
    post.mockResolvedValue({ data: { state: "FROZEN", receiptId: "receipt" } });
    render(<DepartureDialog {...props} />);
    expect(await screen.findByRole("dialog", { name: "Bürodan ayrılış" })).toHaveTextContent(person.label);
    await waitFor(() => expect(get).toHaveBeenCalledWith(base + "open-work"));
    expect(screen.queryByText(/task1/)).not.toBeInTheDocument();
    await click("Erişimi kapat");
    expect(post).not.toHaveBeenCalled();
    const confirm = await button("Erişimi kapatmayı onayla");
    fireEvent.click(confirm); fireEvent.click(confirm);
    await screen.findByRole("combobox", { name: "Devralan" });
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "freeze-access", {});
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("mali yetki taşıyan kişinin hesabı kapatılamadığında neden sade Türkçe yazılır", async () => {
    get.mockResolvedValue({ data: active });
    post.mockRejectedValue({ status: 403, body: { code: "FINANCE_AUTHORITY_ACCOUNT_PROTECTED" } });
    render(<DepartureDialog {...props} />);
    await click("Erişimi kapat"); await click("Erişimi kapatmayı onayla");
    expect(await screen.findByText(/hesabını yalnız büronun mali yetki sahibi kapatabilir/)).toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it.each([403, 500])("keeps the independent freeze action when the list fails (%s) and never exposes error data", async status => {
    get.mockRejectedValue({ status, message: "PRIVATE", body: { items: [task] } });
    post.mockRejectedValue({ status: 403, message: "PRIVATE" });
    render(<DepartureDialog {...props} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(status === 403 ? /yetki/i : /yüklenemedi/);
    await click("Erişimi kapat"); await click("Erişimi kapatmayı onayla");
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(document.body).not.toHaveTextContent(/PRIVATE|task1|Erişim kapatıldı/);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("continues NO_ACCOUNT with an actual freeze receipt, without claiming that a login existed", async () => {
    get.mockResolvedValueOnce({ data: inventory([], { state: "NO_ACCOUNT", accountActive: null, receiptId: null, frozen: false }) })
      .mockResolvedValue({ data: inventory([], { state: "NO_ACCOUNT", accountActive: null }) });
    post.mockResolvedValue({ data: { state: "NO_ACCOUNT", receiptId: "receipt" } });
    render(<DepartureDialog {...props} />);
    await click("Ayrılışı başlat"); await click("Başlatmayı onayla");
    await button("Ayrılışı tamamla");
    expect(document.body).toHaveTextContent(/bağlı giriş hesabı yok/i);
    expect(document.body).not.toHaveTextContent(/Erişim kapatıldı/);
  });

  it("distinguishes a previously closed account from an actual departure receipt", async () => {
    show(inventory([], { state: "ACCOUNT_INACTIVE", receiptId: null, frozen: false }));
    await button("Ayrılışı başlat");
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).not.toBeInTheDocument();
  });

  it("resumes a frozen card, limits legal targets, sends a single typed choice, refreshes and warns on membership", async () => {
    get.mockResolvedValueOnce({ data: inventory([task, legal, operation]) }).mockResolvedValue({ data: inventory() });
    post.mockResolvedValue({ data: { ...receipt, transferred: 3, addedToCase: 1, warnings: ["Vekâletini kontrol edin"] } });
    render(<DepartureDialog {...props} />);
    const select = await screen.findByRole("combobox", { name: "Devralan" });
    expect(within(select).queryByText(/Ali Test|Deniz Test/)).toBeNull();
    expect(await button("Seçimi incele")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).toBeNull();
    await choose();
    const add = screen.getByRole("checkbox", { name: /dosyaya ekle/i });
    expect(add).not.toBeChecked();
    fireEvent.click(add);
    await send();
    await button("Ayrılışı tamamla");
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "transfer", {
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), fingerprint, target: recipient, addToCase: true,
    });
    expect(document.body).toHaveTextContent(/Vekâletini kontrol edin/);
  });

  it("leaves selection empty by default and sends only the chosen rows, with an explicit unassignment for tasks", async () => {
    get.mockResolvedValueOnce({ data: inventory([task, legal, operation], { canAddToCase: false }) })
      .mockResolvedValue({ data: inventory([operation]) });
    post.mockResolvedValue({ data: { ...receipt, transferred: 2, unassigned: 1 } });
    render(<DepartureDialog {...props} />);
    fireEvent.click(await screen.findByRole("radio", { name: "Kalem bazında" }));
    const fields = screen.getAllByRole("combobox");
    fireEvent.change(fields[0], { target: { value: "unassigned" } });
    fireEvent.change(fields[1], { target: { value: "LAWYER:next" } });
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith(base + "transfer", {
      fingerprint, requestId: expect.any(String), items: [
        { kind: "TASK", id: task.id, target: null }, { kind: "LEGAL", id: legal.id, target: recipient },
      ],
    }));
  });

  it("preserves the UUID on a retry and replaces it when the selection changes", async () => {
    post.mockRejectedValue({ status: 503 });
    show(inventory([task]));
    await choose(); await send(); await screen.findByRole("alert");
    await send(); await screen.findByRole("alert");
    await choose("STAFF:next"); await send(); await screen.findByRole("alert");
    const calls = post.mock.calls.map(([, payload]) => payload);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[2].requestId).not.toBe(calls[1].requestId);
    expect(calls[2].target).toEqual({ cardType: "STAFF", cardId: "next" });
  });

  it("refreshes on conflict, drops stale choices and requires a fresh decision", async () => {
    post.mockRejectedValue({ status: 409, body: { code: "OPEN_WORK_REMAINS", items: [{ id: "PRIVATE" }] } });
    get.mockResolvedValueOnce({ data: inventory([task]) }).mockResolvedValue({ data: inventory([operation]) });
    render(<DepartureDialog {...props} />);
    await choose(); await send();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("combobox", { name: "Devralan" })).toHaveValue("");
    expect(await button("Seçimi incele")).toBeDisabled();
    expect(document.body).not.toHaveTextContent(/PRIVATE|task1/);
    expect(document.body).toHaveTextContent(/yenilendi/);
  });

  it("removes the inventory after a permission change", async () => {
    post.mockRejectedValue({ status: 403, message: "PRIVATE" });
    show(inventory([task]));
    await choose(); await send();
    expect(await screen.findByRole("alert")).toHaveTextContent(/yetki/i);
    expect(document.body).not.toHaveTextContent(/PRIVATE|task1|Ece Test/);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("keeps separate actions and informational items out of transfers, with explicit routing and warnings", async () => {
    show(inventory([
      { ...task, stage: "AWAITING", noEligibleReviewer: true },
      { kind: "APPROVAL", id: "p1", resolution: "SEPARATE" },
      { kind: "OFFICE_RECIPIENT", id: "o1", channel: "TEAM_LEAD", lastRecipient: true, resolution: "SEPARATE" },
      { kind: "REJECTED_UNASSIGNED", id: "t2", resolution: "INFO" },
      { kind: "AUTO_SYSTEM", id: "t3", resolution: "INFO" },
    ]));
    expect(await screen.findByRole("link", { name: /Onay Kutusu/ })).toHaveAttribute("href", "/office-approvals");
    expect(screen.getByRole("link", { name: /iptal/i })).toHaveAttribute("href", "/tasks");
    expect(document.body).toHaveTextContent(/onaylar (aktarılmaz|devredilmez)/i);
    expect(document.body).toHaveTextContent(/son alıcı/i);
    expect(document.body).toHaveTextContent(/uygun kontrolcü/i);
    expect(document.body).toHaveTextContent(/yalnızca bilgi/i);
    fireEvent.click(screen.getByRole("radio", { name: "Kalem bazında" }));
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
  });

  it("does not enable writes on a passive or completed card", async () => {
    const view = show(inventory([], { state: "INACTIVE", frozen: false, receiptId: null }));
    await screen.findByText(/kart zaten pasif/i);
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).not.toBeInTheDocument();
    view.unmount();
    show(complete);
    await screen.findByText(/Ayrılış tamamlandı/);
    expect(post).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("reconciles a stale active card if completion was confirmed only after reopening", async () => {
    get.mockResolvedValue({ data: complete });
    render(<DepartureDialog {...props} activeAtOpen />);
    await screen.findByText(/Ayrılış tamamlandı/);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([409, 503])("refreshes the card list once after GET confirms an uncertain completion (%s)", async status => {
    get.mockResolvedValueOnce({ data: inventory() }).mockResolvedValue({ data: complete });
    post.mockRejectedValueOnce({ status });
    render(<DepartureDialog {...props} />);
    await click("Ayrılışı tamamla");
    await click("Ayrılışı onayla");
    if (status === 503) await click("Listeyi yenile");
    await screen.findByText(/Ayrılış tamamlandı/);
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "complete", {});
  });

  it("requires a verified completion before refreshing the outer list", async () => {
    post.mockResolvedValue({ data: complete });
    show(inventory());
    await click("Ayrılışı tamamla"); await click("Ayrılışı onayla");
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledExactlyOnceWith(base + "complete", {});
    expect(document.body).toHaveTextContent(/Ayrılış tamamlandı/);
  });

  it("never treats a malformed completion as success", async () => {
    post.mockResolvedValue({ data: { state: "COMPLETED", receiptId: "done", items: [task], counts: { transfer: 1 } } });
    show(inventory());
    await click("Ayrılışı tamamla"); await click("Ayrılışı onayla");
    await screen.findByRole("alert");
    expect(onCompleted).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent(/Ayrılış tamamlandı/);
  });

  it("does not invent empty work when rows are missing", async () => {
    show(inventory([task], { items: [] }));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).not.toBeInTheDocument();
  });

  it("does not claim approvals and invitations are resolved when the inventory is restricted", async () => {
    const restricted = ["APPROVAL", "INVITE"];
    post.mockResolvedValue({ data: { ...complete, restricted } });
    show(inventory([], { restricted }));
    await button("Ayrılışı tamamla");
    expect(document.body).toHaveTextContent(/Onay veya davet ayrıntıları/);
    await click("Ayrılışı tamamla"); await click("Ayrılışı onayla");
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
    expect(document.body).toHaveTextContent(/Onay veya davet ayrıntıları/);
    expect(document.body).not.toHaveTextContent(/tüm işler (tamamlandı|kapandı)/i);
  });

  it("does not expose a restricted invitation or approval ID even on an inconsistent response", async () => {
    show(inventory([{ kind: "INVITE", id: "PRIVATE", resolution: "SEPARATE" }], { restricted: ["INVITE"] }));
    await button("Ayrılışı tamamla");
    expect(document.body).not.toHaveTextContent("PRIVATE");
  });

  it("blocks a receipt mismatch and does not show the unverified inventory", async () => {
    get.mockResolvedValueOnce({ data: active }).mockResolvedValue({ data: inventory([task]) });
    post.mockResolvedValue({ data: { state: "FROZEN", receiptId: "different" } });
    render(<DepartureDialog {...props} />);
    await click("Erişimi kapat"); await click("Erişimi kapatmayı onayla");
    await screen.findByRole("alert");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.body).not.toHaveTextContent(/task1|Giriş erişimi kapalı/);
  });

  it("does not forget a confirmed deactivation when reading the new inventory fails", async () => {
    get.mockResolvedValueOnce({ data: active }).mockRejectedValue({ status: 500 });
    post.mockResolvedValue({ data: { state: "FROZEN", receiptId: "receipt" } });
    render(<DepartureDialog {...props} />);
    await click("Erişimi kapat"); await click("Erişimi kapatmayı onayla");
    await screen.findByRole("alert");
    expect(document.body).toHaveTextContent(/Erişim kapatma kaydı alındı/);
    expect(screen.queryByRole("button", { name: "Erişimi kapat" })).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("treats 409 during completion as fresh work and does not complete the card", async () => {
    get.mockResolvedValueOnce({ data: inventory() }).mockResolvedValue({ data: inventory([task]) });
    post.mockRejectedValue({ status: 409, body: { code: "OPEN_WORK_REMAINS" } });
    render(<DepartureDialog {...props} />);
    await click("Ayrılışı tamamla"); await click("Ayrılışı onayla");
    expect(await screen.findByRole("combobox")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).toBeNull();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("does not use a saved approval to submit on behalf of a different person", async () => {
    const view = show(inventory([task]));
    await choose(); await click("Seçimi incele");
    await button("Devri onayla");
    view.rerender(<DepartureDialog {...props} person={{ ...person, cardType: "STAFF", cardId: "a/b" }} />);
    expect(await screen.findByRole("combobox")).toHaveValue("");
    expect(get).toHaveBeenLastCalledWith("/office-lifecycle/people/STAFF/a%2Fb/open-work");
    expect(screen.queryByRole("button", { name: "Devri onayla" })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps permitted approvals visible when only one of the approval scopes is restricted", async () => {
    show(inventory([{ kind: "APPROVAL", id: "allowed1", resolution: "SEPARATE" }], { restricted: ["APPROVAL"] }));
    await button("Ayrılışı tamamla");
    expect(document.body).toHaveTextContent(/Onay veya davet ayrıntıları/);
    expect(document.body).toHaveTextContent("allowed1");
    expect(screen.getByRole("link", { name: "Onay Kutusu" })).toHaveAttribute("href", "/office-approvals");
  });

  it("warns about legal authority without granting case membership", async () => {
    show(inventory([legal], { canAddToCase: false }));
    await choose();
    expect(document.body).toHaveTextContent("Vekâletini kontrol edin");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("uses the existing UUID generator when randomUUID is unavailable and never posts without secure entropy", async () => {
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal("crypto", {});
    post.mockRejectedValue({ status: 503 });
    show(inventory([task]));
    await choose();
    await send();
    expect(await screen.findByRole("alert")).toHaveTextContent(/başlatılmadı/);
    expect(post).not.toHaveBeenCalled();
    vi.stubGlobal("crypto", { getRandomValues });
    await send();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].requestId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  });

  it("does not offer to freeze again after applying a transfer but failing to refresh", async () => {
    get.mockResolvedValueOnce({ data: inventory([task]) }).mockRejectedValue({ status: 500 });
    post.mockResolvedValue({ data: receipt });
    render(<DepartureDialog {...props} />);
    await choose(); await send();
    expect(await screen.findByRole("alert")).toHaveTextContent(/yüklenemedi/);
    expect(document.body).toHaveTextContent("Devir kaydı alındı");
    expect(screen.queryByRole("button", { name: "Erişimi kapat" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ayrılışı tamamla" })).not.toBeInTheDocument();
  });
});
