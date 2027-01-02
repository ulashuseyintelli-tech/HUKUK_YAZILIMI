'use client';

import { useRef, useState } from 'react';
import { Button, Spinner } from '@hukuk/ui';
import { Building2, X } from 'lucide-react';
import { api, type AddressFromQueryDTO, type AddressNoticeDTO, type InstitutionLetterDTO, type RegistryDecisionDTO } from '@/lib/api';
import { toActionErrorMessage } from '@/lib/action-error';
import { INSTITUTION_NAMES } from '../InstitutionLetterList';
import { EMPTY_REGISTRY_EVIDENCE, RegistryEvidenceFields, enteredEvidence } from './RegistryEvidenceFields';
import { ResponseAddressFields } from './ResponseAddressFields';
import { ResponseOutcome } from './ResponseOutcome';

/** Kurum yazısının izlenmesi: taslak yazı gönderildi olarak, gönderilmiş yazı yanıtıyla kaydedilir. Program yazıyı kendisi göndermez. */
export function InstitutionLetterResponseModal({ letter, onClose, onSuccess }: { letter: InstitutionLetterDTO; onClose: () => void; onSuccess?: () => void }) {
  const draft = letter.status === 'DRAFT';
  const [sentMethod, setSentMethod] = useState('');
  const [notes, setNotes] = useState('');
  const [addresses, setAddresses] = useState<AddressFromQueryDTO[]>([]);
  const [evidence, setEvidence] = useState(EMPTY_REGISTRY_EVIDENCE);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [outcome, setOutcome] = useState<{ notices: AddressNoticeDTO[]; decision?: RegistryDecisionDTO }>();
  const sendingRef = useRef(false); // çift tıklama ikinci istek göndermez

  const finish = () => {
    onSuccess?.();
    onClose();
  };
  const close = () => {
    if (submitting) return;
    if (outcome) finish();
    else onClose();
  };

  const save = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      if (draft) {
        await api.markInstitutionLetterAsSent(letter.id, { sentMethod });
        finish();
        return;
      }
      const sentEvidence = letter.registryEvidence ? enteredEvidence(evidence) : {};
      const recorded = await api.markInstitutionLetterAsResponded(letter.id, {
        responseNotes: notes.trim() || undefined,
        addresses: addresses.filter((address) => address.fullAddress.trim()),
        ...sentEvidence,
      });
      const decision = recorded.registryDecision?.applied || Object.keys(sentEvidence).length ? recorded.registryDecision : undefined;
      if (recorded.addressNotices?.length || decision) setOutcome({ notices: recorded.addressNotices ?? [], decision });
      else finish();
    } catch (e) {
      setError(toActionErrorMessage(e, 'Kayıt yapılamadı.'));
    } finally {
      sendingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/50 z-50" onClick={close} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div role="dialog" aria-label="Kurum yazısı" className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[90vh] overflow-hidden">
          <div className="flex items-center justify-between p-4 border-b">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <Building2 className="w-5 h-5" />
              {INSTITUTION_NAMES[letter.institution]}: {letter.subject}
            </h2>
            <button onClick={close} aria-label="Kapat" className="p-1 hover:bg-gray-100 rounded">
              <X className="w-5 h-5" />
            </button>
          </div>

          {outcome ? (
            <ResponseOutcome notices={outcome.notices} decision={outcome.decision} onDone={finish} />
          ) : (
            <>
              <div className="p-4 overflow-y-auto max-h-[60vh] space-y-4">
                {draft ? (
                  <label className="block text-sm font-medium">
                    Gönderim yolu
                    <select value={sentMethod} onChange={(e) => setSentMethod(e.target.value)} className="w-full px-3 py-2 mt-1 border rounded-lg">
                      <option value="">Seçin</option>
                      <option value="Posta">Posta</option>
                      <option value="KEP">KEP</option>
                      <option value="Elden">Elden</option>
                    </select>
                    <span className="block mt-1 font-normal text-gray-600">Program yazıyı göndermez; gönderdiğinizi kaydeder.</span>
                  </label>
                ) : (
                  <>
                    {letter.addressNotice && <p className="p-3 text-sm rounded-lg border border-amber-200 bg-amber-50 text-amber-900">{letter.addressNotice}</p>}
                    {letter.registryEvidence && <RegistryEvidenceFields notice={letter.registryEvidence} value={evidence} onChange={setEvidence} />}
                    <ResponseAddressFields addresses={addresses} onChange={setAddresses} />
                    <label className="block text-sm font-medium">
                      Yanıt notu
                      <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="w-full px-3 py-2 mt-1 border rounded-lg resize-none" />
                    </label>
                  </>
                )}
                {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
              </div>
              <div className="flex justify-end gap-2 p-4 border-t bg-gray-50">
                <Button variant="outline" onClick={close} disabled={submitting}>İptal</Button>
                <Button onClick={save} disabled={submitting || (draft && !sentMethod)}>
                  {submitting ? <Spinner size="sm" /> : draft ? 'Gönderildi Olarak Kaydet' : 'Yanıtı Kaydet'}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
