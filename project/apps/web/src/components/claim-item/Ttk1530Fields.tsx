"use client";

/**
 * TTK m.1530 koşul alanları; dosya sayfasındaki pencere ve dosya açılış formu aynı alanları ve aynı denetimi kullanır.
 *
 * Çağrıldığı yerler: ClaimRecordModals (Ttk1530Modal), ProfessionalClaimItemForm, case-opening-claims.
 */
import { useId } from "react";
import { sourceMissing, trDay } from "@/lib/claim-rate-records";
import { TTK1530_BASIS_LABELS, TTK1530_SUBJECT_LABELS } from "./claim-item-labels";

/** Sunucudaki `ttk1530Terms` kaydı. */
export interface StoredTtk1530Terms {
  commercialEnterprises: boolean;
  creditorPerformed: boolean;
  subject: string;
  basis: string;
  basisDate: string;
  sourceReference: string;
  termCountedFrom?: string;
  longerTermConfirmed?: boolean;
}

export const ttk1530FormOf = (kayitli?: StoredTtk1530Terms | null) => ({
  taraflar: kayitli?.commercialEnterprises ?? false, ifa: kayitli?.creditorPerformed ?? false, konu: kayitli?.subject ?? "", dayanak: kayitli?.basis ?? "",
  gun: kayitli?.basisDate ?? "", kaynak: kayitli?.sourceReference ?? "", baslangic: kayitli?.termCountedFrom ?? "", uzun: kayitli?.longerTermConfirmed ?? false,
});
export type Ttk1530Form = ReturnType<typeof ttk1530FormOf>;

const sureOf = (form: Ttk1530Form): number | null =>
  form.dayanak === "ODEME_SURESI" && form.gun && form.baslangic ? Math.round((Date.parse(form.gun) - Date.parse(form.baslangic)) / 86_400_000) : null;

/** Sunucuya giden koşul kaydı ya da kullanıcıya yazılacak eksik. */
export function ttk1530Terms(form: Ttk1530Form): StoredTtk1530Terms | string {
  const sure = sureOf(form);
  if (!form.taraflar) return "İki tarafın da ticari işletme olduğunu onaylayın. Değilse başka bir faiz türü seçin.";
  if (!form.ifa) return "Alacaklının kendi borcunu yerine getirdiğini onaylayın.";
  if (!form.konu) return "Tedarikin konusunu seçin.";
  if (!form.dayanak) return "Faiz başlangıcının dayandığı günü seçin.";
  if (!form.gun) return "Dayanak günü yazın.";
  if (form.dayanak === "ODEME_SURESI" && !form.baslangic) return "Ödeme süresinin sayıldığı fatura, teslim ya da kabul gününü yazın.";
  if (sure !== null && sure < 0) return "Sürenin sayıldığı gün, ödeme süresinin son gününden sonra olamaz.";
  if (sure !== null && sure > 60 && !form.uzun) return `Ödeme süresi ${sure} gün. Altmış günü aşan sürenin koşullarını onaylayın ya da fatura, teslim veya kabul gününü dayanak seçin.`;
  if (sourceMissing(form.kaynak)) return "Kaynağı yazın (sözleşme maddesi, fatura ya da teslim belgesi).";
  return {
    commercialEnterprises: true, creditorPerformed: true, subject: form.konu, basis: form.dayanak, basisDate: form.gun, sourceReference: form.kaynak.trim(),
    ...(sure !== null ? { termCountedFrom: form.baslangic } : {}), ...(sure !== null && sure > 60 ? { longerTermConfirmed: true } : {}),
  };
}

