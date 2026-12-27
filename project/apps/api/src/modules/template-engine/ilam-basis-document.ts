/**
 * İlamlı takibin dayandığı belgenin türü ve türe göre zorunlu alanlar (owner kararı 27.12.2026, soru 21).
 *
 * Alan listesi owner'ın onayına sunulmuştur; tek tek alanların mevzuat dayanağı DOĞRULANMADI. Türü yazılmamış kayıt mahkeme
 * ilamı sayılır ve belgesi değişmez. Listede olmayan tür kapalıdır. SAF modül: veritabanına erişmez, eksik değeri tahmin etmez.
 */
export const BASIS_FIELDS = ['name', 'caseNumber', 'decisionNumber', 'decisionDate', 'journalNo', 'parties', 'annotation'] as const;
export type BasisField = (typeof BASIS_FIELDS)[number];
export type BasisValues = Readonly<Record<BasisField, string>>;

interface BasisDocument {
  readonly label: string;
  /** Zorunlu alan → [eksik bildirimindeki ad, belgedeki satır başı]. Sıra, belgedeki sıradır; boş satır başı = değer yalın basılır. */
  readonly required: ReadonlyArray<readonly [BasisField, string, string]>;
}

export const COURT_JUDGMENT_KIND = 'MAHKEME_ILAMI';

export const BASIS_DOCUMENTS: Readonly<Record<string, BasisDocument>> = {
  [COURT_JUDGMENT_KIND]: {
    label: 'Mahkeme ilamı',
    required: [['name', 'mahkeme adı', ''], ['caseNumber', 'esas no', 'Esas No'], ['decisionNumber', 'karar no', 'Karar No'], ['decisionDate', 'karar tarihi', 'Karar Tarihi']],
  },
  NOTER_SENEDI: {
    label: 'Noter senedi',
    required: [['name', 'noterlik', ''], ['decisionDate', 'senet tarihi', 'Senet Tarihi'], ['journalNo', 'yevmiye no', 'Yevmiye No']],
  },
  MAHKEME_SULH_KABUL: {
    label: 'Mahkeme içi sulh / kabul tutanağı',
    required: [['name', 'mahkeme adı', ''], ['caseNumber', 'esas no', 'Esas No'], ['decisionDate', 'tutanak tarihi', 'Tutanak Tarihi']],
  },
  ICRA_KEFALETI: {
    label: 'İcra kefaleti',
    required: [['name', 'icra dairesi', ''], ['caseNumber', 'icra dosya no', 'Dosya No'], ['decisionDate', 'kefalet tarihi', 'Kefalet Tarihi']],
  },
  AVUKAT_UZLASMASI: {
    label: 'Avukat uzlaşma tutanağı',
    required: [['decisionDate', 'uzlaşma tarihi', 'Uzlaşma Tarihi'], ['parties', 'taraflar', 'Taraflar']],
  },
  ARABULUCULUK: {
    label: 'Arabuluculuk anlaşması',
    required: [['decisionDate', 'anlaşma tarihi', 'Anlaşma Tarihi'], ['annotation', 'şerh bilgisi', 'Şerh']],
  },
};

export const isBasisKind = (kind: unknown): kind is string => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(BASIS_DOCUMENTS, kind);

/** `CaseJudgment.metadata.belge`: türe özgü alanların kayıt yeri (tabloda sütunları yoktur). */
export interface StoredBasis {
  tur?: string;
  yevmiyeNo?: string;
  taraflar?: string;
  serh?: string;
}
export function readStoredBasis(metadata: unknown): StoredBasis {
  const belge = (metadata as { belge?: unknown } | null | undefined)?.belge;
  return belge && typeof belge === 'object' && !Array.isArray(belge) ? (belge as StoredBasis) : {};
}

/** Mahkeme ilamı DIŞINDAKİ belgenin belgede basılacak satırları; zorunlu alanların hepsi doluyken çağrılır. */
export function basisLines(kind: string, values: BasisValues): string[] {
  const { label, required } = BASIS_DOCUMENTS[kind];
  return [label, ...required.map(([field, , caption]) => {
    const value = field === 'decisionDate' ? values[field].split('-').reverse().join('.') : values[field];
    return caption ? `${caption}: ${value}` : value;
  })];
}
