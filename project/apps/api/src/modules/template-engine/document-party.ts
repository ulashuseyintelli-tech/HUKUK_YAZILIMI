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

/** Metinde görünen en az bir karakter var mı; sıfır genişlikli ve yön karakterleri boşluk gibi sayılır. */
/// <remarks>Çağrıldığı yerler: DocumentService'in zorunlu bilgi kapıları, TemplateService.getSeizureNoticeTemplate().</remarks>
export const hasVisibleText = (value: unknown): value is string =>
  typeof value === 'string' && value.replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').length > 0;

/** Yer adlarını harf büyüklüğünden ve Türkçe işaretlerden bağımsız karşılaştıran sözcükler ("IĞDIR" ile "Iğdır", "ISTANBUL" ile "İstanbul"). */
const placeWords = (value: unknown): string[] =>
  String(value ?? '').normalize('NFC').toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').normalize('NFD').replace(/[\p{M}\p{Cf}]/gu, '').match(/[\p{L}\p{N}]+/gu) ?? [];

const PROVINCES = new Set(
  placeWords(`Adana Adıyaman Afyonkarahisar Afyon Ağrı Aksaray Amasya Ankara Antalya Ardahan Artvin Aydın Balıkesir Bartın Batman Bayburt Bilecik Bingöl Bitlis Bolu Burdur Bursa
    Çanakkale Çankırı Çorum Denizli Diyarbakır Düzce Edirne Elazığ Erzincan Erzurum Eskişehir Gaziantep Giresun Gümüşhane Hakkari Hatay Iğdır Isparta İstanbul İzmir
    Kahramanmaraş Karabük Karaman Kars Kastamonu Kayseri Kırıkkale Kırklareli Kırşehir Kilis Kocaeli Konya Kütahya Malatya Manisa Mardin Mersin Muğla Muş Nevşehir Niğde
    Ordu Osmaniye Rize Sakarya Samsun Siirt Sinop Sivas Şanlıurfa Şırnak Tekirdağ Tokat Trabzon Tunceli Uşak Van Yalova Yozgat Zonguldak`),
);
/** Yer adının yanında tek başına adres bilgisi taşımayan sözcükler; "No", "Kat", "PK" gibi sözcükler ancak yanlarındaki rakamla adres olur. */
const PLACE_FILLERS = new Set([
  'il', 'ili', 'ilce', 'ilcesi', 'merkez', 'merkezi', 't', 'c', 'tc', 'tr', 'turkiye', 'no', 'kat', 'daire', 'pk', 'posta', 'kutusu',
]);
/** Adresin bilinmediğini söyleyen yazı ("Adres yok", "bilinmiyor"). */
const UNKNOWN_ADDRESS = / (?:adres(?:i|leri)? )?(?:yok|bilinmiyor|belirsiz|girilmedi)(?= )/g;
/** Adı birden çok sözcükten oluşan ya da ayrı yazılabilen ilçeler; öteki ilçelerin adı tek sözcüktür. */
const SPLIT_DISTRICTS = [
  '19 mayis', 'on dokuz mayis', 'karadeniz eregli', 'karadeniz ereglisi', 'marmara eregli', 'marmara ereglisi', 'dogu bayazit', 'dogu beyazit', 'gazi osman pasa', 'gazi osmanpasa',
  'mustafa kemal pasa', 'mustafa kemalpasa', 'buyuk cekmece', 'kucuk cekmece', 'bayram pasa', 'zeytin burnu', 'bahceli evler', 'sultan beyli', 'sultan gazi',
];
/** Önüne yazılan adla adres olan sözcükler ("Ankara Caddesi", "Merkez Köyü"). */
const ADDRESS_WORD =
  /^(mah|mh|mahalle\w*|koy|koyu|mezra\w*|belde\w*|mevki\w*|sok|sk|sokak|sokagi|cad|cd|cadde\w*|bulvar\w*|blv|bul|yol|yolu|meydan\w*|site|sitesi|sit|apt|apartman\w*|blok|plaza\w*|osb|sanayi|kampus\w*|kume)$/;

/**
 * Tebliğe yarayabilecek adres mi? Yalnız il ya da ilçe adı, yalnız posta kodu, içi boş adres kalıbı ("Mah. Sok. No:"), "adres yok" yazısı, yalnız noktalama ve
 * metin olmayan değer adres değildir; adıyla yazılmış köy, mahalle, sokak ya da site, numara ve birden çok özgün sözcük taşıyan satır
 * adrestir. `places`: kayıtta ayrıca yazılı ilçe ve il. İlçe listesi tutulmaz: geriye tek bir özgün ad kalıyorsa o ad ilçe ya da semt
 * sayılır; ilçe ile il ayrıca kayıtlıysa bu ad ikisinden biri olmadığı için adrestir (ör. köy adı).
 */
