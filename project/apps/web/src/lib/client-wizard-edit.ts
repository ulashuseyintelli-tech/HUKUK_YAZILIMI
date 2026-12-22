/**
 * F08 R03 PR-9 (§3.17) — dosya açılış sihirbazındaki müvekkil penceresinin düzenleme yardımcıları
 * (saf; ağ / DOM yok).
 *
 * Ölçülen sözleşme:
 *  - Liste okuması (`GET /clients`, LIST projeksiyonu) kimlik, telefon ve e-postayı MASKELİ verir,
 *    adresi vermez. Maskeli gösterim bir okuma projeksiyonudur; güncelleme değeri değildir.
 *  - Yetkili düzenleme okuması `GET /clients/:id` (Ayarlar › Müvekkiller düzenleme akışıyla aynı):
 *    aktörün kendi nesne kapsamında telefon / e-posta / adres açık, kimlik yine maskeli döner.
 *  - `PUT /clients/:id` düz adres kolonlarını (address / city / district) ve vekâletname alanlarını
 *    (poaNumber, poaDate, notaryName, notaryCity, süre / kapsam) YAZMAZ; bunlar bu pencerede etkin
 *    düzenleme alanı değildir.
 *
 * Kural: gövdeye yalnız kullanıcının DEĞİŞTİRDİĞİ ve sunucunun yazdığı alanlar girer; maske kalıbı
 * taşıyan değer gönderilmez (sunucu koruması `CLIENT_MASKED_VALUE_REJECTED` ikinci savunmadır).
 *
 * @remarks Çağıran: `cases/new/page.tsx` › `ClientDetailModal`.
 */

/** Sunucunun maske kuralıyla aynı: üç ya da daha çok ardışık yıldız. */
const MASK_PATTERN = /\*{3,}/;

const TEXT_FIELDS = ['firstName', 'lastName', 'companyName', 'tckn', 'vkn', 'taxOffice', 'phone', 'email'] as const;
const FLAG_FIELDS = ['canCollect', 'canWaive', 'canSettle', 'canRelease'] as const;
/** Maske kalıbı taşıyamayacak alanlar (sunucu korumasının kapsamıyla aynı düz alanlar). */
const MASK_GUARDED_FIELDS: readonly string[] = ['tckn', 'vkn', 'phone', 'email'];

export type WizardClientEditTextField = (typeof TEXT_FIELDS)[number];
export type WizardClientEditFlagField = (typeof FLAG_FIELDS)[number];
export type WizardClientEditForm = Record<WizardClientEditTextField, string> & Record<WizardClientEditFlagField, boolean>;

export const WIZARD_CLIENT_EDIT_FIELD_LABELS: Record<string, string> = {
  tckn: 'TC Kimlik No',
  vkn: 'VKN',
  identityNo: 'Kimlik No',
  phone: 'Telefon',
  email: 'E-posta',
};

export function hasClientMaskPattern(value: unknown): boolean {
  return typeof value === 'string' && MASK_PATTERN.test(value);
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * `GET /clients/:id` gövdesini doğrular. İstenen kayıt değilse ya da sürüm taşımıyorsa düzenleme
 * kurulamaz (çağıran düzenleme kipini AÇMAZ).
 */
export function readWizardClientEditDetail(response: unknown, clientId: string): Record<string, any> {
  const outer = (response as { data?: unknown } | null | undefined)?.data as Record<string, any> | null | undefined;
  const body = outer && typeof outer === 'object' && 'data' in outer ? outer.data : outer;
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.id !== clientId || !Number.isInteger(body.version)) {
    throw new Error('Müvekkil kaydı okunamadı; düzenleme açılamadı.');
  }
  return body as Record<string, any>;
}

/** Yetkili okumadan düzenleme formunun başlangıç değerleri (yalnız yazılan alanlar). */
export function seedWizardClientEditForm(detail: Record<string, any>): WizardClientEditForm {
  const isPerson = detail.type === 'PERSON' || detail.type === 'INDIVIDUAL';
  return {
    firstName: text(detail.firstName),
    lastName: text(detail.lastName),
    companyName: text(detail.companyName) || (isPerson ? '' : text(detail.name)),
    tckn: text(detail.tckn) || (isPerson ? text(detail.identityNo) : ''),
    vkn: text(detail.vkn) || (isPerson ? '' : text(detail.identityNo)),
    taxOffice: text(detail.taxOffice),
    phone: text(detail.phone),
    email: text(detail.email),
    canCollect: detail.canCollect === true,
    canWaive: detail.canWaive === true,
    canSettle: detail.canSettle === true,
    canRelease: detail.canRelease === true,
  };
}

