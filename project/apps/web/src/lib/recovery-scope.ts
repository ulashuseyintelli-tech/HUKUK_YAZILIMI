/**
 * Borçludan tahsilat ve ondan hesaplanan her değer müvekkil mali iznine bağlıdır (owner kararı 27.12.2026, soru 61). Sunucu izinsiz
 * kişiye alanı null döner ve `recoveryHidden` yazar ya da CLIENT_FINANCE_SCOPE_DENIED ile reddeder. Ekran bunu sıfır ya da
 * "kayıt yok" diye okumaz; bu dosyadaki metni yazar. Metin herkese aynıdır, tahsilat bulunup bulunmadığını söylemez.
 */
import { toActionError } from "./action-error";

export const RECOVERY_HIDDEN_VALUE = "gösterilmiyor";
export const RECOVERY_HIDDEN_REASON =
  "Tahsilat bilgisi, müvekkilin mali bilgisini görme izniniz olmadığı için gösterilmiyor. Bu, tahsilat bulunup bulunmadığını göstermez.";

/** Sunucu müvekkil mali izni olmadığı için mi reddetti? (Yeniden denemek sonucu değiştirmez.) */
export const isClientFinanceDenied = (error: unknown): boolean => toActionError(error, "").code === "CLIENT_FINANCE_SCOPE_DENIED";
