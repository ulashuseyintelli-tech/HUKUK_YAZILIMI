import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createdTask } from "@/__tests__/manual-task-browser";
import { api } from "@/lib/api";
import { useManualTaskReceipt } from "../manual-task-receipt";

/**
 * Düz http adresi (güvenli olmayan bağlam): tarayıcı `navigator.locks`, `crypto.subtle` ve `crypto.randomUUID` vermez.
 * El ile görev açma burada da çalışır; sekmeler arası denetim yerel depodaki makbuzla yapılır.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), getTaskHistory: vi.fn() } }));
const actor = { tenantId: "t1", id: "u1" };
const slot = JSON.stringify(["pending-task", "t1", "u1", "list"]);
const draft = {};
const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Submit = ReturnType<typeof useManualTaskReceipt>["submit"];
type Post = Parameters<Submit>[2];

beforeEach(() => {
  vi.mocked(api.get).mockReset();
  Reflect.deleteProperty(navigator, "locks");
  const real = globalThis.crypto;
  vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => real.getRandomValues(bytes) });
});
afterEach(() => { vi.restoreAllMocks(); });

const hook = () => renderHook(() => useManualTaskReceipt(actor, "list", vi.fn(), draft));
function Form({ post }: { post: Post }) {
  const receipt = useManualTaskReceipt(actor, "list", vi.fn(), draft);
  return <>{receipt.notice}<button disabled={receipt.blocked} onClick={() => void receipt.submit(undefined, false, post)}>Gönder</button></>;
}
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

it("görev açılır; kimlik sunucunun türettiğiyle aynıdır, makbuz silinir", async () => {
  const { result } = hook();
  const post = vi.fn<Post>(async (manualAttempt, expected) => {
    expect(manualAttempt).toMatch(v4);
    expect(expected).toBe(createdTask({ manualAttempt, caseId: "ç1" }).id);
    // İstek çıkmadan önce makbuz kayıtlıdır; içinde form bilgisi yoktur.
    expect(Object.keys(JSON.parse(localStorage.getItem(slot)!)).sort()).toEqual(["attempt", "caseId", "review", "sentAt"]);
    return { id: expected };
  });
  let saved: boolean | undefined;
  await act(async () => { saved = await result.current.submit("ç1", false, post); });
  expect(saved).toBe(true);
  expect(localStorage.length).toBe(0);
  expect(result.current.notice).toBeNull();
});

it("iki yüzeyden aynı anda gönderimde yalnız biri çıkar", async () => {
  const a = hook(), b = hook();
  const post = vi.fn<Post>(async (_attempt, id) => ({ id }));
  await act(async () => { await Promise.all([a, b].map(h => h.result.current.submit(undefined, false, post))); });
  expect(post).toHaveBeenCalledTimes(1);
});

it("sonuç belirsizse yinelenmez; görev yoksa kullanıcı bırakıp yeniden gönderebilir", async () => {
  const post = vi.fn<Post>().mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<Form post={post} />);
  fireEvent.click(button("Gönder"));
  vi.mocked(api.get).mockRejectedValue({ status: 404 });
  fireEvent.click(await screen.findByText("Sonucu kontrol et"));
  fireEvent.click(await screen.findByText("Gönderimi bırak"));
  await waitFor(() => expect(button("Gönder").disabled).toBe(false));
  expect(post).toHaveBeenCalledTimes(1);
  expect(localStorage.length).toBe(0);
});

it("başka sekmenin gönderimi sürerken makbuz bırakılamaz; süre dolunca bırakılır", async () => {
  const receipt = { attempt: "dd48045a-b9f0-413e-8111-c080e69c05ea", caseId: null, review: false };
  localStorage.setItem(slot, JSON.stringify({ ...receipt, sentAt: Date.now() }));
  vi.mocked(api.get).mockRejectedValue({ status: 404 });
  render(<Form post={vi.fn<Post>()} />);
  fireEvent.click(await screen.findByText("Sonucu kontrol et"));
  fireEvent.click(await screen.findByText("Gönderimi bırak"));
  await waitFor(() => expect(screen.queryByText("Gönderimi bırak")).toBeNull());
  expect(localStorage.length).toBe(1);
  expect(api.get).toHaveBeenCalledTimes(1);

  const later = Date.now() + 16_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  fireEvent.click(screen.getByText("Sonucu kontrol et"));
  fireEvent.click(await screen.findByText("Gönderimi bırak"));
  await waitFor(() => expect(localStorage.length).toBe(0));
});

it("izin teyidi beklenirken makbuz bırakıldıysa ikinci istek çıkmaz", async () => {
  const { result } = hook();
  const second = vi.fn();
  await act(async () => {
    await expect(result.current.submit(undefined, false, async (_attempt, id, renew) => {
      localStorage.removeItem(slot);
      renew();
      second();
      return { id };
    })).rejects.toMatchObject({ body: { message: expect.stringContaining("başka sekmede bırakıldı") } });
  });
  expect(second).not.toHaveBeenCalled();
  expect(result.current.blocked).toBe(false);
});

it.each([
  ["izin teyidi", { status: 409, body: { code: "ON_LEAVE_CONFIRMATION_REQUIRED" } }, false],
  ["gün değişimi", { status: 409, body: { message: "Atama günü değişti." } }, false],
  ["kayıtlı deneme", { status: 409, body: { code: "TASK_MANUAL_ATTEMPT_RECORDED", message: "Kayıtlı" } }, true],
  ["gövdesiz 409", { status: 409 }, true],
])("409 %s: makbuz kalır=%s", async (_name, error, kept) => {
  const { result } = hook();
  let thrown: unknown;
  await act(async () => { await result.current.submit(undefined, false, async () => { throw error; }).catch(e => { thrown = e; }); });
  expect(thrown).toBe(kept ? undefined : error);
  expect(localStorage.length).toBe(kept ? 1 : 0);
  expect(result.current.blocked).toBe(kept);
});

it.each(["okunamıyorsa", "yazılamıyorsa"])("yerel depo %s istek çıkmaz ve neden yazılır", async mode => {
  vi.spyOn(Storage.prototype, mode === "okunamıyorsa" ? "getItem" : "setItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
  const post = vi.fn<Post>();
  render(<Form post={post} />);
  if (mode === "yazılamıyorsa") fireEvent.click(button("Gönder"));
  expect((await screen.findByRole("alert")).textContent).toBe("Güvenli gönderim kullanılamıyor.");
  expect(button("Gönder").disabled).toBe(true);
  expect(post).not.toHaveBeenCalled();
});