/// <remarks>Çağrıldığı yerler: DocumentService'in adres kapıları (89/1-2-3, taşınmaz haczi), hasDebtorStreet().</remarks>
export function isServableAddress(address: unknown, places: ReadonlyArray<string | null | undefined> = []): address is string {
  if (!hasVisibleText(address)) return false;
  const words = placeWords(address);
  if (words.some((word, index) => index > 0 && ADDRESS_WORD.test(word) && !ADDRESS_WORD.test(words[index - 1]))) return true;
  const recorded = places.map(placeWords);
  const known = new Set(recorded.flat());
  const spaced = SPLIT_DISTRICTS.reduce((text, district) => text.replace(` ${district} `, ' '), ` ${words.join(' ')} `.replace(UNKNOWN_ADDRESS, ''));
  const own = new Set(spaced.split(' ').filter((word) => word && !known.has(word) && !PROVINCES.has(word) && !PLACE_FILLERS.has(word) && !ADDRESS_WORD.test(word) && !/^\d{5}$/.test(word)));
  const isProvince = (place: string[]) => place.every((word) => PROVINCES.has(word));
  const located = recorded.some((place) => place.length > 0 && isProvince(place)) && recorded.some((place) => !isProvince(place));
  return own.size > (located ? 0 : 1) || [...own].some((word) => /\d/.test(word));
}

interface CaseLawyerRow { readonly role?: string | null; readonly lawyer?: { readonly isActive?: boolean | null; readonly lawyerRank?: string | null; readonly role?: string | null } | null }

/**
 * Dosyanın vekil olarak yazılabilecek avukatları: kaydı etkin olan ve ne kendi kaydında ne bu dosyada stajyer olanlar, sıraları korunarak.
 * Liste boş dönebilir; avukatı olmayan dosyada olduğu gibi belgede vekil satırı yer almaz.
 */
/// <remarks>Çağrıldığı yerler: DocumentService.prepareDocumentData() (89 taraf listesi ve imza), DocumentTemplateService.prepareVariablesFromCase(),
/// TemplateEngineService (takip talebi, ödeme / icra emri, dilekçe), UyapXmlService, UyapCaseMapperService.</remarks>
export const practisingCaseLawyers = <T extends CaseLawyerRow>(rows: readonly T[]): T[] =>
  rows.filter(({ role, lawyer }) => lawyer && lawyer.isActive !== false && ![role, lawyer.role, lawyer.lawyerRank].includes('INTERN'));

/** Vekil yazılması gereken belgede uygun avukat yoksa boş satır yerine görünen işaret; kullanıcı doldurur. */
export const MISSING_LAWYER = { name: '[VEKİL ADI]', address: '[VEKİL ADRESİ]' } as const;

/**
 * Sokak satırına ilçe ve ili ekler; satırda zaten yazılı olan ya da satırın sonunda duran parça yinelenmez. Satır, ayırıcısız yazılmış ille
 * bitiyor ama ilçeyi taşımıyorsa ilçe ilin önüne yazılır. Sondaki posta kodu ve "Türkiye" yerinde kalır, aramada atlanır.
 * Kapı ya da posta numarasından hemen sonra gelen ilçe yazılı sayılır ("No:5 Kadıköy"); "Yeni Konak" gibi bir adın parçası olabilen sayılmaz.
 */
