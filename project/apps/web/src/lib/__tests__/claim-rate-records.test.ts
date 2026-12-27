import { describe, expect, it } from "vitest";
import { decimalInput, parseRateRows, scheduleSegments, type ClaimRateRow, type RateRowForm } from "@/lib/claim-rate-records";

const form = (ek: Partial<RateRowForm> = {}): RateRowForm => ({ kind: "AKDI", validFrom: "2026-01-01", validTo: "2026-01-31", annualRatePercent: "40", sourceReference: "Sentetik sözleşme m.1", ...ek });
const hata = (rows: RateRowForm[], currency = "TRY") => (parseRateRows(rows, currency) as { error?: string }).error;
const satir = (kind: ClaimRateRow["kind"], validFrom: string, validTo: string | null, annualRatePercent: number): ClaimRateRow => ({ kind, validFrom, validTo, annualRatePercent, sourceReference: "Sentetik" });

describe("oran satırı denetimi", () => {
  it("virgüllü ve noktalı oran okunur; binlik ayraçlı, boş ve sıfır oran okunmaz", () => {
    expect([decimalInput("40,5"), decimalInput("40.5")]).toEqual([40.5, 40.5]);
    expect(["1.000,5", "", "0", "-3", "abc"].map(decimalInput)).toEqual([null, null, null, null, null]);
  });
  it("çakışan dönem, ters dönem, TL alacakta banka yazısı ve kaynaksız satır reddedilir", () => {
    expect(hata([form(), form({ validFrom: "2026-01-31", validTo: "" })])).toMatch(/çakışıyor/);
    expect(hata([form({ validTo: "" }), form({ validFrom: "2026-05-01", validTo: "" })])).toMatch(/çakışıyor/);
    expect(hata([form({ validTo: "2025-12-31" })])).toMatch(/önce olamaz/);
    expect(hata([form({ kind: "DOVIZ_BANKA" })])).toMatch(/oran türünü/);
    expect(hata([form({ sourceReference: " a " })])).toMatch(/kaynağı/);
    expect(hata([form(), form({ kind: "TEMERRUT" })])).toBeUndefined();
  });
});

describe("çizelgenin güne düşen oranı", () => {
  it("temerrüt satırı önce gelir, son gün dahildir; oransız gün komşu oranla doldurulmaz", () => {
    const rows = [satir("AKDI", "2026-01-01", "2026-01-31", 40), satir("TEMERRUT", "2026-01-11", "2026-01-20", 60)];
    const { pieces, gaps } = scheduleSegments(rows, "2025-12-31", "2026-02-03");
    expect(pieces.map((p) => [p.from, p.to, p.row.annualRatePercent])).toEqual([
      ["2026-01-01", "2026-01-11", 40], ["2026-01-11", "2026-01-21", 60], ["2026-01-21", "2026-02-01", 40],
    ]);
    expect(gaps).toEqual([{ from: "2025-12-31", to: "2025-12-31" }, { from: "2026-02-01", to: "2026-02-02" }]);
  });
});
