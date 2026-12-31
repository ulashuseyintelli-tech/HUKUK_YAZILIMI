/**
 * Belgelere basılan taraf bilgisinin ortak kuralları: borçlunun numarası türüne göre yazılır, adres ilçe ve iliyle basılır, daire adı iki
 * kez yazılmaz, tek borçluya ilişkin belgede borçlu tahmin edilmez. SAF.
 */
import { BadRequestException } from '@nestjs/common';

/** İcra dosya numarası henüz yoksa basılan boş yer; büro numarası icra dosya numarası diye yazılmaz. */
export const BLANK_EXECUTION_NUMBER = '....../......';

interface PartyIdentity { readonly type?: string | null; readonly tckn?: string | null; readonly vkn?: string | null; readonly identityNo?: string | null }

/**
 * Borçlunun belgeye yazılacak numaraları. `identityNo` türüne göre TCKN, VKN ya da DETSİS taşır: şirketin vergi numarası T.C. kimlik
 * numarası diye, kurumun DETSİS numarası kimlik ya da vergi numarası diye yazılmaz.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), DocumentService.prepareDocumentData().</remarks>
 */
export function debtorIdentityColumns(debtor: PartyIdentity | null | undefined): { identityNo?: string; taxNo?: string } {
  const other = debtor?.identityNo?.trim() ?? '';
  const vkn = debtor?.vkn?.trim() || undefined;
  if (debtor?.type === 'PUBLIC_INSTITUTION') return { taxNo: vkn };
  if (debtor?.type === 'COMPANY') return { taxNo: vkn ?? (/^\d{10}$/.test(other) ? other : undefined) };
  const tckn = debtor?.tckn?.trim() || undefined;
  return { identityNo: tckn ?? (other && other !== vkn ? other : undefined), taxNo: vkn };
}

/** Sokak satırına ilçe ve ili ekler; satırda zaten yazılı olan parça yinelenmez. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService (metin ve ödeme / icra emri), estateHeirsOf(), DocumentService.prepareDocumentData().</remarks>
export function fullAddressLine(party: { address?: string | null; district?: string | null; city?: string | null } | null | undefined): string {
  const fold = (value: string) => value.trim().toLocaleLowerCase('tr-TR');
  const line = String(party?.address ?? '').trim();
  const pieces = (value: string) => value.split(/[,/]/).map(fold).filter(Boolean);
  const present = new Set(pieces(line));
  const extras = [party?.district, party?.city].filter((part): part is string => {
    if (typeof part !== 'string' || !part.trim()) return false;
    const wanted = pieces(part);
    return wanted.length === 0 || !wanted.every((piece) => present.has(piece));
  });
  return [line, ...extras].filter(Boolean).join(' / ');
}

/**
 * Belge başlığındaki daire adı. Adı zaten "müdürlük" ya da "daire" taşıyan kayda yeniden eklenmez; ad ille başlıyorsa il yinelenmez.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.replaceVariables() (ödeme emri, icra emri, haciz tutanağı), DocumentService.prepareDocumentData().</remarks>
 */
export function executionOfficeTitle(office: { name?: string | null; city?: string | null }): string {
  const fold = (value: string) => value.toLocaleLowerCase('tr-TR');
  const name = String(office.name ?? '').trim();
  const city = String(office.city ?? '').trim();
  const titled = !name || /müdürl|daire/.test(fold(name)) ? name : `${name} MÜDÜRLÜĞÜ`;
  return [city && !fold(titled).startsWith(fold(city)) ? city : '', titled].filter(Boolean).join(' ');
}

/** İcra dairesinin hesabı kayıtlı değilse basılan boş yer: satır sessizce düşmez. */
const BLANK_BANK = '..............................';
const BLANK_IBAN = 'TR................................';

/**
 * Borcun yatırılacağı icra dairesi hesabı (İİK m. 32, 60/2, 146, 149/b, 168/2, 171/2: "emirde yazılı olan" hesap). Kayıtta olmayan alan
 * görünür boşluk olarak kalır.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData(), replaceVariables(); TemplateService.officeAccountContent().</remarks>
 */
export function executionOfficeAccount(office?: { bankName?: string | null; branchName?: string | null; iban?: string | null } | null): { bank: string; iban: string } {
  const [bank, branch, iban] = [office?.bankName, office?.branchName, office?.iban].map((value) => String(value ?? '').trim());
  return { bank: bank ? [bank, branch].filter(Boolean).join(' - ') : BLANK_BANK, iban: iban || BLANK_IBAN };
}