export interface WizardClientEditPayload {
  /** Yalnız başlangıca göre değişen alanlar. */
  changes: Partial<WizardClientEditForm> & { identityNo?: string };
  /** Değişmiş olup maske kalıbı taşıyan alan adları; doluysa istek GÖNDERİLMEZ. */
  maskedFields: string[];
}

/** Form ile başlangıç değerlerinin farkı; değişmeyen (maskeli dahil) hiçbir alan gövdeye girmez. */
export function buildWizardClientEditPayload(form: WizardClientEditForm, seed: WizardClientEditForm): WizardClientEditPayload {
  const changes: Record<string, string | boolean> = {};
  const maskedFields: string[] = [];
  for (const key of TEXT_FIELDS) {
    const value = text(form[key]);
    if (value === text(seed[key])) continue;
    if (MASK_GUARDED_FIELDS.includes(key) && hasClientMaskPattern(value)) {
      maskedFields.push(key);
      continue;
    }
    changes[key] = value;
  }
  // Kimlik bilerek boşaltıldıysa sunucudaki birleşik kimlik kolonu da boşaltılır: sunucu
  // `identityNo`yu yalnız dolu tckn / vkn'den türetir; boş tckn tek başına eski kimliği yerinde bırakır
  // ve pencere yeniden açıldığında aynı (maskeli) kimlik geri gelirdi.
  const identityCleared =
    (changes.tckn === '' || changes.vkn === '') && text(form.tckn) === '' && text(form.vkn) === '';
  if (identityCleared) changes.identityNo = '';
  for (const key of FLAG_FIELDS) {
    if ((form[key] === true) !== (seed[key] === true)) changes[key] = form[key] === true;
  }
  return { changes: changes as WizardClientEditPayload['changes'], maskedFields };
}

export function wizardClientMaskedFieldsMessage(fields: readonly unknown[]): string {
  const labels = fields
    .filter((field): field is string => typeof field === 'string')
    .map((field) => WIZARD_CLIENT_EDIT_FIELD_LABELS[field.replace(/\[.*$/, '')] ?? null)
    .filter((label): label is string => !!label);
  const unique = Array.from(new Set(labels));
  return (
    'Maskeli (yıldızlı) değer kaydedilemez' +
    (unique.length > 0 ? ` (${unique.join(', ')})` : '') +
    '. Alanı değiştirecekseniz tam değeri yazın; değiştirmeyecekseniz eski hâline bırakın.'
  );
}

/** Kaydetme hatasının kullanıcı metni; tanınmayan hatada mevcut davranış (sunucu mesajı) korunur. */
export function wizardClientEditErrorMessage(error: unknown): string {
  const e = (error && typeof error === 'object' ? error : {}) as { message?: unknown; body?: unknown };
  const body = (e.body && typeof e.body === 'object' ? e.body : {}) as { code?: unknown; reasonCode?: unknown; fields?: unknown };
  if (body.reasonCode === 'CLIENT_MASKED_VALUE_REJECTED') {
    return wizardClientMaskedFieldsMessage(Array.isArray(body.fields) ? body.fields : []);
  }
  if (body.code === 'CLIENT_VERSION_CONFLICT') {
    return 'Bu müvekkil kaydı siz düzenlerken başka bir işlemde değişti. Değişiklikleriniz kaydedilmedi; pencereyi kapatıp yeniden açarak güncel kayıt üzerinde tekrar deneyin.';
  }
  if (body.code === 'CLIENT_VERSION_REQUIRED') {
    return 'Müvekkil kaydının sürümü okunamadı. Pencereyi kapatıp yeniden açarak tekrar deneyin.';
  }
  return (typeof e.message === 'string' && e.message) || 'Güncelleme başarısız';
}
