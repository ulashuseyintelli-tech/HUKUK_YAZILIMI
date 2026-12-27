'use client';

import { useRef, useState } from 'react';
import { Button, Spinner } from '@hukuk/ui';
import { 
  Database, 
  CheckCircle2, 
  XCircle,
  AlertTriangle,
  X
} from 'lucide-react';
import { api, UyapQueryDTO, AddressFromQueryDTO, AddressNoticeDTO, RegistryDecisionDTO } from '@/lib/api';
import { EMPTY_REGISTRY_EVIDENCE, RegistryEvidenceFields, enteredEvidence } from './RegistryEvidenceFields';
import { ResponseAddressFields } from './ResponseAddressFields';
import { ResponseOutcome } from './ResponseOutcome';

interface UyapQueryResponseModalProps {
  open: boolean;
  onClose: () => void;
  query: UyapQueryDTO;
  onSuccess?: () => void;
}

type ResponseStatus = 'COMPLETED' | 'FAILED' | 'NO_RESULT';

export function UyapQueryResponseModal({
  open,
  onClose,
  query,
  onSuccess,
}: UyapQueryResponseModalProps) {
  const [status, setStatus] = useState<ResponseStatus>('COMPLETED');
  const [errorMessage, setErrorMessage] = useState('');
  const [addresses, setAddresses] = useState<AddressFromQueryDTO[]>([]);
  const [evidence, setEvidence] = useState(EMPTY_REGISTRY_EVIDENCE);
  const [submitting, setSubmitting] = useState(false);
  const sendingRef = useRef(false); // çift tıklama ikinci istek göndermez
  // Sonuç kaydedildi ama bazı adresler doğrulanmadı: nedenleri kullanıcı kapatana kadar görünür.
  const [notices, setNotices] = useState<AddressNoticeDTO[]>([]);
  const [decision, setDecision] = useState<RegistryDecisionDTO>(); // soru 24-B: karar yazıldı ya da neden yazılmadı
  const recordedWithNotes = notices.length > 0 || !!decision;

  const finish = () => {
    onSuccess?.();
    onClose();
  };
  const close = () => {
    if (submitting) return; // kayıt sürerken kapanırsa doğrulanmama nedeni görülmez
    if (recordedWithNotes) finish();
    else onClose();
  };

  const handleSubmit = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
      setSubmitting(true);
      const validAddresses = addresses.filter(a => a.fullAddress.trim());
      const sentEvidence = enteredEvidence(evidence);
      
      // Sunucu sonucu ve adresleri tek işlemde kaydeder; adresler ikinci kez gönderilmez (R03D-09)
      const recorded = await api.recordUyapQueryResponse(query.id, {
        status,
        errorMessage: status === 'FAILED' ? errorMessage : undefined,
        addresses: status === 'COMPLETED' ? validAddresses : undefined,
        ...(status === 'COMPLETED' && query.registryEvidence ? sentEvidence : {}),
      });
      
      // Liste yenilemesi pencereyi kaldırabildiği için bildirim varken kapanışa bırakılır.
      const shown = recorded.registryDecision?.applied || Object.keys(sentEvidence).length ? recorded.registryDecision : undefined;
      if (recorded.addressNotices?.length || shown) {
        setNotices(recorded.addressNotices ?? []);
        setDecision(shown);
      } else finish();
    } catch (error: any) {
      alert(error.message || 'Sonuç kaydedilemedi');
    } finally {
      sendingRef.current = false;
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <>
      <div className="fixed inset-0 bg-black/50 z-50" onClick={close} />
      
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] overflow-hidden">
          <div className="flex items-center justify-between p-4 border-b">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <Database className="w-5 h-5" />
              UYAP Sorgu Sonucu - {query.queryCode}
            </h2>
            <button onClick={close} aria-label="Kapat" className="p-1 hover:bg-gray-100 rounded">
              <X className="w-5 h-5" />
            </button>
          </div>

          {recordedWithNotes ? (
            <ResponseOutcome notices={notices} decision={decision} onDone={finish} />
          ) : (
          <>
          <div className="p-4 overflow-y-auto max-h-[60vh] space-y-4">
            {/* Status Selection */}
            <div className="space-y-2">
              <label className="text-sm font-medium">Sonuç Durumu</label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setStatus('COMPLETED')}
                  className={`flex-1 flex items-center justify-center gap-1 px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${
                    status === 'COMPLETED'
                      ? 'bg-green-500 text-white border-green-500'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4" />
                  Tamamlandı
                </button>
                <button
                  type="button"
                  onClick={() => setStatus('NO_RESULT')}
                  className={`flex-1 flex items-center justify-center gap-1 px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${
                    status === 'NO_RESULT'
                      ? 'bg-amber-500 text-white border-amber-500'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <AlertTriangle className="w-4 h-4" />
                  Sonuç Yok
                </button>
                <button
                  type="button"
                  onClick={() => setStatus('FAILED')}
                  className={`flex-1 flex items-center justify-center gap-1 px-3 py-2 rounded-lg border text-sm font-medium transition-colors ${
                    status === 'FAILED'
                      ? 'bg-red-500 text-white border-red-500'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <XCircle className="w-4 h-4" />
                  Başarısız
                </button>
              </div>
            </div>

            {/* Error Message */}
            {status === 'FAILED' && (
              <div className="space-y-2">
                <label className="text-sm font-medium">Hata Mesajı</label>
                <textarea
                  value={errorMessage}
                  onChange={(e) => setErrorMessage(e.target.value)}
                  placeholder="Hata açıklaması..."
                  rows={2}
                  className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 resize-none"
                />
              </div>
            )}

            {/* Addresses */}
            {status === 'COMPLETED' && (
              <div className="space-y-3">
                {query.addressNotice && (
                  <p className="p-3 text-sm rounded-lg border border-amber-200 bg-amber-50 text-amber-900">{query.addressNotice}</p>
                )}
                {query.registryEvidence && <RegistryEvidenceFields notice={query.registryEvidence} value={evidence} onChange={setEvidence} />}
                <ResponseAddressFields addresses={addresses} onChange={setAddresses} />
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 p-4 border-t bg-gray-50">
            <Button variant="outline" onClick={onClose} disabled={submitting}>
              İptal
            </Button>
            <Button onClick={handleSubmit} disabled={submitting}>
              {submitting ? <Spinner size="sm" /> : 'Sonucu Kaydet'}
            </Button>
          </div>
          </>
          )}
        </div>
      </div>
    </>
  );
}