export interface EstateInfo { deceasedName: string; heirs: Array<{ name: string; address: string }> }

/** Mirasçıların nasıl yazılacağı doğrulanmamış UYAP biçimi. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() ve resolveDraftInterest().</remarks>
export const estateUyapFormatError = (): BadRequestException =>
  new BadRequestException({ code: 'TEREKE_UYAP_BICIMI_YOK', message: 'Takip terekeye karşı; mirasçıların bu biçimde nasıl yazılacağı doğrulanmadı, belge üretilmedi. Metin, PDF ya da Word biçimini alın.' });

/** Kaydedilmemiş taslak mirasçı bilgisi taşımaz: terekeye karşı taslak, mirasçısız basılmak yerine durur. */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.resolveDraftInterest().</remarks>
export const draftEstateError = (): BadRequestException =>
  new BadRequestException({ code: 'MIRASCI_BILGISI_EKSIK', message: 'Taslak üretilmedi: takip terekeye karşı ve kaydedilmemiş taslak mirasçıların adını ve adresini taşımaz. Mirasçıları borçlu kaydına girip dosyayı kaydedin, belgeyi dosyadan alın.' });

/**
 * Terekeye karşı takipte mirasçılar (takip talebi 3. madde; ödeme ve icra emri aynı kayıtları taşır, İİK m. 60/1). Dosyada tereke borçlusu yoksa undefined; mirasçısı ya da adresi kayıtlı
 * değilse madde boş basılmaz, belge durur (İİK m. 58/2-2).
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.getCaseData() (takip talebi, ödeme emri, icra emri).</remarks>
 */
export function estateHeirsOf(debtors: ReadonlyArray<any>, required: boolean): EstateInfo | undefined {
  const estates = debtors.map((row) => row.debtor).filter((debtor) => debtor?.type === 'ESTATE');
  if (estates.length === 0) return undefined;
  const heirs = estates.flatMap((debtor) =>
    [...(debtor.estateHeirs ?? [])]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.id).localeCompare(String(b.id)))
      .map((heir) => ({ name: String(heir.name ?? '').trim(), address: String(heir.address ?? '').trim() && fullAddressLine(heir) })), // yalnız il / ilçe adres değildir
  );
  const incomplete = estates.some((debtor) => !debtor.estateHeirs?.length) || heirs.some(({ name, address }) => !name || !address);
  if (incomplete && required) {
    throw new BadRequestException({
      code: 'MIRASCI_BILGISI_EKSIK',
      message: 'Belge üretilmedi: takip terekeye karşı; mirasçıların adı ve adresi takip belgelerinde yazılmak zorunda. Borçlu kaydında mirasçıları adresleriyle girin.',
    });
  }
  return { deceasedName: estates.map((debtor) => debtor.deceasedName || debtor.name).filter(Boolean).join(', '), heirs };
}

/**
 * Tek borçluya ilişkin belgede (89 ihbarnamesi, haciz müzekkeresi, satış ve alacak haczi talebi) borçlu. Dosyada birden çok borçlu varken
 * hangisi olduğu bildirilmemişse ilki seçilmez, belge durur.
 *
 * <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData(), DocumentTemplateService.prepareVariablesFromCase().</remarks>
 */
export function pickDocumentDebtor<T extends { readonly id: string; readonly debtor?: { readonly name?: string | null } | null }>(active: readonly T[], caseDebtorId?: string): T {
  if (caseDebtorId) {
    const found = active.find(({ id }) => id === caseDebtorId);
    if (!found) throw new BadRequestException({ code: 'BORCLU_DOSYADA_YOK', message: 'Belge üretilmedi: seçilen borçlu bu dosyanın etkin borçlusu değil.' });
    return found;
  }
  if (active.length > 1) {
    throw new BadRequestException({ code: 'BORCLU_SECILMEDI', message: 'Belge üretilmedi: dosyada birden çok borçlu var ve belgenin hangisi için istendiği bildirilmedi. Borçluyu seçin ya da belgeyi ilgili borçlunun sayfasından alın.', borclular: debtorChoices(active) });
  }
  return active[0];
}

interface DebtorChoiceRow { readonly id: string; readonly debtor?: { readonly name?: string | null } | null }
/** Ekranın seçim listesi. */
const debtorChoices = (rows: readonly DebtorChoiceRow[]) => rows.map(({ id, debtor }) => ({ id, name: debtor?.name ?? '' }));

