import type { AddressChangeDTO } from "@/lib/api";
import { legalStatusLabels } from "../address-source";

const EVENT_LABELS: Record<AddressChangeDTO["event"], string> = {
  TEXT_CHANGED: "Adres metni değişti",
  VERIFIED: "Doğrulandı",
  VERIFICATION_REMOVED: "Doğrulama kaldırıldı",
  ELIGIBILITY_DECIDED: "Elverişlilik kararı yazıldı",
  ELIGIBILITY_CLEARED: "Elverişlilik kararı kalktı",
  DELETED: "Adres silindi",
};

/** Adres geçmişinin bir satırı: olay, zaman, yapan ve satırın olaydan önceki hâli. */
export function AddressChangeItem({ change }: { change: AddressChangeDTO }) {
  const actor = change.actorUserId ? change.actorName ?? "Bilinmeyen kullanıcı" : change.event === "DELETED" ? "Yapan kayıtlı değil" : "Kurum yanıtı";
  return (
    <li>
      <div>{EVENT_LABELS[change.event]} · {new Date(change.createdAt).toLocaleString("tr-TR")} · {actor}</div>
      <div className="text-gray-600">
        {change.event === "DELETED" ? "Son hâli" : "Önceki"}: {[change.street, change.district, change.city].filter(Boolean).join(", ")}
        {change.verified && " (doğrulanmıştı)"}
        {change.recordedOrigin && `; kurum yanıtından: ${change.recordedOrigin}`}
        {change.eligibilityBasis && `; ${legalStatusLabels({ serviceEligibility: change.serviceEligibility, tk21_2Eligibility: change.tk21_2Eligibility }).join(", ")}; önceki kararın gerekçesi: ${change.eligibilityBasis}`}
      </div>
    </li>
  );
}
