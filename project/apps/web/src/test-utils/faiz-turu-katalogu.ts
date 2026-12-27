/**
 * Yalnız test: sunucunun gerçek faiz türü listesi. Testler ikinci bir liste tutmaz; sunucu listesi değişirse testler onu görür.
 */
import { INTEREST_TYPE_CATALOG, UNSUPPORTED_INTEREST_CLAIMS } from "../../../api/src/modules/interest-engine/supported-types/interest-type-catalog";
import { FX_CLAIM_FORM_OPTIONS, FX_TL_EQUIVALENT_WARNING } from "../../../api/src/modules/case/fx-claim/fx-claim";
import type { InterestTypeCatalog } from "@/lib/interest-type-catalog";

export const faizTuruKatalogu = JSON.parse(
  JSON.stringify({ turler: INTEREST_TYPE_CATALOG, hesaplanmayanlar: UNSUPPORTED_INTEREST_CLAIMS, dovizTalepBicimleri: FX_CLAIM_FORM_OPTIONS, dovizTlKarsiligiUyarisi: FX_TL_EQUIVALENT_WARNING }),
) as InterestTypeCatalog;