/**
 * Dava ve suç duyurusu dilekçesinin borçlu tarafları (dosyadaki sıralarıyla). Birden çok borçluda dilekçenin kime karşı olduğu (itiraz
 * eden, tasarrufta bulunan, şikâyet edilen) dosyadan bilinemez: ilki seçilmez, sorulur; birden çoğu seçilebilir.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService.petitionDebtorsOf().</remarks>
export function pickPetitionDebtors(active: readonly DebtorChoiceRow[], caseDebtorIds: readonly string[] = []): number[] {
  if (caseDebtorIds.some((id) => !active.some((row) => row.id === id))) {
    throw new BadRequestException({ code: 'BORCLU_DOSYADA_YOK', message: 'Dilekçe hazırlanmadı: seçilen borçlu bu dosyanın etkin borçlusu değil.' });
  }
  if (caseDebtorIds.length === 0 && active.length > 1) {
    throw new BadRequestException({ code: 'BORCLU_SECILMEDI', message: 'Dilekçe hazırlanmadı: dosyada birden çok borçlu var ve dilekçenin kime ya da kimlere karşı olduğu bildirilmedi. Borçluyu ya da borçluları seçin.', borclular: debtorChoices(active) });
  }
  return active.flatMap(({ id }, index) => (caseDebtorIds.length === 0 || caseDebtorIds.includes(id) ? [index] : []));
}

const matchKey = (value: unknown) => String(value ?? '').toLocaleLowerCase('tr-TR').replace(/[^\p{L}\p{N}]/gu, '');

export interface CheckDrawerRow { readonly role?: string | null; readonly debtor?: (PartyIdentity & { name?: string | null }) | null }

/**
 * Çeki düzenleyen borçlunun sırası. Önce çekteki kimlik numarası, sonra ad aranır; ikisi de yoksa tek "keşideci" rolü. Kayıtlar
 * birbiriyle çelişiyorsa ya da tek kişiyi göstermiyorsa null: sanık tahmin edilmez.
 *
 * <remarks>Çağrıldığı yerler: TemplateEngineService.generateKarsiliksizCekSikayetFromCase().</remarks>
 */
export function checkDrawerIndex(debtors: readonly CheckDrawerRow[], check: { drawerName?: string | null; drawerIdentity?: string | null }): number | null {
  const indexes = (test: (row: CheckDrawerRow) => boolean) => debtors.flatMap((row, index) => (test(row) ? [index] : []));
  const byRole = indexes(({ role }) => role === 'KESIDECI');
  const digits = String(check.drawerIdentity ?? '').replace(/\D/g, '');
  const name = matchKey(check.drawerName);
  const found = digits
    ? indexes(({ debtor }) => [debtor?.tckn, debtor?.vkn, debtor?.identityNo].some((value) => value && value.replace(/\D/g, '') === digits))
    : name
      ? indexes(({ debtor }) => matchKey(debtor?.name) === name)
      : byRole;
  if (found.length !== 1) return null;
  return byRole.length > 0 && !byRole.includes(found[0]) ? null : found[0];
}

/**
 * Çekte düzenleyen olarak bu borçludan BAŞKA biri mi yazılı? Kimlik numarası aynıysa adın yazımına bakılmaz; aynı türden (aynı uzunlukta)
 * iki numara farklıysa kişi başkadır; numara karşılaştırılamıyorsa ad belirler. Çekte ya da borçluda bilgi yoksa false: bilinmiyor.
 */
/// <remarks>Çağrıldığı yerler: needsPenaltyNote() (kambiyo-text-gate.ts).</remarks>
export function checkDrawnByAnother(debtor: CheckDrawerRow['debtor'], check: { drawerName?: string | null; drawerIdentity?: string | null }): boolean {
  const digitsOf = (value?: string | null) => String(value ?? '').replace(/\D/g, '');
  const digits = digitsOf(check.drawerIdentity);
  const own = [debtor?.tckn, debtor?.vkn, debtor?.identityNo].map(digitsOf).filter((value) => value.length === digits.length);
  if (digits && own.length > 0) return !own.includes(digits);
  const [drawer, name] = [matchKey(check.drawerName), matchKey(debtor?.name)];
  return Boolean(drawer && name && drawer !== name);
}