/** Ödeme süresi yazılıysa ertesi gün (+1); yoksa seçilen günü izleyen otuz günün sonu (+31). Sunucu kuralı: ttk1530-terms.ts. */
const enErkenGun = (gun: string, ek: number): string => {
  const d = new Date(`${gun}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + ek);
  return trDay(d.toISOString().slice(0, 10));
};
const ALAN = "w-full rounded border px-2 py-1.5 text-xs";

export function Ttk1530Fields({ form, onChange }: { form: Ttk1530Form; onChange: (form: Ttk1530Form) => void }) {
  const id = useId();
  const guncelle = (patch: Partial<Ttk1530Form>) => onChange({ ...form, ...patch });
  const sure = sureOf(form);
  return (
    <>
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" checked={form.taraflar} onChange={(e) => guncelle({ taraflar: e.target.checked })} />
        Alacaklı ve borçlu ticari işletme; alacak aralarındaki mal ya da hizmet tedarikinden doğdu
      </label>
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" checked={form.ifa} onChange={(e) => guncelle({ ifa: e.target.checked })} />
        Alacaklı kendi borcunu yerine getirdi
      </label>
      <label htmlFor={`${id}-konu`} className="block text-xs">
        Tedarikin konusu
        <select id={`${id}-konu`} value={form.konu} onChange={(e) => guncelle({ konu: e.target.value })} className={ALAN}>
          <option value="">Seçin</option>
          {Object.entries(TTK1530_SUBJECT_LABELS).map(([kod, ad]) => <option key={kod} value={kod}>{ad}</option>)}
        </select>
      </label>
      {(form.konu === "HIZMET" || form.konu === "ESER") && (
        <p role="status" className="text-xs text-amber-800">Bu maddenin hizmet ve eser sözleşmesinde uygulanması tartışmalıdır; hesap uyarıyla yapılır.</p>
      )}
      <label htmlFor={`${id}-dayanak`} className="block text-xs">
        Faiz başlangıcının dayandığı gün
        <select id={`${id}-dayanak`} value={form.dayanak} onChange={(e) => guncelle({ dayanak: e.target.value })} className={ALAN}>
          <option value="">Seçin</option>
          {Object.entries(TTK1530_BASIS_LABELS).map(([kod, ad]) => <option key={kod} value={kod}>{ad}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-gun`} className="block text-xs">
        Dayanak gün
        <input id={`${id}-gun`} type="date" value={form.gun} onChange={(e) => guncelle({ gun: e.target.value })} className={ALAN} />
      </label>
      {form.dayanak === "ODEME_SURESI" && (
        <label htmlFor={`${id}-baslangic`} className="block text-xs">
          Sürenin sayıldığı gün (fatura, teslim ya da kabul)
          <input id={`${id}-baslangic`} type="date" value={form.baslangic} onChange={(e) => guncelle({ baslangic: e.target.value })} className={ALAN} />
        </label>
      )}
      {sure !== null && sure > 60 && (
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={form.uzun} onChange={(e) => guncelle({ uzun: e.target.checked })} />
          Süre {sure} gün. Taraflar bu süreyi açıkça kararlaştırdı, alacaklı için ağır haksızlık yok; alacaklı KOBİ ya da tarım / hayvan üreticisi değil, borçlu büyük ölçekli işletme değil
        </label>
      )}
      {form.dayanak && form.gun && (
        <p role="status" className="text-xs">Faiz en erken {enErkenGun(form.gun, form.dayanak === "ODEME_SURESI" ? 1 : 31)} gününden işler.</p>
      )}
      <label htmlFor={`${id}-kaynak`} className="block text-xs">
        Kaynak (sözleşme maddesi, fatura ya da teslim belgesi)
        <input id={`${id}-kaynak`} maxLength={300} value={form.kaynak} onChange={(e) => guncelle({ kaynak: e.target.value })} className={ALAN} />
      </label>
      <p className="text-xs text-muted-foreground">Sözleşmedeki ödeme süresi kural olarak altmış günü aşamaz (TTK m.1530/5). Aşıyor ve istisna koşulları yoksa fatura, teslim ya da kabul gününü dayanak seçin.</p>
    </>
  );
}
