import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { buildApiHttpError } from "../lib/api-error";
import { caseDebtorIdentityFields, createDebtorIdentityRef, formatCaseDebtorNotFoundError } from "../lib/debtor-identity-ref";
import { DebtorType, type CaseDebtor, type Debtor } from "../types/debtor";

/**
 * FINAL R04 8-A: dosya açma isteği, her borçlunun bilinen kimlik numarasını taşır. Borçlu seçildikten sonra kullanıcının kapsamından çıkmışsa
 * sunucu bağlamayı bu numarayla kabul eder; numara yoksa / eşleşmezse kullanıcı ne yapacağını bildiren bir ileti görür.
 */
const row = (debtor: Partial<Debtor>, extra: Partial<CaseDebtor> = {}) => ({ debtorId: "d1", debtor: { id: "d1", name: "Sentetik", ...debtor }, ...extra }) as CaseDebtor;

describe("caseDebtorIdentityFields", () => {
  it.each([
    [DebtorType.INDIVIDUAL, { tckn: "10000000146" }, "10000000146"],
    [DebtorType.COMPANY, { vkn: "1234567890" }, "1234567890"],
    [DebtorType.PUBLIC_INSTITUTION, { detsisNo: "24308110" }, "24308110"],
    [DebtorType.ESTATE, { deceasedTckn: "10000000146" }, "10000000146"],
  ])("%s: görünen borçlunun numarası isteğe girer, tür girmez", (type, debtor, identityNo) => {
    expect(caseDebtorIdentityFields(row({ type, ...debtor }))).toEqual({ identityNo });
  });

  it("numarasız borçluda alan yollanmaz", () => {
    expect(caseDebtorIdentityFields(row({ type: DebtorType.INDIVIDUAL }))).toEqual({});
  });

  it("kimlik başvurusunda numarayla birlikte tür de yollanır; başvuru kişisel veri taşımaz ve tekrarsızdır", () => {
    const [a, b] = [createDebtorIdentityRef(), createDebtorIdentityRef()];
    expect(a).toMatch(/^kimlik-ref:[a-z0-9-]+$/);
    expect(a).not.toBe(b);
    expect(caseDebtorIdentityFields(row({ type: DebtorType.ESTATE }, { debtorId: a, identityNo: "10000000146" }))).toEqual({ identityNo: "10000000146", debtorType: "ESTATE" });
  });

  it("sihirbaz gönderimi her borçlu için bu alanları kullanır ve 404 iletisini açıklar", () => {
    const page = fs.readFileSync(path.join(__dirname, "../app/(dashboard)/cases/new/page.tsx"), "utf8");
    expect(page).toContain("...caseDebtorIdentityFields(cd)");
    expect(page).toContain("formatCaseDebtorNotFoundError(err)");
  });
});

describe("formatCaseDebtorNotFoundError", () => {
  it("borçlu 404'ünde nedeni ve yapılacak işlemi söyler; başka hatada devreye girmez", () => {
    const text = formatCaseDebtorNotFoundError(buildApiHttpError({ message: "Borçlu bulunamadı" }, 404));
    expect(text).toContain("Dosya açılmadı");
    expect(text).toContain("kimlik numarasıyla yeniden ekleyin");
    expect(formatCaseDebtorNotFoundError(buildApiHttpError({ message: "Borçlu adresi bulunamadı" }, 404))).toBeNull();
    expect(formatCaseDebtorNotFoundError(buildApiHttpError({ message: "Borçlu bulunamadı" }, 500))).toBeNull();
  });
});
