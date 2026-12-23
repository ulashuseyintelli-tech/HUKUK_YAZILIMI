import { isValidTckn } from "../../common/identity-validation.util";

/**
 * FINAL-R03 K-EK-20 (owner kararı, seçenek 2) — müvekkil kimliği ETKİN TÜRE göre okunur. SAF, yan etkisiz.
 *
 * Şahıs kaydı şirkete dönünce eski TCKN kolonda KALIR (hiçbir veri silinmez); belge, dışa aktarma ve birleşik kimlik
 * onu göstermez:
 *  - Şirket / kamu: yalnız VKN. VKN boşsa alan boş kalır; gerçek kişinin TCKN'si şirket kimliği yerine yazılmaz.
 *  - Şahıs: TCKN. TCKN yoksa kayıttaki VKN bugünkü gibi yedektir (kişinin kendi vergi numarası olabilir).
 */
export interface ClientIdentityColumns {
  type?: string | null;
  tckn?: string | null;
  vkn?: string | null;
  /** Birleşik kimlik: tckn / vkn'den türeyen ya da serbest (pasaport benzeri) eski kolon. */
  identityNo?: string | null;
}

const filled = (value?: string | null): string | null => (value && value.trim() ? value : null);

export function isCorporateClientType(type?: string | null): boolean {
  return type === "COMPANY" || type === "PUBLIC";
}

/**
 * Etkin türde gösterilebilecek kolonlar. Yalnız ÖTEKİ türün dolu numarası `null` olur; diğer değerler olduğu gibi
 * döner (türü değişmemiş kaydın belge verisi ve üretim kaydı parmak izi aynı kalır).
 *
 * @remarks Çağrıldığı yerler:
 * - TemplateEngineService.getCaseData() (alacaklı eşlemesi)
 * - UyapCaseMapperService.mapClientToTaraf() / UyapExportService.validateCaseForExport() (UYAP dışa aktarma)
 * - effectiveClientIdentityNo()
 */
export function effectiveClientIdentityColumns<T extends ClientIdentityColumns>(client: T): Pick<T, "tckn" | "vkn"> {
  const hidden = !filled(client.tckn) ? null : isCorporateClientType(client.type) ? "tckn" : filled(client.vkn) ? "vkn" : null;
  return {
    tckn: hidden === "tckn" ? null : client.tckn,
    vkn: hidden === "vkn" ? null : client.vkn,
  };
}

/**
 * Etkin türün tek kimlik numarası; yoksa serbest birleşik kimlik, o da yoksa `null`. Şirket / kamu kaydında birleşik
 * kolonda kalmış eski TCKN serbest değer sayılmaz.
 *
 * @remarks Çağrıldığı yerler:
 * - ClientService.create() / update() (birleşik kimlik kolonunun türetilmesi)
 * - presentInternalClient() (GET /clients, GET /clients/:id)
 * - presentGeneralClientExport() (müvekkil listesi Excel / PDF)
 * - buildClientRemoveSnapshot() (denetim özeti)
 * - DocumentService.prepareDocumentData() / DocumentTemplateService.prepareVariablesFromCase() (belge alacaklısı)
 * - ValidationGateService.getCaseData() (alacaklı kimliği kuralı)
 */
export function effectiveClientIdentityNo(client: ClientIdentityColumns): string | null {
  const { tckn, vkn } = effectiveClientIdentityColumns(client);
  const unified = filled(client.identityNo);
  const staleTckn = isCorporateClientType(client.type) && !!unified && (unified === client.tckn || isValidTckn(unified));
  return filled(tckn) ?? filled(vkn) ?? (staleTckn ? null : unified);
}
