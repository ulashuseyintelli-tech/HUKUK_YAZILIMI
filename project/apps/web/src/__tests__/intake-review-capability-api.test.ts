import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F08 R03 PR-5 — lib/intake-api.ts personel yardımcıları.
 * Kimlikli istemci yalnız çağrı anında yüklenir; yanıtlar "açık değer yoksa yetki yok" kuralıyla okunur.
 */
const request = vi.fn();
vi.mock("@/lib/api/client", () => ({ apiClient: { request: (...args: unknown[]) => request(...args) } }));

import {
  bulkReviewIntakeFieldsExpecting,
  commonIntakeReviewStatus,
  getIntakeReviewCapability,
  isDuplicateAddressPromotion,
  readIntakeBulkResult,
  reviewIntakeFieldExpecting,
} from "@/lib/intake-api";

// Gövde süslü parantezli: beforeEach'in döndürdüğü işlev temizlik kancası sayılır; taklidin kendisi dönmemeli.
beforeEach(() => {
  request.mockReset();
});

describe("getIntakeReviewCapability", () => {
  it("yalnız çağıranın yetki ucunu okur (kimlik / gönderim parametresi yok)", async () => {
    request.mockResolvedValue({ canReview: true });
    await expect(getIntakeReviewCapability()).resolves.toEqual({ canReview: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/client-intake-review-capability");
  });

  it.each([{ canReview: false }, { canReview: "true" }, { canReview: 1 }, {}, null])("açık true dışındaki yanıt (%j) yetki vermez", async (body) => {
    request.mockResolvedValue(body);
    await expect(getIntakeReviewCapability()).resolves.toEqual({ canReview: false });
  });

  it("okuma hatası yutulmaz (ekran 'doğrulanamadı' diyebilsin)", async () => {
    request.mockRejectedValue(new Error("sentetik okuma hatası"));
    await expect(getIntakeReviewCapability()).rejects.toThrow("sentetik okuma hatası");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("readIntakeBulkResult", () => {
  it("uygulanan ve uygulanamayan alanı ayrı okur", () => {
    expect(readIntakeBulkResult({ bulkResult: { applied: 2, rejectedFields: [{ fieldId: "f3", reason: "PROMOTED" }, { bozuk: true }] } }))
      .toEqual({ applied: 2, rejected: [{ fieldId: "f3", reason: "PROMOTED" }] });
  });
  it.each([null, {}, { bulkResult: null }, { bulkResult: { applied: "2", rejectedFields: [] } }, { bulkResult: { applied: 1 } }])(
    "sayım yoksa / bozuksa (%j) sayım uydurmaz",
    (body) => expect(readIntakeBulkResult(body)).toBeNull(),
  );
});

describe("isDuplicateAddressPromotion", () => {
  it("yalnız DUPLICATE_ADDRESS sonucunu mükerrer sayar", () => {
    expect(isDuplicateAddressPromotion({ result: "DUPLICATE_ADDRESS" })).toBe(true);
    for (const body of [{ result: "PROMOTED" }, {}, null, undefined, "DUPLICATE_ADDRESS"]) expect(isDuplicateAddressPromotion(body)).toBe(false);
  });
});

describe("alan kararı — ekranın gördüğü durumla (§3.9)", () => {
  it("tek alan: karar ve beklenen durum sunucu DTO'sunun alan adlarıyla gider", async () => {
    request.mockResolvedValue({ id: "s1" });
    await expect(reviewIntakeFieldExpecting("f 1", "REJECT", "PENDING")).resolves.toEqual({ id: "s1" });
    expect(request).toHaveBeenCalledWith("/client-intake-fields/f%201/review", {
      method: "POST",
      body: JSON.stringify({ decision: "REJECT", expectedReviewStatus: "PENDING" }),
    });
  });

  it("toplu: ortak durum varsa gönderilir, yoksa alan hiç gönderilmez", async () => {
    request.mockResolvedValue({});
    await bulkReviewIntakeFieldsExpecting("s1", ["f1", "f2"], "APPROVE", "PENDING");
    await bulkReviewIntakeFieldsExpecting("s1", ["f1", "f2"], "APPROVE");
    expect(request).toHaveBeenNthCalledWith(1, "/client-intake-submissions/s1/fields/bulk-review", {
      method: "POST",
      body: JSON.stringify({ fieldIds: ["f1", "f2"], decision: "APPROVE", expectedReviewStatus: "PENDING" }),
    });
    expect(request).toHaveBeenNthCalledWith(2, "/client-intake-submissions/s1/fields/bulk-review", {
      method: "POST",
      body: JSON.stringify({ fieldIds: ["f1", "f2"], decision: "APPROVE" }),
    });
  });

  it("sunucu reddi (409 / 403) yutulmaz", async () => {
    request.mockRejectedValue(Object.assign(new Error("sentetik çakışma"), { status: 409 }));
    await expect(reviewIntakeFieldExpecting("f1", "APPROVE", "REJECTED")).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    [["PENDING", "PENDING"], "PENDING"],
    [["APPROVED"], "APPROVED"],
    [["PENDING", "APPROVED"], undefined],
    [["PENDING", undefined], undefined],
    [["BILINMEYEN"], undefined],
    [[], undefined],
  ])("ortak durum %j → %s", (statuses, expected) => {
    expect(commonIntakeReviewStatus(statuses as Array<string | undefined>)).toBe(expected);
  });
});
