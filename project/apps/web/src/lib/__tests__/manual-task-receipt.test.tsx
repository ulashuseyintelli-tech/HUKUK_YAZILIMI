import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createdTask } from "@/__tests__/manual-task-browser";
import { api } from "@/lib/api";
import { useManualTaskReceipt } from "../manual-task-receipt";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), getTaskHistory: vi.fn() } }));
const actor = { tenantId: "t1", id: "u1" };
const useReceipt = (surface: string) => useManualTaskReceipt(actor, surface, vi.fn(), null);
const key = (surface: string) => JSON.stringify(["pending-task", "t1", "u1", surface]);

it("eşzamanlı liste ve dosya aynı kilidi kullanır, 404 sonrasında tekrar yazmaz", async () => {
  const held = new Set<string>();
  const request = vi.fn(async (name: string, _: unknown, run: (lock: object | null) => Promise<boolean>) => {
    if (held.has(name)) return run(null);
    held.add(name);
    try { return await run({}); } finally { held.delete(name); }
  });
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
  const list = renderHook(() => useReceipt("list"));
  const modal = renderHook(() => useReceipt("case:c1"));
  const post = vi.fn(async (_attempt: string, _expected: string) => { throw { status: 404 }; });
  await act(async () => {
    await Promise.all([list, modal].map(h => h.result.current.submit("c1", false, post)));
  });
  expect(request.mock.calls.map(call => call[0])).toEqual([key("list"), key("list")]);
  expect(post).toHaveBeenCalledTimes(1);
  const [manualAttempt, expected] = post.mock.calls[0];
  expect(expected).toBe(createdTask({ manualAttempt, caseId: "c1" }).id);
  const saved = localStorage.getItem(key("list"));
  expect(saved).toContain(manualAttempt);
  const reload = renderHook(() => useReceipt("case:c1"));
  expect(reload.result.current.blocked).toBe(true);
  await act(async () => { await reload.result.current.submit("c1", false, post); });
  expect(post).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(key("list"))).toBe(saved);
});

it("eski dosya makbuzunu listeden okur, doğrulanamayan 404 yanıtında korur", async () => {
  const saved = JSON.stringify({ attempt: crypto.randomUUID(), caseId: "c1", review: false });
  localStorage.setItem(key("case:c1"), saved);
  vi.mocked(api.get).mockRejectedValueOnce({ status: 404 });
  function List() { return useReceipt("list").notice; }
  render(<List />);
  const check = screen.getByRole("button", { name: "Sonucu kontrol et" }) as HTMLButtonElement;
  fireEvent.click(check);
  await waitFor(() => expect(check.disabled).toBe(false));
  expect(api.get).toHaveBeenCalledOnce();
  expect(localStorage.getItem(key("case:c1"))).toBe(saved);
  expect(localStorage.length).toBe(1);
});

function enableFinishLock() {
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_key: string, options: unknown, run?: (lock: object) => unknown) =>
      typeof options === "function" ? options({}) : run?.({}),
  } });
}

it("diğer sekmenin kaldırdığı makbuzu kapatmak taslağı silmez", async () => {
  enableFinishLock();
  const done = vi.fn();
  function List() { return useManualTaskReceipt(actor, "list", done, null).notice; }
  render(<List />);
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: key("list"), newValue: null })); });
  fireEvent.click(screen.getByRole("button", { name: "Kapat" }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(done).not.toHaveBeenCalled();
});

it.each(["aynı", "düzenlenmiş", "başka yüzey"])("Tamam yalnız gönderen taslağı kapatır (%s)", async mode => {
  enableFinishLock();
  const done = vi.fn();
  const draft = {};
  function Form({ value }: { value: object }) {
    const receipt = useManualTaskReceipt(actor, "list", done, value);
    return <>{receipt.notice}<button onClick={() => void receipt.submit("c1", false, async () => {
      throw new Error("timeout");
    })}>Gönder</button></>;
  }
  if (mode === "başka yüzey") {
    localStorage.setItem(key("case:c1"), JSON.stringify({ attempt: crypto.randomUUID(), caseId: "c1", review: false }));
  }
  const view = render(<Form value={draft} />);
  if (mode !== "başka yüzey") fireEvent.click(screen.getByText("Gönder"));
  const check = await screen.findByText("Sonucu kontrol et");
  if (mode === "düzenlenmiş") view.rerender(<Form value={{}} />);
  vi.mocked(api.get).mockImplementationOnce(async url => ({
    data: { id: String(url).split("/").pop(), title: "Test", status: "PENDING", reviewRequired: false,
      caseId: "c1", case: { id: "c1" }, tenantId: actor.tenantId, createdById: actor.id },
  }) as never);
  vi.mocked(api.getTaskHistory).mockResolvedValueOnce({
    data: [{ id: "event", eventType: "CREATED", correlationId: "corr", fromValue: null,
      toValue: "PENDING", kind: "HISTORY", actorType: "USER", actorUserId: actor.id, authoritySource: "CREATOR" }],
    meta: { page: 1, limit: 20, total: 1, totalPages: 1, coverage: { creationRecorded: true } },
  } as never);
  fireEvent.click(check);
  fireEvent.click(await screen.findByText("Tamam"));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(localStorage.length).toBe(0);
  expect(done).toHaveBeenCalledTimes(mode === "aynı" ? 1 : 0);
});

it.each([
  ["uyarı varsa yazar", { code: "ASSIGNEE_CANNOT_VIEW_CASE", message: "Bu kişi dosyayı göremiyor; görevi tamamlayamaz." }],
  ["uyarı yoksa yazmaz", undefined],
])("Y-80: bağlantı koptuktan sonra doğrulanan görevde %s", async (_name, assigneeWarning) => {
  enableFinishLock();
  localStorage.setItem(key("list"), JSON.stringify({ attempt: crypto.randomUUID(), caseId: "c1", review: false }));
  vi.mocked(api.get).mockImplementationOnce(async url => ({
    data: { id: String(url).split("/").pop(), title: "Test", status: "PENDING", reviewRequired: false,
      caseId: "c1", case: { id: "c1" }, tenantId: actor.tenantId, createdById: actor.id, ...(assigneeWarning ? { assigneeWarning } : {}) },
  }) as never);
  vi.mocked(api.getTaskHistory).mockResolvedValueOnce({
    data: [{ id: "event", eventType: "CREATED", correlationId: "corr", fromValue: null,
      toValue: "PENDING", kind: "HISTORY", actorType: "USER", actorUserId: actor.id, authoritySource: "CREATOR" }],
    meta: { page: 1, limit: 20, total: 1, totalPages: 1, coverage: { creationRecorded: true } },
  } as never);
  function List() { return useReceipt("list").notice; }
  render(<List />);
  fireEvent.click(await screen.findByText("Sonucu kontrol et"));
  const status = await screen.findByRole("status");
  expect(status.textContent).toContain("Görev kaydedildi.");
  if (assigneeWarning) expect(status.textContent).toContain(assigneeWarning.message);
  else expect(status.textContent).not.toContain("göremiyor");
});
