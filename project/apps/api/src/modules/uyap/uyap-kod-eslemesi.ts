/**
 * Dosya kaydından UYAP koduna eşleme. SAF. Kod yalnız adı resmî listede birebir bulunan ve tek adayı olan yerde verilir;
 * öbür her durumda neden döner. Yakın anlamlı ya da "Diğer" kodu hiçbir yerde yazılmaz.
 */
import { ClaimItemType, type DebtorRole, type DueType } from '@prisma/client';
import { UYAP_KALEM_KODLARI, UYAP_PARA_KODLARI, type UyapKalemKoduNo } from '../../config/uyap-resmi-kod-listesi';
import { isKambiyoKind, type ProceedingSelection } from '../template-engine/template-case-classification';

export type UyapKodSonucu<T> = { readonly ok: true; readonly kod: T } | { readonly ok: false; readonly neden: string };

const kod = <T>(value: T): UyapKodSonucu<T> => ({ ok: true, kod: value });
const yok = (neden: string): UyapKodSonucu<never> => ({ ok: false, neden });

export type UyapParaKodu = (typeof UYAP_PARA_KODLARI)[keyof typeof UYAP_PARA_KODLARI];

/** Para birimi: TRY, USD, EUR, CHF. Resmî listedeki adı bozuk olan (GBP) ya da tanınmayan birim Türk lirası sayılmaz. */
export function uyapParaKodu(currency: string | null | undefined): UyapKodSonucu<UyapParaKodu> {
  const known = UYAP_PARA_KODLARI[currency as keyof typeof UYAP_PARA_KODLARI];
  return known ? kod(known) : yok(`"${currency || 'boş'}" para biriminin UYAP kodu doğrulanmadı`);
}

/** Kalem türüne çevrilirken adı kaybolan dosya satırları: genel "Asıl Alacak" / "Masraf" kodu yakın anlamlıdır, yazılmaz. */
const KAYNAK_NEDENLERI: Partial<Record<DueType, string>> = {
  KIRA: 'kira alacağının kendi UYAP kodu var; hangi takip yolunda yazılacağı onaylanmadı',
  AIDAT: 'aidat için UYAP listesinde birebir karşılık yok',
  PRIM: 'prim için UYAP listesinde birebir karşılık belirlenmedi',
  KOMISYON: 'komisyonun UYAP kodu onaylanmadı',
};

/** Alacak kalemi türü × takibin ilamlı olup olmadığı. `kaynak`: kalemin doğduğu dosya satırının türü. */
export function uyapKalemKodu(type: ClaimItemType, ilamli: boolean, kaynak?: DueType | null): UyapKodSonucu<UyapKalemKoduNo> {
  const kaynakNedeni = kaynak && KAYNAK_NEDENLERI[kaynak];
  if (kaynakNedeni) return yok(kaynakNedeni);
  const iki = (ilamsizKod: UyapKalemKoduNo, ilamliKod: UyapKalemKoduNo | null): UyapKodSonucu<UyapKalemKoduNo> => {
    const secilen = ilamli ? ilamliKod : ilamsizKod;
    return secilen ? kod(secilen) : yok(`"${UYAP_KALEM_KODLARI[ilamsizKod].ad}" kaleminin ilamlı takipte UYAP karşılığı yok`);
  };
  switch (type) {
    case ClaimItemType.PRINCIPAL: return iki('7168', '7172');
    case ClaimItemType.FEE: return iki('8733', '8732');
    case ClaimItemType.TAX_BSMV: return iki('7177', '7178');
    case ClaimItemType.TAX_KDV: return iki('7180', '7181');
    case ClaimItemType.TAX_KKDF: return iki('7179', null);
    case ClaimItemType.CHECK_PENALTY: return iki('7176', null);
    case ClaimItemType.EXPENSE: return iki('9728', null);
    case ClaimItemType.INTEREST:
    case ClaimItemType.PRE_INTEREST:
    case ClaimItemType.POST_INTEREST:
      return yok('işlemiş faiz için UYAP listesinde birden çok kod var; hangisinin yazılacağı açıklanmamış');
    case ClaimItemType.ATTORNEY_FEE:
      return yok('vekâlet ücreti için UYAP listesinde birden çok kod var; hangisinin yazılacağı açıklanmamış');
    case ClaimItemType.YARGILAMA_GIDERI:
      return yok('yargılama gideri için UYAP listesinde birden çok kod var; hangisinin yazılacağı açıklanmamış');
    case ClaimItemType.PENALTY:
    case ClaimItemType.CONTRACTUAL_PENALTY:
      return yok('tazminat ve cezai şart için UYAP listesinde birebir karşılık yok');
    case ClaimItemType.OTHER:
      return yok('"diğer" türündeki kalemin UYAP kodu belirlenemez');
    default:
      return tukenmedi(type);
  }
}

/** Yeni kalem türü eklenip yukarıda ele alınmazsa derlenmez. */
function tukenmedi(type: never): UyapKodSonucu<never> {
  return yok(`"${String(type)}" kaleminin UYAP kodu belirlenmedi`);
}

export interface UyapTakipKodlari {
  readonly takipTuru: '0' | '1';
  readonly takipYolu: '0' | '3';
  readonly takipSekli: '0';
}

/** Takip türü / yolu / şekli: yalnız açıkça seçilmiş genel haciz ve kambiyo yoluyla haciz. */
export function uyapTakipKodlari(selection: ProceedingSelection): UyapKodSonucu<UyapTakipKodlari> {
  const ozelYol = selection.warnings.includes('TAKIP_YOLU_ICIN_OZEL_SABLON_YOK');
  if (!selection.explicit) return yok('takip yolu seçilmemiş');
  if (isKambiyoKind(selection.kind) && !ozelYol) return kod({ takipTuru: '1', takipYolu: '3', takipSekli: '0' });
  if (selection.kind === 'ILAMSIZ' && !ozelYol) return kod({ takipTuru: '1', takipYolu: '0', takipSekli: '0' });
  return yok('bu takip yolunun UYAP kodu doğrulanmadı');
}

export interface UyapRol {
  readonly no: string;
  readonly ad: string;
}

export const UYAP_ALACAKLI_ROLU: UyapRol = Object.freeze({ no: '21', ad: 'ALACAKLI' });
const BORCLU: UyapRol = Object.freeze({ no: '22', ad: 'BORÇLU/MÜFLİS' });
const KEFIL: UyapRol = Object.freeze({ no: '33', ad: 'KEFİL' });

/** Rolü onaylı sıfatlar; `official/official-role-translator.ts` ile aynı olduğu testle denetlenir. */
const BORCLU_ROLLERI: Partial<Record<DebtorRole, UyapRol>> = {
  ASIL_BORCLU: BORCLU,
  MUSETEREK_BORCLU: BORCLU,
  ADI_KEFIL: KEFIL,
  MUTESELSIL_KEFIL: KEFIL,
};

/** Borçlu tarafın rolü; karşılığı olmayan sıfat (ör. ciranta, mirasçı) borçlu sayılmaz. */
export function uyapBorcluRolu(role: DebtorRole): UyapKodSonucu<UyapRol> {
  const rol = BORCLU_ROLLERI[role];
  return rol ? kod(rol) : yok(`"${role}" sıfatının UYAP taraf rolü yok ya da doğrulanmadı`);
}