/// <remarks>Çağrıldığı yerler: TemplateEngineService (metin ve ödeme / icra emri), estateHeirsOf(), DocumentService.prepareDocumentData().</remarks>
export function fullAddressLine(party: { address?: string | null; district?: string | null; city?: string | null } | null | undefined): string {
  const fold = (value: string) => value.trim().toLocaleLowerCase('tr-TR');
  const line = String(party?.address ?? '').trim();
  const pieces = (value: string) => value.split(/[,/]/).map(fold).filter(Boolean);
  const present = new Set(pieces(line));
  const words = [...line.matchAll(/[\p{L}\p{N}\p{M}\p{Cf}]+/gu)].flatMap(({ 0: text, index }) => placeWords(text).map((word) => ({ word, at: index ?? 0 })));
  while (words.length > 0 && /^(\d{5}|turkiye|tr)$/.test(words[words.length - 1].word)) words.pop();
  /** Ad `end` sırasından hemen önce bitiyorsa başladığı sıra; değilse -1. */
  const startOf = (value: string | null | undefined, end = words.length) => {
    const wanted = placeWords(value);
    const start = end - wanted.length;
    return wanted.length > 0 && start >= 0 && wanted.every((word, index) => word === words[start + index].word) ? start : -1;
  };
  const missing = (part: string | null | undefined): part is string => {
    if (typeof part !== 'string' || !part.trim()) return false;
    const wanted = pieces(part);
    return wanted.length === 0 || !wanted.every((piece) => present.has(piece));
  };
  const cityAt = startOf(party?.city);
  const districtAt = startOf(party?.district);
  if (districtAt >= 0 && startOf(party?.city, districtAt) >= 0) return line; // "… İstanbul/Kadıköy": ikisi de yazılı
  if (cityAt >= 0 && (startOf(party?.district, cityAt) >= 0 || !missing(party?.district))) return line;
  // Virgül ya da eğik çizgiyle ayrılmış ilden sonra ilçe sona eklenir (F08 PR-8 kuralı); ayrılmamış ilde ilçe ilin önüne girer
  const districtWritten = cityAt < 0 && districtAt >= 0 && /\d[^\s.]*\s+$/.test(line.slice(0, words[districtAt].at));
  if (cityAt < 0 || !missing(party?.city)) return [line, ...[districtWritten ? null : party?.district, party?.city].filter(missing)].filter(Boolean).join(' / ');
  const head = line.slice(0, words[cityAt].at);
  const tail = line.slice(words[cityAt].at);
  return [head.replace(/[\s,/;(–-]+$/, ''), party?.district, /\(\s*$/.test(head) ? tail.replace(')', '') : tail].filter(Boolean).join(' / ');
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

export interface CheckDrawerRow { readonly role?: string | null; readonly debtor?: (PartyIdentity & { name?: string | null; deceasedName?: string | null; deceasedTckn?: string | null }) | null }

/**
 * Borçlunun çekte yazılı olabilecek adları. Terekenin kaydı "<Muris> Mirasçıları" adını taşır, çekte ise murisin kendi adı yazar.
 *
 * <remarks>Çağrıldığı yerler: checkDrawerIndex(), checkDrawnByAnother().</remarks>
 */
function drawerNamesOf(debtor: CheckDrawerRow['debtor']): string[] {
  const names = [debtor?.name];
  if (debtor?.type === 'ESTATE') {
    const bare = (value?: string | null) => String(value ?? '').trim().toLocaleLowerCase('tr-TR').replace(/^(müteveffa|merhume?)\s+/, '').replace(/\s+(mirasçıları|terekesi)$/, '');
    names.push(debtor.deceasedName, bare(debtor.deceasedName), bare(debtor.name));
  }
  return names.map(matchKey).filter(Boolean);
}
const drawerDigitsOf = (debtor: CheckDrawerRow['debtor']): string[] =>
  [debtor?.tckn, debtor?.vkn, debtor?.identityNo, debtor?.type === 'ESTATE' ? debtor.deceasedTckn : null].map((value) => String(value ?? '').replace(/\D/g, '')).filter(Boolean);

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
    ? indexes(({ debtor }) => drawerDigitsOf(debtor).includes(digits))
    : name
      ? indexes(({ debtor }) => drawerNamesOf(debtor).includes(name))
      : byRole;
  if (found.length !== 1) return null;
  return byRole.length > 0 && !byRole.includes(found[0]) ? null : found[0];
}

/**
 * Çekte düzenleyen olarak bu borçludan BAŞKA biri mi yazılı? Kimlik numarası aynıysa adın yazımına bakılmaz; aynı türden (aynı uzunlukta)
 * iki numara farklıysa kişi başkadır; numara karşılaştırılamıyorsa ad belirler. Çekte ya da borçluda bilgi yoksa false: bilinmiyor.
 */
/// <remarks>Çağrıldığı yerler: penaltyDrawersOf() (kambiyo-text-gate.ts).</remarks>
export function checkDrawnByAnother(debtor: CheckDrawerRow['debtor'], check: { drawerName?: string | null; drawerIdentity?: string | null }): boolean {
  const sameNumber = drawerNumberMatches(debtor, check);
  if (sameNumber !== null) return !sameNumber;
  const [drawer, names] = [matchKey(check.drawerName), drawerNamesOf(debtor)];
  return Boolean(drawer && names.length > 0 && !names.includes(drawer));
}

/** Çekteki kimlik numarası borçlununkiyle aynı mı; aynı türden (aynı uzunlukta) iki numara yoksa null: karşılaştırılamıyor. */
/// <remarks>Çağrıldığı yerler: checkDrawnByAnother(), assertPenaltyHeirsClear() (kambiyo-text-gate.ts).</remarks>
export function drawerNumberMatches(debtor: CheckDrawerRow['debtor'], check: { drawerIdentity?: string | null }): boolean | null {
  const digits = String(check.drawerIdentity ?? '').replace(/\D/g, '');
  const own = drawerDigitsOf(debtor).filter((value) => value.length === digits.length);
  return digits && own.length > 0 ? own.includes(digits) : null;
}
