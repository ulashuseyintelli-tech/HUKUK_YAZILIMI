"use client";

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, type CaseCollateral, type CollateralType, type MortgageDeedNature, type PledgeOwnerStatus } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

const TYPES: Record<CollateralType, string> = {
  IPOTEK: "İpotek (taşınmaz)",
  TASIT_REHNI: "Taşıt rehni",
  TICARI_REHIN: "Ticari işletme rehni",
  ALACAK_REHNI: "Alacak rehni",
  MENKUL_REHIN: "Taşınır rehni",
  DIGER: "Diğer (belge üretilmez)",
};
const NATURES: Record<MortgageDeedNature, string> = {
  KAYITSIZ_SARTSIZ_IKRAR: "Kayıtsız şartsız para borcu ikrarı içeriyor: icra emri (İİK m. 149)",
  KREDI_HESAP_OZETI: "Kredi ipoteği, hesap özeti ya da ihtar noterden tebliğ edildi: icra emri (İİK m. 150/ı)",
  DIGER: "Kayıtsız şartsız ikrar içermiyor: ödeme emri (İİK m. 149/b)",
};
const OWNERS: Record<PledgeOwnerStatus, string> = {
  BORCLU: "Borçlu",
  UCUNCU_KISI_REHIN_VERDI: "Rehni veren üçüncü kişi",
  MULKIYET_UCUNCU_KISIYE_GECTI: "Mülkiyet sonradan üçüncü kişiye geçti",
};

const FIELDS = [
  "description", "tapuInfo", "vehiclePlate", "registrationDate", "registrationNo", "registrationOffice", "mortgageDeedNature", "accountStatementServedAt",
  "ownerStatus", "ownerName", "ownerAddress", "subsequentCreditor", "subsequentAddress",
] as const;
type Form = Record<(typeof FIELDS)[number], string> & { collateralType: CollateralType };
const DAY_FIELDS: readonly string[] = ["registrationDate", "accountStatementServedAt"];
const toForm = (row?: CaseCollateral): Form =>
  ({
    collateralType: row?.collateralType ?? "IPOTEK",
    ...Object.fromEntries(FIELDS.map((key) => [key, DAY_FIELDS.includes(key) ? String(row?.[key] ?? "").slice(0, 10) : String(row?.[key] ?? "")])),
  }) as Form;
const dayText = (value: string) => value.slice(0, 10).split("-").reverse().join(".");

const INPUT = "mt-0.5 w-full rounded border px-2 py-1 text-[11px]";
function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`block text-gray-600 ${wide ? "sm:col-span-2" : ""}`}>
      {label}
      {children}
    </label>
  );
}

/**
 * Dosya sayfasında rehin ve ipotek bilgisi (S45-A): rehnedilen, akit tablosunun niteliği, malik ve sonra gelen rehin hakkı sahibi.
 * Kapalı gelir; bilgi bölüm açılınca okunur. Eksik bilgide takip talebi, ödeme emri ve icra emri üretilmez.
 */
export function CasePledgeCard({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [caseId]);
  return (
    <div className="mb-2 rounded border bg-white p-2 text-[11px]">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center justify-between gap-2">
        <span className="font-semibold text-gray-700">Rehin ve ipotek bilgisi</span>
        <span className="text-[10px] text-blue-600">{open ? "Gizle" : "Göster"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <p className="text-gray-600">Yalnız rehnin paraya çevrilmesi yoluyla takipte kullanılır. İpotekte ödeme emri mi icra emri mi gönderileceği akit tablosunun niteliğinden belirlenir.</p>
          <PledgeRecords key={caseId} caseId={caseId} />
        </div>
      )}
    </div>
  );
}

