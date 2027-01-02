import { describe, expect, it } from "vitest";
import { buildCreateCaseDuesPayload } from "@/lib/case-due-payload";
import { instrumentCommissionDue, requestedInstrumentCommission } from "@/lib/instrument-commission";

const cek = { kalemTuru: "CEK", bakiyeTutar: 777.43, vadeTarihi: "2026-01-15", kambiyoKomisyonu: true };

describe("kambiyo komisyonu (S25)", () => {
  it("yalnız istenirse ve çek / senette; bedelin binde üçü kuruşa yuvarlanır", () => {
    expect(requestedInstrumentCommission(cek)).toBe(2.33);
    expect(requestedInstrumentCommission({ ...cek, kambiyoKomisyonu: false })).toBe(0);
    expect(requestedInstrumentCommission({ ...cek, kalemTuru: "FATURA" })).toBe(0);
    expect(requestedInstrumentCommission({ ...cek, bakiyeTutar: 0 })).toBe(0);
  });

  it("dosyaya ayrı kalem olarak dayanağıyla gider; istenmemişse kalem yoktur", () => {
    const due = instrumentCommissionDue({ ...cek, kalemTuru: "SENET" }, "2026-02-01")!;
    expect(buildCreateCaseDuesPayload([due as never])[0]).toMatchObject({ type: "KOMISYON", description: "Senet komisyonu", amount: 2.33, dueDate: "2026-01-15", commissionBasis: "KAMBIYO_SENEDI" });
    expect(instrumentCommissionDue({ ...cek, kambiyoKomisyonu: undefined }, "2026-02-01")).toBeNull();
  });
});
