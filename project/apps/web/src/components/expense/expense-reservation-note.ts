/**
 * FINAL R03 B02-EK-1 — kalanın yanındaki ikinci sayı: dağıtıma ayrılan tutar ve kesinleştirilemeyen dağıtım uyarısı (saf; istek atmaz).
 *
 * Ayrılan tutar, bu talebe masraf iadesi yazmış ama henüz kesinleşmemiş tahsilat dağıtımlarının toplamıdır. Kalandan düşülmez ve
 * ödemeyi engellemez; dağıtım ise kesinleşirken kalanla sınırlıdır. İki değer de sunucudandır (`reservedForDistribution`,
 * `distributionBlocked`): ekran hesap yapmaz. Alan yoksa (eski yanıt) ya da ayrılan 0 ise bilgi verilmez.
 *
 * Kullanıldığı yer: `ExpenseRequestRow.tsx` (dosya ekranı satırı), `ExpensePaymentAction.tsx` (ödeme penceresi).
 */
export interface ExpenseReservationFields {
  /** Kesinleşmemiş dağıtımlara ayrılan tutar (sunucu; iki ondalıklı metin). */
  reservedForDistribution?: string;
  /** Ayrılan tutar kalanı aşıyor ya da talep iptal: dağıtım bu hâliyle kesinleştirilemez. */
  distributionBlocked?: boolean;
}

const IF_PENDING = "Onay bekliyorsa dağıtımı reddedin ya da geri çekin; onaylandıysa";

export function expenseReservationNote(
  row: ExpenseReservationFields & { status?: string },
  money: (value: number) => string,
): { reserved: string; warning: string | null } | null {
  const reserved = Number(row.reservedForDistribution);
  if (!(reserved > 0)) return null;
  const warning = row.status === "CANCELLED"
    ? `Talep iptal edilmiş: ayrılan tutarı taşıyan dağıtım kesinleştirilemez. ${IF_PENDING} tahsilatı iptal edin.`
    : `Ayrılan tutar kalandan fazla: kalanı aşan dağıtım kesinleştirilemez. ${IF_PENDING} fazla ödemeyi ya da mahsubu ters çevirin veya tahsilatı iptal edin.`;
  return { reserved: `Dağıtıma ayrılan: ${money(reserved)}`, warning: row.distributionBlocked === true ? warning : null };
}
