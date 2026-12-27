"use client";

import { useState } from "react";
import { Plus, MapPin, ChevronDown, ChevronUp, Lightbulb, AlertCircle, ShieldCheck } from "lucide-react";
import { Button } from "@hukuk/ui";
import { AddressDTO, AddressJustification, api, DebtorDetailDTO } from "@/lib/api";
import { AddressCard } from "./AddressCard";
import { AddressFormModal } from "./modals/AddressFormModal";
import { AddressHistoryModal } from "./modals/AddressHistoryModal";
import { AddressEligibilityModal } from "./modals/AddressEligibilityModal";
import { DeletedAddressesModal } from "./modals/DeletedAddressesModal";
import { COMPANY_NEXT_STEP, confirmAddressSelection, isUsableByDefault } from "./address-source";
import { ForeignAddressReasonModal } from "./ForeignAddressReason";

type DebtorPersonType = "NATURAL" | "LEGAL";

/** MERNİS / MERSİS ile gerçek bağlantı yok; sunucu da aynı nedenle 503 döner ve hiçbir alan yazmaz (Y-30). */
const REGISTRY_UNAVAILABLE_REASON = "Kurum bağlantısı kurulu değil";

interface AddressListSectionProps {
  debtorId: string;
  caseDebtorId: string;
  addresses: AddressDTO[];
  selectedAddressId?: string;
  /** Sunucunun seçili adres uyarısı */
  selectionWarning?: string;
  selectionJustification?: DebtorDetailDTO["selectedAddressJustification"];
  debtorType?: DebtorPersonType;
  /** Özel hukuk tüzel kişisi; kamu kurumu değildir. Bilinmiyorsa yol yazılmaz. */
  isCompany?: boolean;
  identityNo?: string; // TCKN or VKN
  readOnly?: boolean;
  onUpdate: () => void;
  // DBND-D6A-1: düzenleme hangi dosyadan tetiklendi (paylaşılan Debtor.id'de cross-file
  // alert'te kendi dosyanı hariç tutmak için). Yalnız update payload'ına geçer.
  sourceCaseId?: string;
}

