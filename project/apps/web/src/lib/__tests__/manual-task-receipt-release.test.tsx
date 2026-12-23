import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { createdTask } from "@/__tests__/manual-task-browser";
import { api } from "@/lib/api";
import { useManualTaskReceipt } from "../manual-task-receipt";

/**
 * El ile görev gönderimi sonuçsuz kaldığında (401, 500, ağ kesintisi, zaman aşımı) makbuz yeni gönderimi kapatır.
 * Görev hiç oluşmadıysa kullanıcı bu kilitten ekrandan çıkabilmelidir. Çıkış yalnız sunucu "görev yok" (404)
 * dedikten ya da görevin zaten oluştuğu görüldükten sonra, ayrı bir düğmeyle açılır.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), getTaskHistory: vi.fn() } }));
const actor = { tenantId: "t1", id: "u1" };
const slot = JSON.stringify(["pending-task", "t1", "u1", "list"]);
const draft = {};
let lockFree = true;

beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.getTaskHistory).mockReset();
  lockFree = true;
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: async (_key: string, options: unknown, run?: (lock: object | null) => unknown) =>
      typeof options === "function" ? options({}) : run?.(lockFree ? {} : null),
  } });
});

type Post = (attempt: string, expected: string) => Promise<{ id: string }>;
function Form({ post, done = () => {}, surface = "list", caseId }: { post: Post; done?: () => void; surface?: string; caseId?: string }) {
  const receipt = useManualTaskReceipt(actor, surface, done, draft);
  return <>{receipt.notice}<button disabled={receipt.blocked} onClick={() => void receipt.submit(caseId, false, post)}>Gönder</button></>;
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const release = () => screen.queryByRole("button", { name: "Gönderimi bırak" });
async function failThenCheck(error: unknown, read: unknown) {
  const post = vi.fn<Post>().mockRejectedValueOnce(error);
  const done = vi.fn();
  render(<Form post={post} done={done} />);
  fireEvent.click(button("Gönder"));
  await screen.findByText("Sonucu kontrol et");
  expect(button("Gönder").disabled).toBe(true);
  expect(release()).toBeNull();
  vi.mocked(api.get).mockRejectedValue(read);
  fireEvent.click(button("Sonucu kontrol et"));
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(button("Sonucu kontrol et").disabled).toBe(false));
  return { post, done };
}

it.each([
  ["401", { status: 401 }],
  ["500", { status: 500 }],
  ["ağ kesintisi", new TypeError("Failed to fetch")],
  ["zaman aşımı", new DOMException("timeout", "TimeoutError")],
])("%s sonrası görev yoksa (404) kullanıcı gönderimi bırakır ve yeni görev gönderebilir", async (_name, error) => {
  const { post, done } = await failThenCheck(error, { status: 404 });
  expect(screen.getByRole("alert").textContent).toContain("Görev kaydı bulunamadı");
  expect(localStorage.getItem(slot)).not.toBeNull();
  fireEvent.click(release()!);
  await waitFor(() => expect(button("Gönder").disabled).toBe(false));
  expect(localStorage.length).toBe(0);
  expect(screen.queryByRole("alert")).toBeNull();
  // Taslak kapanmaz: kullanıcı aynı metni yeniden gönderebilir. Yeni gönderim yeni kimlik taşır.
  expect(done).not.toHaveBeenCalled();
  post.mockImplementationOnce(async manualAttempt => createdTask({ manualAttempt }));
  fireEvent.click(button("Gönder"));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(post.mock.calls[1][0]).not.toBe(post.mock.calls[0][0]);
  await waitFor(() => expect(localStorage.length).toBe(0));
});

it.each([
  ["401", { status: 401 }],
  ["403", { status: 403 }],
  ["500", { status: 500 }],
  ["ağ kesintisi", new TypeError("Failed to fetch")],
])("kontrol %s ile sonuçsuz kalırsa bırakma düğmesi açılmaz, kilit sürer", async (_name, read) => {
  await failThenCheck({ status: 500 }, read);
  expect(release()).toBeNull();
  expect(button("Gönder").disabled).toBe(true);
  expect(localStorage.length).toBe(1);
});

it("bırakırken görev artık varsa makbuz silinmez, yeni gönderim açılmaz", async () => {
  await failThenCheck({ status: 500 }, { status: 404 });
  vi.mocked(api.get).mockImplementation(async url => ({
    data: { id: String(url).split("/").pop(), title: "Geç yazılan", tenantId: "t1", createdById: "u1", caseId: null,
      reviewRequired: false, status: "PENDING" },
  }) as never);
  vi.mocked(api.getTaskHistory).mockResolvedValue({
    data: [{ id: "event", eventType: "CREATED", correlationId: "corr", fromValue: null, toValue: "PENDING",
      kind: "HISTORY", actorType: "USER", actorUserId: "u1", authoritySource: "CREATOR" }],
    meta: { page: 1, limit: 20, total: 1, totalPages: 1, coverage: { creationRecorded: true } },
  } as never);
  fireEvent.click(release()!);
  expect(await screen.findByText("Tamam")).toBeTruthy();
  expect(localStorage.length).toBe(1);
  expect(button("Gönder").disabled).toBe(true);
});

it("bırakırken ikinci okuma sonuçsuz kalırsa makbuz silinmez", async () => {
  await failThenCheck({ status: 500 }, { status: 404 });
  vi.mocked(api.get).mockRejectedValue({ status: 500 });
  fireEvent.click(release()!);
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(release()).toBeNull());
  expect(localStorage.length).toBe(1);
  expect(button("Gönder").disabled).toBe(true);
});

it("başka sekme göndermeyi sürdürürken bırakma makbuzu silmez", async () => {
  await failThenCheck({ status: 500 }, { status: 404 });
  lockFree = false;
  fireEvent.click(release()!);
  await waitFor(() => expect(release()).toBeNull());
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(localStorage.length).toBe(1);
});

it("görev oluşmuş ama sonradan değişmişse makbuz kapatılır; gönderen taslak yinelenmez", async () => {
  const { done } = await failThenCheck({ status: 500 }, { status: 500 });
  vi.mocked(api.get).mockImplementation(async url => ({
    data: { id: String(url).split("/").pop(), title: "Değişen", tenantId: "t1", createdById: "u1", caseId: "c9",
      case: { id: "c9" }, reviewRequired: true, status: "PENDING" },
  }) as never);
  fireEvent.click(button("Sonucu kontrol et"));
  expect((await screen.findByRole("status")).textContent).toContain("Görev kayıtlı, ancak sonradan değişmiş");
  expect(release()).toBeNull();
  fireEvent.click(button("Tamam"));
  await waitFor(() => expect(localStorage.length).toBe(0));
  expect(done).toHaveBeenCalledTimes(1);
});

it("kalan makbuz sayfa yeniden açılınca da bırakılabilir ve başka dosyada gönderim açılır", async () => {
  localStorage.setItem(slot, JSON.stringify({ attempt: crypto.randomUUID(), caseId: "c1", review: false }));
  vi.mocked(api.get).mockRejectedValue({ status: 404 });
  const { unmount } = render(<Form post={vi.fn<Post>()} />);
  fireEvent.click(await screen.findByText("Sonucu kontrol et"));
  fireEvent.click(await screen.findByText("Gönderimi bırak"));
  await waitFor(() => expect(localStorage.length).toBe(0));
  unmount();
  const other = renderHook(() => useManualTaskReceipt(actor, "case:c2", () => {}, null));
  expect(other.result.current.blocked).toBe(false);
});
