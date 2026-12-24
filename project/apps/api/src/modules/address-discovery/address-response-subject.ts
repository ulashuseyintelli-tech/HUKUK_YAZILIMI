import { DebtorType, InstitutionType, UyapQueryType } from '@prisma/client';
import { INSTITUTION_LETTER_TEMPLATES } from './dto/institution-letter.dto';

/**
 * Kurum yanıtındaki adres kimin? (FINAL R03 düzeltmesi 2-C, Y-30, altıncı tur; tek tanım yeri.) Yanıt yalnız BORÇLUNUN KENDİ adresini
 * bildiriyorsa borçlu adresini doğrular. Başka kişinin adresi ya da kime ait olduğu belirsiz adres mevcut satırı doğrulamaz, yeni satırı
 * doğrulanmamış açar. Yeni sorgu türü, kurum ya da yazı türü sınıflanmadan derlenmez.
 */
export interface ResponseSubject {
  kind: 'DEBTOR' | 'OTHER_PERSON' | 'UNCLEAR';
  /** Yanıttaki adresin kısa tanımı; kullanıcıya gösterilir */
  about: string;
}

const own: ResponseSubject = { kind: 'DEBTOR', about: 'borçlunun kendi adresi' };
const other = (about: string): ResponseSubject => ({ kind: 'OTHER_PERSON', about });
const unclear = (about: string): ResponseSubject => ({ kind: 'UNCLEAR', about });

/** Gerçek kişi (tereke dahil) ve tüzel kişi (kamu kurumu dahil) borçlu için sınıf. */
type ByIdentity = Record<'person' | 'company', ResponseSubject>;
const both = (subject: ResponseSubject): ByIdentity => ({ person: subject, company: subject });

const UYAP_RESPONSE_SUBJECT: Record<UyapQueryType, ByIdentity> = {
  // Borçlunun TC kimlik numarasıyla sorulan yerleşim yeri. Tüzel kişinin nüfus kaydı yoktur; gelen adres bir gerçek kişinindir.
  NUFUS_ADRES: { person: own, company: other('nüfus kaydındaki bir gerçek kişinin adresi') },
  // İşyeri sorgusu: gerçek kişide çalıştığı işyeri çoğu kez işverenindir. Tüzel kişide kendi adına kayıtlı işyeridir.
  SGK: { person: unclear('borçlunun çalıştığı işyerinin adresi, işverene ait olabilir'), company: own },
  // Oda şirketi kaydeder: tüzel kişide kendi merkezi, gerçek kişide bağlı olduğu bir şirketin adresi olabilir.
  TICARET_ODASI: { person: unclear('oda kaydındaki adres, bir şirkete ait olabilir'), company: own },
  VERGI_DAIRESI: both(own), // borçlunun kendi mükellefiyet kaydındaki adres
  // Gerçek kişide kendi abonelik kaydına yazdırdığı adres. Kurumsal hatta adres hattı kullanan kişinin olabilir.
  GSM: { person: own, company: unclear('hat kaydındaki adres, hattı kullanan kişiye ait olabilir') },
  GUMRUK: both(unclear('gümrük kaydındaki adres, kime ait olduğu belirsiz')), // işlem kaydıdır; adres sicili değildir
  ORTAKLAR: both(other('şirket ortaklarının adresi')),
  AILE: both(other('aile üyelerinin adresi')),
  ORTAK_DETAY: both(other('şirket ortağının adresi')),
};

type Templates = typeof INSTITUTION_LETTER_TEMPLATES;

/** Sınıf, yazının kurumdan istediği bilgiye göredir (InstitutionLetterService.getRequestTextByType). */
const LETTER_RESPONSE_SUBJECT: { [I in keyof Templates as `${I}`]: Record<Templates[I]['letterTypes'][number], ByIdentity> } = {
  SGK: {
    ADRES_SORGU: both(own), // borçlunun SGK kayıtlarındaki kendi adresi
    // Yazı 'borçlunun çalıştığı işyeri'ni sorar. Tüzel kişinin UYAP SGK sorgusundan farklı sınıf bilinçlidir: bu soru şirketin kendi işyerini istemez.
    ISYERI_SORGU: {
      person: unclear('borçlunun çalıştığı işyerinin adresi, işverene ait olabilir'),
      company: unclear('SGK işyeri kaydındaki adres, borçluya ait olduğu yazıdan anlaşılmıyor'),
    },
    EMEKLI_SORGU: both(unclear('emeklilik bilgisi yanıtındaki adres, bu yazı adres sormaz')),
  },
  VERGI_DAIRESI: {
    ADRES_SORGU: both(own), // borçlunun vergi kayıtlarındaki kendi adresi
    MUKELLEFIYET_SORGU: both(own), // borçlunun kendi mükellefiyetine bağlı işyeri
  },
  TICARET_SICILI: {
    // Şirketin sicildeki merkezi sorulur; borçlu gerçek kişiyse adres bağlı olduğu şirketin olabilir.
    ADRES_SORGU: { person: unclear('sicildeki şirket merkezinin adresi, borçluya ait olmayabilir'), company: own },
    ORTAK_SORGU: both(other('şirket ortaklarının adresi')),
    YETKILI_SORGU: both(other('şirket yetkililerinin adresi')),
  },
  BELEDIYE: {
    ADRES_SORGU: both(own), // borçlunun belediye kayıtlarındaki kendi adresi
    EMLAK_SORGU: both(unclear('borçlu adına kayıtlı taşınmazın adresi, borçlu orada bulunmayabilir')),
  },
  TAPU: {
    GAYRIMENKUL_SORGU: both(unclear('borçlu adına kayıtlı taşınmazın adresi, borçlu orada bulunmayabilir')),
  },
  NUFUS: {
    ADRES_SORGU: { person: own, company: other('nüfus kaydındaki bir gerçek kişinin adresi') },
    AILE_SORGU: both(other('aile üyelerinin adresi')),
  },
};

const identityOf = (type?: DebtorType): keyof ByIdentity => (type === 'COMPANY' || type === 'PUBLIC_INSTITUTION' ? 'company' : 'person');

export const uyapResponseSubject = (queryType: UyapQueryType, debtorType?: DebtorType): ResponseSubject =>
  UYAP_RESPONSE_SUBJECT[queryType][identityOf(debtorType)];

/** Yazı türü sütunu serbest metindir: tanınmayan tür belirsiz sayılır. */
export const letterResponseSubject = (institution: InstitutionType, letterType: string, debtorType?: DebtorType): ResponseSubject =>
  (LETTER_RESPONSE_SUBJECT[institution] as Record<string, ByIdentity>)[letterType]?.[identityOf(debtorType)] ??
  unclear('yazı türü tanınmıyor, adresin kime ait olduğu belirsiz');

/** Yanıt penceresindeki uyarı; borçlunun kendi adresini bildiren türde yok. */
export const responseSubjectNotice = ({ kind, about }: ResponseSubject): string | undefined =>
  kind === 'DEBTOR'
    ? undefined
    : `Bu sorgunun bildirdiği: ${about}. Girilen adres borçluya ait doğrulanmış adres sayılmaz; yeni adres doğrulanmamış kaydedilir, kayıtlı adres bu yanıtla doğrulanmaz.`;
