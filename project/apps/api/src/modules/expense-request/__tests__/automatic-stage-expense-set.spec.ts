import { checkStageExpenseIdempotencyKey } from '../stage-expense-idempotency';
import { checkUserExpenseIdempotencyKey, IDEMPOTENCY_KEY_RESERVED } from '../user-expense-idempotency';
import {
  AUTOMATION_EXPENSE_SET_METADATA_KEY,
  automationExpenseSetMetadata,
  readAutomationExpenseSetMarker,
  stageTransitionIdempotencyKey,
} from '../automatic-stage-expense-set';

/**
 * Otomatik aşama masraf seti — geçiş işareti ve geçişe bağlı istek anahtarı (F06 R03 PR-2). Saf yardımcılar.
 * Anahtar aşama geçişi satırının kimliğinden türetilir (zaman penceresi / benzerlik yok); işaretsiz satır set beklemez.
 */
describe('otomatik aşama masraf seti — geçiş işareti ve anahtar', () => {
  it('olaysız geçişin anahtarı satır kimliğine bağlıdır: aynı geçiş aynı anahtar, farklı geçiş farklı anahtar', () => {
    expect(stageTransitionIdempotencyKey('gecis-1')).toBe('automation:STAGE_TRANSITION:gecis-1');
    expect(stageTransitionIdempotencyKey('gecis-1')).toBe(stageTransitionIdempotencyKey('gecis-1'));
    expect(stageTransitionIdempotencyKey('gecis-1')).not.toBe(stageTransitionIdempotencyKey('gecis-2'));
  });

  it('anahtar servis sözleşmesine uyar; kullanıcı uçlarında AYRILMIŞ önek olduğu için reddedilir', () => {
    const key = stageTransitionIdempotencyKey('clxxxxxxxxxxxxxxxxxxxxxxxx');
    expect(checkStageExpenseIdempotencyKey(key)).toEqual({ ok: true, key });
    expect(checkUserExpenseIdempotencyKey(key, { required: false })).toMatchObject({ ok: false, code: IDEMPOTENCY_KEY_RESERVED });
  });

  it('olaysız geçiş işareti anahtar TAŞIMAZ (kimlikten türetilir); olay geçişi olayın anahtarını taşır', () => {
    expect(automationExpenseSetMetadata('SEIZURE')).toEqual({ [AUTOMATION_EXPENSE_SET_METADATA_KEY]: { stageCode: 'SEIZURE' } });
    expect(readAutomationExpenseSetMarker({ id: 'gecis-1', metadata: automationExpenseSetMetadata('SEIZURE') })).toEqual({
      stageCode: 'SEIZURE', idempotencyKey: 'automation:STAGE_TRANSITION:gecis-1',
    });
    expect(readAutomationExpenseSetMarker({ id: 'gecis-1', metadata: automationExpenseSetMetadata('RE_NOTIFICATION', 'automation:NOTIFICATION_EXPIRED:olay-1') })).toEqual({
      stageCode: 'RE_NOTIFICATION', idempotencyKey: 'automation:NOTIFICATION_EXPIRED:olay-1',
    });
  });

  it.each([
    ['metadata yok (eski satır)', null],
    ['metadata başka içerik', { baska: 1 }],
    ['metadata dizi', []],
    ['işaret nesne değil', { automationExpenseSet: 'SEIZURE' }],
    ['aşama kodu yok', { automationExpenseSet: {} }],
    ['aşama kodu metin değil', { automationExpenseSet: { stageCode: 7 } }],
    ['anahtar ayrılmış önekle başlamıyor', { automationExpenseSet: { stageCode: 'SEIZURE', idempotencyKey: 'kullanici-anahtari' } }],
    ['anahtar metin değil', { automationExpenseSet: { stageCode: 'SEIZURE', idempotencyKey: 5 } }],
  ])('işaret okunamıyorsa set beklenmez: %s', (_label, metadata) => {
    expect(readAutomationExpenseSetMarker({ id: 'gecis-1', metadata })).toBeNull();
  });
});