export function AddressListSection({
  debtorId,
  caseDebtorId,
  addresses,
  selectedAddressId,
  selectionWarning,
  selectionJustification,
  debtorType,
  isCompany = false,
  identityNo,
  readOnly = false,
  onUpdate,
  sourceCaseId,
}: AddressListSectionProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [eligibilityAddress, setEligibilityAddress] = useState<AddressDTO | null>(null);
  const [editingAddress, setEditingAddress] = useState<AddressDTO | null>(null);
  const [historyAddressId, setHistoryAddressId] = useState<string | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [reasonAddress, setReasonAddress] = useState<AddressDTO | null>(null);

  const handleSetActive = (address: AddressDTO) => {
    if (readOnly) return;
    if (address.ownAddress === "OTHER_OR_UNCLEAR") setReasonAddress(address); // gerekçe ve dayanak istenir (R06b S21 K6)
    else if (confirmAddressSelection(address)) void activate(address.id);
  };

  const activate = async (addressId: string, justification?: AddressJustification) => {
    setReasonAddress(null);
    try {
      await (justification ? api.setActiveAddress(caseDebtorId, addressId, justification) : api.setActiveAddress(caseDebtorId, addressId));
      onUpdate();
    } catch (err: any) {
      alert(err.message || "Aktif adres değiştirilemedi");
    }
  };

  const handleDelete = async (addressId: string) => {
    if (readOnly) return;
    if (!confirm("Bu adresi silmek istediğinize emin misiniz?")) return;
    
    try {
      await api.deleteAddress(addressId);
      onUpdate();
    } catch (err: any) {
      alert(err.message || "Adres silinemedi");
    }
  };

  const handleEdit = (address: AddressDTO) => {
    if (readOnly) return;
    setEditingAddress(address);
    setIsFormOpen(true);
  };

  const handleFormClose = () => {
    setIsFormOpen(false);
    setEditingAddress(null);
  };

  const handleFormSave = () => {
    handleFormClose();
    onUpdate();
  };

  // Sort: active first, then by priority
  const sortedAddresses = [...addresses].sort((a, b) => {
    if (a.id === selectedAddressId) return -1;
    if (b.id === selectedAddressId) return 1;
    const priorityOrder = { HIGH: 0, MEDIUM: 1, LOW: 2 };
    return priorityOrder[a.legalPriority] - priorityOrder[b.legalPriority];
  });

  // Check if any address needs verification
  const hasUnverifiedAddresses = addresses.some(
    a => (a.type === "MERNIS" || a.type === "LEGAL_CENTER") && 
         (!a.verified || a.verificationStatus === "OUTDATED")
  );

  // Tebligat Kanunu'na göre öneri hesapla
  const getRecommendation = (): { type: "success" | "warning" | "info"; message: string } | null => {
    if (addresses.length === 0) return null;
    
    const activeAddress = addresses.find(a => a.id === selectedAddressId);
    // Başkasına ait ya da elverişsiz adres "mevcut" sayılmaz ve ona tebligat önerilmez (ADR-3)
    const usable = addresses.filter(isUsableByDefault);
    const hasVerifiedAddress = usable.some(a => a.verified);
    
    // Tüzel kişi için öneriler
    if (debtorType === "LEGAL") {
      const hasLegalCenter = usable.some(a => a.type === "LEGAL_CENTER");
      const hasBranch = usable.some(a => a.type === "BUSINESS_BRANCH");
      const hasKep = usable.some(a => a.type === "KEP");
      
      if (!hasLegalCenter) {
        return {
          type: "warning",
          message: "TK m.12: Tüzel kişilere öncelikle Ticaret Sicili merkez adresine tebligat yapılmalıdır."
        };
      }
      
      if (activeAddress && activeAddress.type !== "LEGAL_CENTER" && hasLegalCenter) {
        return {
          type: "info",
          message: "Öneri: Ticaret Sicili merkez adresi mevcut. TK m.12'ye göre öncelikli olarak bu adrese tebligat yapılması önerilir."
        };
      }
      
      if (hasLegalCenter && !hasBranch && !hasKep) {
        return {
          type: "success",
          message: `✓ TK m.12 uyumlu: Ticaret Sicili merkez adresi mevcut. İade halinde: ${isCompany ? COMPANY_NEXT_STEP : "sonraki tebligat yolunu avukat belirlesin."}`
        };
      }
    }
    
    // Gerçek kişi için öneriler
    if (debtorType === "NATURAL") {
      const hasMernis = usable.some(a => a.type === "MERNIS");
      
      if (!hasMernis) {
        return {
          type: "warning",
          message: "TK m.10: Gerçek kişilere öncelikle MERNİS yerleşim yeri adresine tebligat yapılmalıdır."
        };
      }
      
      if (activeAddress && activeAddress.type !== "MERNIS" && hasMernis) {
        return {
          type: "info",
          message: "Öneri: MERNİS adresi mevcut. TK m.10'a göre öncelikli olarak bu adrese tebligat yapılması önerilir."
        };
      }
      
      if (hasMernis) {
        // TK 21/2 yalnız adres için kayıtlı kararla söylenir (ADR-3)
        return usable.some(a => a.type === "MERNIS" && a.canApply21_2)
          ? { type: "success", message: "MERNİS adresi mevcut; TK 21/2 uygulanabilir kararı kayıtlı." }
          : { type: "info", message: "MERNİS adresi mevcut; TK 21/2 uygulanabilir kararı kayıtlı değil. Karar adres kartından girilir." };
      }
    }
    
    // Genel öneriler
    if (usable.length === 0) {
      return { type: "warning", message: "Tebligat için kendiliğinden kullanılabilecek adres yok: adresler elverişsiz ya da borçluya ait sayılmıyor." };
    }
    if (!hasVerifiedAddress && addresses.length > 0) {
      return {
        type: "info",
        message: "Öneri: Adreslerden en az birinin doğrulanması (MERNİS/Ticaret Sicili sorgusu) önerilir."
      };
    }
    
    return null;
  };

  const recommendation = getRecommendation();

  return (
    <div className="border rounded-lg bg-white">
      {/* Header */}
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full flex items-center justify-between p-3 hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <MapPin className="w-4 h-4 text-gray-500" />
          <span className="font-medium text-sm">Adresler</span>
          <span className="text-xs text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded">
            {addresses.length}
          </span>
        </div>
        {isExpanded ? (
          <ChevronUp className="w-4 h-4 text-gray-400" />
        ) : (
          <ChevronDown className="w-4 h-4 text-gray-400" />
        )}
      </button>

      {/* Content */}
      {isExpanded && (
        <div className="p-3 pt-0 space-y-3">
          {/* Tebligat Kanunu Öneri Kutusu */}
          {recommendation && (
            <div
              className={`p-3 rounded-lg text-sm flex items-start gap-2 ${
                recommendation.type === "success"
                  ? "bg-emerald-50 border border-emerald-200 text-emerald-700"
                  : recommendation.type === "warning"
                  ? "bg-amber-50 border border-amber-200 text-amber-700"
                  : "bg-blue-50 border border-blue-200 text-blue-700"
              }`}
            >
              {recommendation.type === "warning" ? (
                <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              ) : (
                <Lightbulb className="w-4 h-4 flex-shrink-0 mt-0.5" />
              )}
              <span>{recommendation.message}</span>
            </div>
          )}

          {selectionWarning && (
            <div role="status" className="p-3 rounded-lg text-sm flex items-start gap-2 bg-amber-50 border border-amber-200 text-amber-700">
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <span>{selectionWarning}</span>
            </div>
          )}

          {selectionJustification && (
            <p className="text-xs text-gray-600">
              Seçim gerekçesi: {selectionJustification.addressReason}. Dayanak: {selectionJustification.addressBasis}.
            </p>
          )}

          {/* Address List */}
          {readOnly && (
            <div className="p-2 rounded bg-gray-50 border border-gray-200 text-xs text-gray-600">
              Pasif kayit: adres islemleri salt okunur.
            </div>
          )}

          {sortedAddresses.length === 0 ? (
            <div className="text-center py-6 text-gray-500 text-sm">
              Henüz adres eklenmemiş
            </div>
          ) : (
            <div className="space-y-2">
              {sortedAddresses.map((address) => (
                <AddressCard
                  key={address.id}
                  address={address}
                  isActive={address.id === selectedAddressId}
                  onSetActive={readOnly ? undefined : () => handleSetActive(address)}
                  onEdit={readOnly ? undefined : () => handleEdit(address)}
                  onDelete={readOnly ? undefined : () => handleDelete(address.id)}
                  onViewHistory={() => setHistoryAddressId(address.id)}
                  onEligibility={() => setEligibilityAddress(address)}
                  verifyUnavailableReason={readOnly ? undefined : REGISTRY_UNAVAILABLE_REASON}
                />
              ))}
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              className="flex-1"
              onClick={() => setIsFormOpen(true)}
              disabled={readOnly}
            >
              <Plus className="w-4 h-4 mr-1" />
              Yeni Adres
            </Button>
            <Button variant="outline" size="sm" onClick={() => setShowDeleted(true)}>
              Silinen adresler
            </Button>
            
            {hasUnverifiedAddresses && identityNo && (
              <Button
                variant="outline"
                size="sm"
                disabled
                aria-describedby={`registry-unavailable-${caseDebtorId}`}
              >
                <ShieldCheck className="w-4 h-4 mr-1" />
                Tümünü Doğrula
              </Button>
            )}
          </div>
          {hasUnverifiedAddresses && identityNo && (
            <p id={`registry-unavailable-${caseDebtorId}`} className="text-xs text-gray-600">
              {REGISTRY_UNAVAILABLE_REASON}. MERNİS / MERSİS doğrulaması yapılamaz.
            </p>
          )}
        </div>
      )}

      {/* Form Modal */}
      {isFormOpen && !readOnly && (
        <AddressFormModal
          isOpen={isFormOpen}
          onClose={handleFormClose}
          onSave={handleFormSave}
          debtorId={debtorId}
          address={editingAddress}
          debtorType={debtorType}
          sourceCaseId={sourceCaseId}
        />
      )}

      {eligibilityAddress && (
        <AddressEligibilityModal
          address={eligibilityAddress}
          readOnly={readOnly}
          onClose={() => setEligibilityAddress(null)}
          onSaved={() => {
            setEligibilityAddress(null);
            onUpdate();
          }}
        />
      )}

      {reasonAddress && (
        <ForeignAddressReasonModal address={reasonAddress} onClose={() => setReasonAddress(null)} onConfirm={(justification) => void activate(reasonAddress.id, justification)} />
      )}

      {showDeleted && <DeletedAddressesModal debtorId={debtorId} onClose={() => setShowDeleted(false)} />}

      {/* History Modal */}
      {historyAddressId && (
        <AddressHistoryModal
          isOpen={!!historyAddressId}
          onClose={() => setHistoryAddressId(null)}
          addressId={historyAddressId}
        />
      )}
    </div>
  );
}
