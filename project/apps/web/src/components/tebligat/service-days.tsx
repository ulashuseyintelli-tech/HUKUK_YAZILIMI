"use client";

import { type ReactNode, useState } from "react";
import {
  api, type CorrectServiceDateInput, type ElectronicResultDTO, type ServiceDateCorrectionDTO, type ServiceTermDTO, type SubstituteRecipientBasis, type Tk20CompletionMode,
} from "@/lib/api";

/**
 * Evrakın günleri: girme, gösterme ve düzeltme (owner kararı 27.12.2026, soru 27, 57 ve 71). İki tebligat paneli ve borçlu kartı buradan okur.
 * Tebliğ gününü ve süreyi sunucu belirler; ekran gün hesaplamaz ve boş bir günü ötekinden doldurmaz.
 */

/** Gösterilen tebligat satırı; iki paneldeki satır tipleri buna uyar. */
export interface NoticeRow {
  id: string;
  channel: string;
  status: string;
  pttResult?: string;
  pttResultDate?: string | null;
  sentAt?: string | null;
  tk21Type?: string | null;
  deliveredAt?: string | null;
  muhtarlikDate?: string | null;
  ilanDate?: string | null;
  serviceTerm?: ServiceTermDTO;
  serviceDateCorrections?: ServiceDateCorrectionDTO[];
  metadata?: { service?: { tk20?: { mode: Tk20CompletionMode; day: string; basis?: string | null }; irregular?: { declaredDay: string | null }; publication?: { days: number; evidence: string }; electronicResults?: ElectronicResultDTO[] }; recipientReview?: unknown } | null;
  tk21_2ReviewRequired?: boolean;
}

/** Türkiye takvimindeki gün (YYYY-MM-DD). */
const isoDay = (value: string | Date) => new Date(value).toLocaleDateString("en-CA", { timeZone: "Europe/Istanbul" });
export const showDay = (value: string) => (/^\d{4}-\d{2}-\d{2}/.test(value) ? isoDay(value).split("-").reverse().join(".") : value);
const inputDay = (value: string | null | undefined) => (value ? isoDay(value) : "");

/** S35-A: erken gün büronun iç planlamasıdır; kanuni son günden ayrı satırda ve ayrı adla gösterilir. */
export const SAFE_DAY_LABEL = "Büro içi güvenli işlem günü";
export const lastDayLabel = (term: Pick<ServiceTermDTO, "objection">) => (term.objection ? "İtiraz için kanuni son gün" : "Kanuni son gün");

const isElectronic = (channel: string) => channel === "UETS" || channel === "KEP";
/** Posta sonucu girilmeyen kanallar: tebliğ günü doğrudan evraka yazılır. */
export const entersOwnDay = (channel: string) => isElectronic(channel) || channel === "ILANEN";
export const isServed = (row: NoticeRow) =>
  row.status === "TESLIM_EDILDI" || row.status === "TEBLIG_EDILMIS_SAYILDI" || (row.status === "MUHTARLIGA_BIRAKILDI" && !!row.tk21Type);

/**
 * "PTT Sonucu Gir" düğmesi çıkar mı: sonuç bekleyen, incelemesi süren ya da incelemesi muhatap kararıyla kapanmış ama tebliğ günü yazılmamış
 * posta evrakı (karar 26). Kapanan inceleme sonucu kilitlemez; sunucu yeni sonucu kabul eder ve gerekirse incelemeyi yeniden açar.
 */
export const takesPostalResult = (row: NoticeRow) =>
  !entersOwnDay(row.channel) && (row.status === "GONDERILDI" || !!row.tk21_2ReviewRequired || (row.status === "MUHTARLIGA_BIRAKILDI" && !row.tk21Type && !!row.metadata?.recipientReview));

const COMPLETION: Record<Tk20CompletionMode, string> = {
  NOTICE_POSTED: "Muhtara / kolluğa bırakıldı, ihbarname kapıya yapıştırıldı",
  DELIVERED_TO_AUTHORIZED_PERSON: "Evrak kanunda sayılan kişiye verildi",
};
const BASIS: Record<SubstituteRecipientBasis, string> = {
  ARTICLE_13: "Tüzel kişinin memuru ya da çalışanı (TK 13)",
  ARTICLE_14: "Askerî birlikte nöbetçi amir ya da subay (TK 14)",
  ARTICLE_16: "Aynı konutta oturan kişi ya da hizmetçi (TK 16)",
  ARTICLE_17: "İşyerindeki memur ya da çalışan (TK 17)",
  ARTICLE_18: "Otel, hastane, okul gibi yerin yöneticisi (TK 18)",
};

