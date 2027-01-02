import { describe, expect, it } from "vitest";
import { getApprovalSummary } from "@/components/office-approval/summary/registry";

const NIYET = {
  version: "CHECK_PRESENTMENT_DAY_V1", caseId: "c1", instrumentId: "i1", serialNo: "SNT-1", reason: "Sentetik gerekçe",
  before: { presentmentDate: "2026-01-10", sourceReference: null }, after: { presentmentDate: "2026-01-20", sourceReference: "Sentetik şerh" },
};
const ozet = (intent: unknown) => getApprovalSummary("CLAIM_ITEM_HIGH_IMPACT_CHANGE", intent);

describe("onay özeti — çek ibraz günü değişikliği (S32)", () => {
  it("onaylayan eski ve yeni günü, dayanakları ve gerekçeyi görür", () => {
    const result = ozet(NIYET);
    expect(result.kind).toBe("summary");
    expect(result.fields.map((f) => [f.label, f.value])).toEqual([
      ["İşlem", "Çekin ibraz günü değişikliği"], ["Çek no", "SNT-1"], ["İbraz günü", "10.01.2026 → 20.01.2026"],
      ["Kayıtlı dayanak", "Yazılmamış"], ["Yeni dayanak", "Sentetik şerh"], ["Gerekçe", "Sentetik gerekçe"],
    ]);
    expect((result as { impactNotes?: string[] }).impactNotes?.[0]).toContain("Onaylanınca yeni gün");
  });

  it.each([{ ...NIYET, reason: "" }, { ...NIYET, before: undefined }, { ...NIYET, after: { presentmentDate: "bozuk", sourceReference: "x" } }])("eksik içerik yarım özet üretmez", (intent) => {
    expect(ozet(intent)).toMatchObject({ kind: "unsafe", fields: [] });
  });
});
