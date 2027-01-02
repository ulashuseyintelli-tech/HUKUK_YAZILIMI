import { useEffect, useState } from "react";
import { api } from "@/lib/api";

/** Sunucunun ret nedeniyle aynı metin (API: CASE_TASK_CREATE_NOT_ALLOWED). */
export const CASE_TASK_CREATE_DENIED = "Dosyaya bağlı görev açma izniniz yok. Bu izni büro yöneticisi kişi kartınızdan verir.";

/**
 * Owner kararı 27.12.2026, soru 5: dosyaya bağlı görev açmak kişi bazında ayrı izin ister. `true` yalnız sunucu "iznin yok" dediğinde
 * döner; yanıt gelmediyse ekran izin UYDURMAZ, seçeneği açık bırakır ve kararı uç verir (reddin nedeni ekranda yazılır).
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - app/(dashboard)/cases/[id]/page.tsx → "Manuel Görev Ekle" ve "Adres İş Akışını Başlat" düğmeleri
 * - app/(dashboard)/tasks/page.tsx → görev penceresindeki "İlgili Dosya" seçimi
 * </remarks>
 */
export function useCaseTaskCreateDenied(actorId: string | undefined): boolean {
  const [answer, setAnswer] = useState<{ actorId: string; denied: boolean } | null>(null);
  useEffect(() => {
    if (!actorId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get<{ caseTaskCreate?: { allowed?: unknown } }>("/office/view-scope");
        if (!cancelled) setAnswer({ actorId, denied: res?.data?.caseTaskCreate?.allowed === false });
      } catch { /* okunamadı: kararı uç verir */ }
    })();
    return () => { cancelled = true; };
  }, [actorId]);
  return !!actorId && answer?.actorId === actorId && answer.denied;
}