const LABEL = "block text-xs font-medium text-gray-600";
const INPUT = "mt-1 w-full rounded border px-2 py-1.5 text-sm disabled:bg-gray-100";

function DayInput({ label, value, onChange, required, disabled }: { label: string; value: string; onChange: (value: string) => void; required?: boolean; disabled?: boolean }) {
  return (
    <label className={LABEL}>
      {label}{required && " *"}
      <input type="date" value={value} required={required} disabled={disabled} onChange={(event) => onChange(event.target.value)} className={INPUT} />
    </label>
  );
}

function Tick({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 text-xs text-gray-700">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="mt-0.5" />
      {label}
    </label>
  );
}

interface Tk20Value { mode: Tk20CompletionMode | ""; day: string; basis: SubstituteRecipientBasis | "" }
const tk20Body = ({ mode, day, basis }: Tk20Value) => ({
  tk20CompletionMode: mode || undefined,
  tk20CompletionDate: day || undefined,
  substituteRecipientBasis: (mode === "DELIVERED_TO_AUTHORIZED_PERSON" && basis) || undefined,
});

function Tk20Fields({ value, onChange }: { value: Tk20Value; onChange: (value: Tk20Value) => void }) {
  const toPerson = value.mode === "DELIVERED_TO_AUTHORIZED_PERSON";
  return (
    <>
      <label className={LABEL}>
        Nasıl tamamlandı *
        <select required value={value.mode} onChange={(event) => onChange({ ...value, mode: event.target.value as Tk20Value["mode"] })} className={INPUT}>
          <option value="">Seçin...</option>
          {Object.entries(COMPLETION).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select>
      </label>
      {toPerson && (
        <label className={LABEL}>
          Teslim alanın sıfatı *
          <select required value={value.basis} onChange={(event) => onChange({ ...value, basis: event.target.value as Tk20Value["basis"] })} className={INPUT}>
            <option value="">Seçin...</option>
            {Object.entries(BASIS).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
      )}
      {value.mode && <DayInput label={toPerson ? "Evrakın verildiği gün" : "Kapıya yapıştırıldığı gün"} required value={value.day} onChange={(day) => onChange({ ...value, day })} />}
      <p className="text-xs text-gray-600">Evrak kişiye verilmişse tebliğ o gündür; kapıya yapıştırılmışsa yapıştırmadan 15 gün sonradır (TK 20).</p>
    </>
  );
}

// ==================== POSTA SONUCU FORMU ====================

export interface PostalDays { muhtarlikDate: string; ilanDate: string; noticeSameDay: boolean; tk20: boolean; completion: Tk20Value }
export const EMPTY_POSTAL_DAYS: PostalDays = { muhtarlikDate: "", ilanDate: "", noticeSameDay: false, tk20: false, completion: { mode: "", day: "", basis: "" } };

/** TK 20 ancak bu sonuçlarla birlikte olur; başka sonuca geçilince işaret sayılmaz. */
const allowsTk20 = (pttResult: string) => ["MUHTARLIGA_BIRAKILDI", "IMTINA", "AYNI_KONUTTA_TESLIM", "ISYERINDE_TESLIM"].includes(pttResult);
/** Almaktan imtina, adresin türüne bakılmaksızın TK 21/1'dir. */
const isLeftWithMuhtar = (pttResult: string) => pttResult === "MUHTARLIGA_BIRAKILDI" || pttResult === "IMTINA";

/** Muhtara bırakılan evrakta ve TK 20'de posta sonucu günü boş bırakılabilir; öteki sonuçlarda gün zorunludur. */
export const needsResultDay = (pttResult: string, days: PostalDays) =>
  !isLeftWithMuhtar(pttResult) && !(days.tk20 && allowsTk20(pttResult));

export function postalDaysBody(pttResult: string, days: PostalDays) {
  const empty = { muhtarlikDate: undefined, ilanDate: undefined, noticeSameDay: undefined, tk20CompletionMode: undefined, tk20CompletionDate: undefined, substituteRecipientBasis: undefined };
  if (days.tk20 && allowsTk20(pttResult)) return { ...empty, tk21Type: "TK_20" as const, muhtarlikDate: days.muhtarlikDate || undefined, ...tk20Body(days.completion) };
  if (!isLeftWithMuhtar(pttResult)) return empty;
  return { ...empty, muhtarlikDate: days.muhtarlikDate || undefined, ...(days.noticeSameDay ? { noticeSameDay: true } : { ilanDate: days.ilanDate || undefined }) };
}

/** Boş bırakılınca kalacak yapıştırma günü: yalnız önceki sonuç aynı rejimdeyse (ya da incelemedeyse). Başka rejimin günü kalmaz, yeniden sorulur. */
export const keptNoticeDay = (notice: Pick<NoticeRow, "status" | "tk21Type" | "ilanDate">, pttResult: string, addressType: string) => {
  const regime = pttResult === "MUHTARLIGA_BIRAKILDI" && addressType === "MERNIS" ? "TK_21_2" : "TK_21_1";
  return notice.status === "MUHTARLIGA_BIRAKILDI" && (!notice.tk21Type || notice.tk21Type === regime) ? notice.ilanDate : null;
};

export function PostalDayFields({ pttResult, storedNoticeDay, value, onChange }: {
  pttResult: string;
  /** Önceki girişte yazılmış yapıştırma günü; boş bırakılırsa o kalır. */
  storedNoticeDay?: string | null;
  value: PostalDays;
  onChange: (value: PostalDays) => void;
}) {
  const muhtar = isLeftWithMuhtar(pttResult);
  if (!muhtar && !allowsTk20(pttResult)) return null;
  const noticeDay = value.noticeSameDay ? value.muhtarlikDate : value.ilanDate;
  return (
    <fieldset className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
      <legend className="px-1 text-xs font-medium text-amber-700">Mazbatadaki günler</legend>
      <Tick label="Muhatap adresten geçici olarak ayrılmış (TK 20)" checked={value.tk20} onChange={(tk20) => onChange({ ...value, tk20 })} />
      {(muhtar || value.tk20) && value.completion.mode !== "DELIVERED_TO_AUTHORIZED_PERSON" && (
        <DayInput label="Muhtarlığa Bırakılma Tarihi (muhtar / kolluk)" value={value.muhtarlikDate} onChange={(muhtarlikDate) => onChange({ ...value, muhtarlikDate })} />
      )}
      {value.tk20 ? (
        <Tk20Fields value={value.completion} onChange={(completion) => onChange({ ...value, completion })} />
      ) : muhtar && (
        <>
          <Tick label="İhbarname aynı gün kapıya yapıştırıldı" checked={value.noticeSameDay} onChange={(noticeSameDay) => onChange({ ...value, noticeSameDay })} />
          <DayInput label="İhbar Yapıştırma Tarihi (kapıya)" value={noticeDay} disabled={value.noticeSameDay} onChange={(ilanDate) => onChange({ ...value, ilanDate })} />
          {noticeDay ? (
            <p className="text-xs text-gray-600">Tebliğ günü ihbarnamenin kapıya yapıştırıldığı gündür (TK 21); muhtara bırakma ve posta sonucu günü onun yerine geçmez.</p>
          ) : storedNoticeDay ? (
            <p className="text-xs text-gray-600">Boş bırakılırsa evrakta kayıtlı yapıştırma günü ({showDay(storedNoticeDay)}) kalır.</p>
          ) : (
            <p className="text-xs font-medium text-red-700">Kapıya yapıştırma günü boş: süre başlamaz, avukat incelemesi açılır. İnceleme beklemek süreyi durdurmaz.</p>
          )}
          <p className="text-xs text-gray-600">TK 21/1 ya da 21/2 burada seçilmez; adres türüne ve adres kaydındaki karara bakılır.</p>
        </>
      )}
    </fieldset>
  );
}

// ==================== EVRAKIN GÜNLERİ ====================

const CORRECTED: Record<string, string> = {
  sonuc: "Posta sonucu", gonderim: "Gönderim", teblig: "Tebliğ günü", muhtar: "Muhtara bırakıldı", yapistirma: "Kapıya yapıştırma / ilan", teslim: "Teslim", postaSonucu: "Posta sonucu günü",
  tk20Bicim: "TK 20 biçimi", tk20Gun: "TK 20 günü", ilanSuresi: "Merciin belirlediği ilan süresi", usulsuzBeyan: "Usulsüz tebliğ, beyan edilen gün",
};
const changesOf = ({ from, to }: ServiceDateCorrectionDTO, results: Record<string, string>) => {
  const show = (key: string, value: string | null | undefined) =>
    !value ? "yok" : key === "sonuc" ? results[value] ?? "başka sonuç" : key === "tk20Bicim" ? COMPLETION[value as Tk20CompletionMode] ?? "başka biçim" : key === "ilanSuresi" ? `${value} gün` : showDay(value);
  return Object.keys(CORRECTED).filter((key) => (from[key] ?? null) !== (to[key] ?? null)).map((key) => `${CORRECTED[key]}: ${show(key, from[key])} → ${show(key, to[key])}`);
};

const NOT_SERVED = "Tebliğ yapılmış sayılmaz, süre başlamaz. Elektronik yol zorunlu bir sebeple işlemiyorsa öteki usullerle tebligat çıkarın (TK 7/a).";

/** Evrakta kayıtlı günler, sunucunun belirlediği tebliğ günü ve süre, düzeltme geçmişi. Sonucu girilmemiş evrakta hiçbir şey göstermez. */
export function NoticeDays({ notice, results }: { notice: NoticeRow; results: Record<string, string> }) {
  const { serviceTerm: term, tk21Type, metadata } = notice;
  const { tk20, irregular, publication, electronicResults = [] } = metadata?.service ?? {};
  const served = isServed(notice);
  const muhtar = notice.status === "MUHTARLIGA_BIRAKILDI";
  if (!served && !muhtar && !notice.serviceDateCorrections?.length && !electronicResults.length) return null;

  const rows: Array<[string, string | null | undefined, string?]> = [
    ...(muhtar ? ([["Muhtara / kolluğa bırakıldı", notice.muhtarlikDate]] as typeof rows) : []),
    ...(muhtar && tk21Type !== "TK_20" ? ([["Kapıya yapıştırıldı", notice.ilanDate]] as typeof rows) : []),
    ...(tk21Type === "TK_20" ? ([["TK 20 tamamlandı", tk20?.day]] as typeof rows) : []),
    ...(notice.channel === "ILANEN" ? ([["Son ilan günü", notice.ilanDate]] as typeof rows) : []),
    ...(isElectronic(notice.channel) ? ([["Elektronik adrese ulaştı", notice.deliveredAt]] as typeof rows) : []),
    ...(!entersOwnDay(notice.channel) ? ([["Posta sonucu", notice.pttResultDate]] as typeof rows) : []),
    ...(irregular ? ([["Beyan edilen öğrenme günü", irregular.declaredDay]] as typeof rows) : []),
    ...(served || muhtar ? ([["Hukuki tebliğ günü", term?.serviceDay, "Belirlenemedi"]] as typeof rows) : []),
    ...(term?.firstDay ? ([["Sürenin ilk günü", term.firstDay]] as typeof rows) : []),
    ...(term?.lastDay && term.safeDay !== undefined ? ([[SAFE_DAY_LABEL, term.safeDay, "Belirlenemedi"]] as typeof rows) : []),
    ...(term?.lastDay ? ([[lastDayLabel(term), term.lastDay]] as typeof rows) : []),
  ];
  return (
    <section aria-label="Evrakın günleri" className="mb-3 space-y-1 rounded-lg bg-gray-50 p-2 text-left text-xs">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {rows.map(([label, value, missing = "Yazılmamış"]) => (
          <div key={label} className="contents">
            <dt className="text-gray-500">{label}</dt>
            <dd className={value ? "font-medium text-gray-800" : "text-red-700"}>{value ? showDay(value) : missing}</dd>
          </div>
        ))}
      </dl>
      {electronicResults.map((result) => (
        <p key={result.at} className="text-gray-700">
          {`Elektronik adrese ${result.outcome === "DELIVERED" ? "ulaştı" : "ulaşmadı"} (${showDay(result.day)}). Belge: ${result.evidence}. ${result.reason}`}
        </p>
      ))}
      {!served && electronicResults.at(-1)?.outcome === "NOT_DELIVERED" && <p role="status" className="font-medium text-amber-700">{NOT_SERVED}</p>}
      {publication && <p className="text-gray-700">{`Merci ilan süresini ${publication.days} gün belirledi. Karar: ${publication.evidence}`}</p>}
      {irregular && <p className="font-medium text-amber-700">Usulsüz tebliğ (TK 32): tebliğ günü muhatabın beyan ettiği öğrenme günüdür.</p>}
      {term?.status === "REVIEW" && <p role="status" className="rounded border border-red-200 bg-red-50 p-2 text-red-700">{term.text}</p>}
      {term?.status === "DAY_ONLY" && <p className="text-gray-600">{term.text}</p>}
      {term?.holidayNote && <p className="text-gray-700">{term.holidayNote}</p>}
      {!!notice.serviceDateCorrections?.length && (
        <details>
          <summary className="cursor-pointer text-gray-600">Tarih geçmişi ({notice.serviceDateCorrections.length})</summary>
          <ul className="mt-1 space-y-1">
            {[...notice.serviceDateCorrections].reverse().map((correction) => (
              <li key={correction.at} className="border-l-2 border-gray-200 pl-2">
                <p>{showDay(correction.at)}: {correction.reason}</p>
                {changesOf(correction, results).map((change) => <p key={change} className="text-gray-600">{change}</p>)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// ==================== TEBLİĞ TARİHİNİ DÜZELT ====================

type DayKey = "sentDate" | "deliveredDate" | "muhtarlikDate" | "ilanDate" | "pttResultDate";

function CorrectServiceDateDialog({ notice, title, onClose, onSaved }: { notice: NoticeRow; title: string; onClose: () => void; onSaved: () => void }) {
  const served = isServed(notice);
  const stored = notice.metadata?.service;
  const isTk21 = notice.tk21Type === "TK_21_1" || notice.tk21Type === "TK_21_2";
  const isTk20 = notice.tk21Type === "TK_20";
  const initial: Record<DayKey, string> = {
    sentDate: inputDay(notice.sentAt), deliveredDate: inputDay(notice.deliveredAt), muhtarlikDate: inputDay(notice.muhtarlikDate), ilanDate: inputDay(notice.ilanDate), pttResultDate: inputDay(notice.pttResultDate),
  };
  const initialTk20: Tk20Value = { mode: stored?.tk20?.mode ?? "", day: stored?.tk20?.day ?? "", basis: (stored?.tk20?.basis as SubstituteRecipientBasis | undefined) ?? "" };
  const [days, setDays] = useState(initial);
  const [sameDay, setSameDay] = useState(false);
  const [tk20, setTk20] = useState(initialTk20);
  const [irregular, setIrregular] = useState(!!stored?.irregular);
  const [declaredDate, setDeclaredDate] = useState(stored?.irregular?.declaredDay ?? "");
  const electronic = isElectronic(notice.channel);
  const [notDelivered, setNotDelivered] = useState(false);
  const [notDeliveredDate, setNotDeliveredDate] = useState("");
  const storedPublicationDays = String(stored?.publication?.days ?? 7);
  const [publicationDays, setPublicationDays] = useState(storedPublicationDays);
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Tek günü olan evrakta (teslim, elektronik, ilan) gün zorunludur; kayıtlı bir gün boşaltılamaz, yalnız değiştirilir.
  const field = (key: DayKey, label: string, only = false, disabled = false) => (
    <DayInput label={label} value={key === "ilanDate" && sameDay ? days.muhtarlikDate : days[key]} required={only || !!initial[key]} disabled={disabled} onChange={(value) => setDays({ ...days, [key]: value })} />
  );
  const fields: ReactNode = isTk21 ? (
    <>
      {field("muhtarlikDate", "Muhtara / kolluğa bırakılma günü")}
      <Tick label="İhbarname aynı gün kapıya yapıştırıldı" checked={sameDay} onChange={setSameDay} />
      {field("ilanDate", "Kapıya yapıştırma günü", true, sameDay)}
      {field("pttResultDate", "Posta sonucu günü")}
    </>
  ) : isTk20 ? (
    <>
      {field("muhtarlikDate", "Muhtara / kolluğa bırakılma günü")}
      <Tk20Fields value={tk20} onChange={setTk20} />
      {field("pttResultDate", "Posta sonucu günü")}
    </>
  ) : electronic ? (
    <>
      <p className="text-xs text-gray-600">Program sonucu sorgulamaz; teslim kaydındaki günü siz yazarsınız. Bu kaydı yalnız dosyada görevli avukat yapabilir. Dosyada görevli avukat yoksa önce dosyaya avukat atayın, sonucu sonra o avukat girsin.</p>
      {!served && <Tick label="Ulaşmadı: evrak elektronik adrese teslim edilemedi" checked={notDelivered} onChange={setNotDelivered} />}
      {notDelivered ? (
        <>
          <DayInput label="Sonuç günü (teslim kaydındaki)" required value={notDeliveredDate} onChange={setNotDeliveredDate} />
          <p className="text-xs text-gray-600">{NOT_SERVED}</p>
        </>
      ) : (
        <>
          {field("deliveredDate", "Elektronik adrese ulaştığı gün", true)}
          {notice.channel === "KEP" ? (
            <p className="text-xs text-gray-600">KEP iletisinde tebliğ gününü program hesaplamaz: ulaştığı günü yazın, tebliğ gününü ve son günü siz belirleyin. Gönderim ya da posta günü bu günün yerine geçmez.</p>
          ) : (
          <p className="text-xs text-gray-600">Tebliğ, bu günü izleyen beşinci günün sonunda yapılmış sayılır (TK 7/a). Hukuki tebliğ gününü program hesaplar; siz ulaştığı günü yazın. Gönderim ya da posta günü bu günün yerine geçmez.</p>
          )}
        </>
      )}
      <label className={LABEL}>
        Dayanak belge (teslim kaydı, delil no) *
        <input type="text" required={!served || days.deliveredDate !== initial.deliveredDate} maxLength={200} value={evidence} onChange={(event) => setEvidence(event.target.value)} className={INPUT} />
      </label>
    </>
  ) : notice.channel === "ILANEN" ? (
    <>
      {field("ilanDate", "Son ilan günü", true)}
      <p className="text-xs text-gray-600">Birden çok ilan yapıldıysa sonuncusunun gününü yazın. Tebliğ, son ilandan yedi gün sonra yapılmış sayılır; merci daha uzun süre belirlediyse o süre sonunda (en çok on beş gün, TK 31).</p>
      <label className={LABEL}>
        Süre (gün) *
        <input type="number" required min={7} max={15} step={1} value={publicationDays} onChange={(event) => setPublicationDays(event.target.value)} className={INPUT} />
      </label>
      {Number(publicationDays) > 7 && publicationDays !== storedPublicationDays && (
        <label className={LABEL}>
          Merciin süre kararı (tarih, sayı) *
          <input type="text" required maxLength={200} value={evidence} onChange={(event) => setEvidence(event.target.value)} className={INPUT} />
        </label>
      )}
    </>
  ) : field("deliveredDate", "Teslim günü", true);

  /** Yanlış gönderim günü tebliğ günüyle çelişir, süre bu yüzden hesaplanamaz; ulaşmadı sonucunda sorulmaz. */
  const sent = notice.sentAt && !notDelivered && field("sentDate", "Gönderim günü");

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const body: CorrectServiceDateInput = {};
    if (irregular) Object.assign(body, { irregular: true }, declaredDate && { declaredDate }, days.sentDate !== initial.sentDate && { sentDate: days.sentDate });
    else if (notDelivered) body.notDeliveredDate = notDeliveredDate;
    else {
      if (stored?.irregular) body.irregular = false;
      for (const key of Object.keys(days) as DayKey[]) if (days[key] && days[key] !== initial[key] && !(key === "ilanDate" && sameDay)) body[key] = days[key];
      if (notice.channel === "ILANEN" && publicationDays !== storedPublicationDays) {
        body.publicationDays = Number(publicationDays);
        if (body.publicationDays > 7) body.evidence = evidence.trim();
      }
      if (sameDay) body.noticeSameDay = true;
      if (isTk20 && JSON.stringify(tk20) !== JSON.stringify(initialTk20)) Object.assign(body, tk20Body(tk20));
    }
    if (electronic && !irregular && evidence.trim()) body.evidence = evidence.trim();
    if (served || electronic) body.reason = reason.trim();
    setError(null);
    setSaving(true);
    try {
      const { message } = await api.correctServiceDate(notice.id, body);
      onSaved();
      alert(message);
    } catch (failure) {
      setError((failure as Error).message || "Tebliğ günü kaydedilemedi.");
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 text-left">
      <div role="dialog" aria-modal="true" aria-label={title} className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg bg-white p-6">
        <h4 className="mb-4 font-medium">{title}</h4>
        <form onSubmit={submit} className="space-y-3">
          {sent}
          {!irregular && fields}
          {served && (
            <>
              <Tick label="Tebliğ usulsüz; muhatap evrakı sonradan öğrendi (TK 32)" checked={irregular} onChange={setIrregular} />
              {irregular && (
                <>
                  <DayInput label="Muhatabın beyan ettiği öğrenme günü" value={declaredDate} onChange={setDeclaredDate} />
                  <p className="text-xs text-gray-600">Tebliğ günü beyan edilen gündür; mazbatadaki günler kayıtta kalır. Beyan yoksa boş bırakın: süre başlamaz, avukat incelemesi açılır.</p>
                </>
              )}
            </>
          )}
          {(served || electronic) && (
            <label className={LABEL}>
              Gerekçe *
              <textarea required maxLength={400} rows={2} value={reason} onChange={(event) => setReason(event.target.value)} className={INPUT} />
            </label>
          )}
          {served && <p className="text-xs text-gray-600">Eski gün evrakın tarih geçmişinde kalır. Borçlu kartı, süre ve açık görev bu evrakı izler.</p>}
          {error && <p role="alert" className="rounded bg-red-50 p-2 text-xs text-red-700">{error}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="rounded border px-3 py-1.5 text-sm hover:bg-gray-100">Vazgeç</button>
            <button type="submit" disabled={saving} className="rounded bg-indigo-500 px-3 py-1.5 text-sm text-white hover:bg-indigo-600 disabled:opacity-50">{saving ? "Kaydediliyor..." : "Kaydet"}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Tebliğ edilmiş evrakta gün düzeltme, elektronik tebligatta sonuç, ilanen tebligatta ilk gün girişi. Başka evrakta düğme yoktur. */
export function CorrectServiceDate({ notice, onSaved }: { notice: NoticeRow; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const served = isServed(notice);
  const electronic = isElectronic(notice.channel);
  const awaits = entersOwnDay(notice.channel) && (notice.status === "GONDERILDI" || (electronic && notice.status === "IADE_GELDI"));
  if (!served && !awaits) return null;
  const title = served ? "Tebliğ Tarihini Düzelt" : electronic ? "Elektronik Sonucu Gir" : "Tebliğ Gününü Gir";
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="rounded-lg border border-indigo-300 px-3 py-1.5 text-xs text-indigo-700 hover:bg-indigo-50">{title}</button>
      {open && <CorrectServiceDateDialog notice={notice} title={title} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); onSaved(); }} />}
    </>
  );
}

// ==================== BORÇLU KARTI ====================

const DAY_MS = 86_400_000;

/** Borçlu kartındaki süre: evraktan gelen günler ve kalan gün. Sürenin dolması kesinleşme değildir (karar 10-C). */
export function ServiceTermBox({ term }: { term: ServiceTermDTO }) {
  if (term.status === "REVIEW") return <p role="status" className="rounded border border-red-200 bg-red-50 p-2 text-xs text-red-700">{term.text}</p>;
  if (term.status === "DAY_ONLY" || !term.firstDay || !term.lastDay) return <p className="text-xs text-gray-600">{term.text}</p>;
  const left = Math.round((Date.parse(term.lastDay) - Date.parse(isoDay(new Date()))) / DAY_MS);
  const safeDayPassed = !!term.safeDay && term.safeDay < isoDay(new Date());
  const color = left < 0 ? "bg-slate-500" : left <= 2 || safeDayPassed ? "bg-red-500" : left <= 5 ? "bg-amber-500" : "bg-blue-500";
  return (
    <div className="space-y-1 rounded border border-amber-200 bg-amber-50 p-1.5 text-xs text-gray-700">
      <span className={`inline-block rounded px-2 py-0.5 font-bold text-white ${color}`}>{left < 0 ? "Kanuni son gün geçti" : left === 0 ? "Bugün kanuni son gün" : `Kanuni son güne ${left} gün kaldı`}</span>
      <p>İlk hesap günü {showDay(term.firstDay)}, {term.objection ? "itiraz için " : ""}kanuni son gün {showDay(term.lastDay)}.</p>
      {term.safeDay !== undefined && (
        <p className={safeDayPassed ? "font-medium text-red-700" : "font-medium"}>
          {SAFE_DAY_LABEL}: {term.safeDay ? showDay(term.safeDay) : "belirlenemedi"}{safeDayPassed && left >= 0 ? " (geçti, işlemi bekletmeyin)" : ""}
        </p>
      )}
      {term.holidayNote && <p>{term.holidayNote}</p>}
      {term.calendarNote && <p>{term.calendarNote}</p>}
      <p className="text-gray-500">Süre evrakın tebliğ gününden hesaplanır; dolması kesinleşme değildir.</p>
    </div>
  );
}
