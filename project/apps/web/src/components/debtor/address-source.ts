import { AddressSourceLabels, type AddressSource } from "@/lib/api";

/** Kurum adı taşıyan kaynak (MERNİS, MERSİS, UYAP ve UYAP alt sorguları). Etikettir; tek başına kurum yanıtı kanıtı değildir (Y-30). */
export const isRegistrySource = (source?: string): boolean =>
  !!source && (source === "MERNIS" || source === "MERSIS" || source.startsWith("UYAP"));

/** Adres kaynağının görünen adı; listede olmayan kayıtlı kaynak boş kalmaz. */
export const addressSourceLabel = (source: string): string => AddressSourceLabels[source as AddressSource] ?? source;