function PledgeRecords({ caseId }: { caseId: string }) {
  const [rows, setRows] = useState<CaseCollateral[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Düzenlenen kaydın kimliği; yeni kayıtta "yeni", form kapalıyken null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(toForm());
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await api.getCollateralsByCase(caseId));
    } catch (err) {
      setRows(null);
      setError(toActionErrorMessage(err, "Rehin bilgisi alınamadı"));
    }
  }, [caseId]);
  useEffect(() => {
    void load();
  }, [load]);

  const set = (key: keyof Form) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value }) as Form);
  const edit = (row?: CaseCollateral) => {
    setForm(toForm(row));
    setError(null);
    setEditing(row?.id ?? "yeni");
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const isMortgage = form.collateralType === "IPOTEK";
    const thirdParty = form.ownerStatus !== "BORCLU";
    const data = {
      ...form,
      tapuInfo: isMortgage ? form.tapuInfo : "",
      vehiclePlate: form.collateralType === "TASIT_REHNI" ? form.vehiclePlate : "",
      mortgageDeedNature: isMortgage ? form.mortgageDeedNature : "",
      accountStatementServedAt: isMortgage && form.mortgageDeedNature === "KREDI_HESAP_OZETI" ? form.accountStatementServedAt : "",
      ownerName: thirdParty ? form.ownerName : "",
      ownerAddress: thirdParty ? form.ownerAddress : "",
    };
    try {
      if (editing === "yeni") await api.createPledge(caseId, data);
      else await api.updatePledge(editing!, data);
      setEditing(null);
      await load();
    } catch (err) {
      setError(toActionErrorMessage(err, "Rehin bilgisi kaydedilemedi"));
    } finally {
      setSaving(false);
    }
  };

  if (!rows) {
    return error ? (
      <div role="alert" className="rounded border border-red-200 bg-red-50 p-2 text-red-700">
        {error}
        <button type="button" onClick={() => void load()} className="ml-2 underline">Tekrar dene</button>
      </div>
    ) : (
      <p className="text-gray-500">Yükleniyor…</p>
    );
  }

  const isMortgage = form.collateralType === "IPOTEK";
  const thirdParty = form.ownerStatus !== "" && form.ownerStatus !== "BORCLU";
  return (
    <div className="space-y-2">
      {error && <div role="alert" className="rounded border border-red-200 bg-red-50 p-2 text-red-700">{error}</div>}
      {rows.length === 0 && editing === null && <p className="text-gray-500">Kayıtlı rehin ya da ipotek yok.</p>}
      {editing === null &&
        rows.map((row) => (
          <div key={row.id} className="rounded border p-2">
            <div className="flex items-start justify-between gap-2">
              <span className="font-medium text-gray-700">{TYPES[row.collateralType] ?? row.collateralType}: {row.description}</span>
              <button type="button" onClick={() => edit(row)} className="text-blue-600">Düzenle</button>
            </div>
            {row.collateralType === "IPOTEK" && <p>{row.mortgageDeedNature ? NATURES[row.mortgageDeedNature] : "Akit tablosunun niteliği seçilmemiş; ödeme emri ve icra emri üretilmez."}</p>}
            {row.accountStatementServedAt && <p>Noterden tebliğ günü: {dayText(row.accountStatementServedAt)}</p>}
            <p>{row.ownerStatus ? `Malik: ${OWNERS[row.ownerStatus]}${row.ownerName ? `, ${row.ownerName}, ${row.ownerAddress ?? ""}` : ""}` : "Rehnedilenin maliki seçilmemiş; belge üretilmez."}</p>
            {row.subsequentCreditor && <p>Sonra gelen rehin hakkı sahibi: {row.subsequentCreditor}, {row.subsequentAddress}</p>}
          </div>
        ))}
      {editing === null ? (
        <button type="button" onClick={() => edit()} className="rounded border px-2 py-1 text-blue-600">Rehin ya da ipotek ekle</button>
      ) : (
        <form onSubmit={save} className="grid gap-2 sm:grid-cols-2">
          <Field label="Rehin türü *">
            <select value={form.collateralType} onChange={set("collateralType")} className={INPUT}>
              {Object.entries(TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
          <Field label="Rehnedilen *"><input required maxLength={500} value={form.description} onChange={set("description")} className={INPUT} /></Field>
          {isMortgage && <Field label="Tapu bilgisi (ada, parsel)"><input value={form.tapuInfo} onChange={set("tapuInfo")} className={INPUT} /></Field>}
          {form.collateralType === "TASIT_REHNI" && <Field label="Plaka"><input value={form.vehiclePlate} onChange={set("vehiclePlate")} className={INPUT} /></Field>}
          <Field label={isMortgage ? "İpotek belgesinin tarihi *" : "Tescil tarihi"}><input type="date" required={isMortgage} value={form.registrationDate} onChange={set("registrationDate")} className={INPUT} /></Field>
          <Field label={isMortgage ? "İpotek belgesinin numarası" : "Tescil numarası"}><input value={form.registrationNo} onChange={set("registrationNo")} className={INPUT} /></Field>
          <Field label={isMortgage ? "Tapu müdürlüğü" : "Tescil yeri"}><input value={form.registrationOffice} onChange={set("registrationOffice")} className={INPUT} /></Field>
          {isMortgage && (
            <Field wide label="Akit tablosunun niteliği *">
              <select required value={form.mortgageDeedNature} onChange={set("mortgageDeedNature")} className={INPUT}>
                <option value="">Seçin</option>
                {Object.entries(NATURES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          )}
          {isMortgage && form.mortgageDeedNature === "KREDI_HESAP_OZETI" && (
            <Field label="Hesap özeti ya da ihtarın noterden tebliğ günü *"><input type="date" required value={form.accountStatementServedAt} onChange={set("accountStatementServedAt")} className={INPUT} /></Field>
          )}
          <Field wide label="Rehnedilenin maliki *">
            <select required value={form.ownerStatus} onChange={set("ownerStatus")} className={INPUT}>
              <option value="">Seçin</option>
              {Object.entries(OWNERS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
          {thirdParty && (
            <>
              <Field label="Malikin adı *"><input required value={form.ownerName} onChange={set("ownerName")} className={INPUT} /></Field>
              <Field label="Malikin adresi *"><input required value={form.ownerAddress} onChange={set("ownerAddress")} className={INPUT} /></Field>
              <p className="text-gray-600 sm:col-span-2">Emir, malik üçüncü kişiye de ayrıca gönderilir.</p>
            </>
          )}
          {isMortgage && form.ownerStatus === "MULKIYET_UCUNCU_KISIYE_GECTI" && (
            <p role="note" className="rounded bg-amber-50 p-2 text-amber-800 sm:col-span-2">Taşınmazı, takibin tapuya şerhinden sonra edinen kişiye emir tebliğ edilmez (İİK m. 150/c). Bu durumda bu seçeneği kullanmayın.</p>
          )}
          <Field label="Sonra gelen rehin hakkı sahibi"><input value={form.subsequentCreditor} onChange={set("subsequentCreditor")} required={form.subsequentAddress !== ""} className={INPUT} /></Field>
          <Field label="Sonra gelen rehin hakkı sahibinin adresi"><input value={form.subsequentAddress} onChange={set("subsequentAddress")} required={form.subsequentCreditor !== ""} className={INPUT} /></Field>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" disabled={saving} className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50">{saving ? "Kaydediliyor…" : "Kaydet"}</button>
            <button type="button" disabled={saving} onClick={() => { setEditing(null); setError(null); }} className="rounded border px-2 py-1">Vazgeç</button>
          </div>
        </form>
      )}
    </div>
  );
}
