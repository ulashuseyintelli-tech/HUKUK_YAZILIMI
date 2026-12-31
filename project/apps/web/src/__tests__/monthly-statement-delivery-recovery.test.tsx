import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MonthlyStatementDeliveryRecovery, type MonthlyDeliveryRow } from '@/components/client-accounting/MonthlyStatementDeliveryRecovery';

const mocks = vi.hoisted(() => ({ recover: vi.fn(), reopen: vi.fn(), get: vi.fn() }));
vi.mock('@/lib/api/client-statement', async (original) => ({ ...await original<typeof import('@/lib/api/client-statement')>(),
  clientStatementApi: { recoverMonthlyDelivery: mocks.recover, reopenMonthlyDelivery: mocks.reopen, get: mocks.get } }));
const row: MonthlyDeliveryRow = { statementId: 'statement-1', periodKey: '2026-10', attempts: 1, nextRetryAt: null, state: 'RETRY_ELIGIBLE', canRecover: true };

describe('CL-R07 monthly delivery operator boundary', () => {
  beforeEach(() => { mocks.recover.mockReset(); mocks.reopen.mockReset(); });
  afterEach(cleanup);

  it('missing backend evidence is unknown, never an empty successful list', () => {
    render(<MonthlyStatementDeliveryRecovery onRefresh={async () => {}} />);
    expect(screen.getByRole('status').textContent).toContain('Aylık teslim durumu doğrulanamadı.');
    expect(screen.queryByText('Aylık teslim kaydı yok.')).toBeNull(); expect(screen.queryByRole('button')).toBeNull();
  });

  it('uncertain and exhausted deliveries expose their boundary without a resend button', () => {
    render(<MonthlyStatementDeliveryRecovery rows={[{ ...row, state: 'RECONCILIATION_REQUIRED', canRecover: false },
      { ...row, statementId: 'other', state: 'EXHAUSTED', canRecover: false }]} onRefresh={async () => {}} />);
    expect(document.body.contains(screen.getByText(/Sonuç belirsiz/))).toBe(true); expect(document.body.contains(screen.getByText(/Deneme sınırı doldu/))).toBe(true);
    expect(screen.queryByRole('button')).toBeNull(); expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('double click cannot issue two recoveries and sends only the statement identity', async () => {
    let complete!: (value: unknown) => void;
    mocks.recover.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const refresh = vi.fn().mockResolvedValue(undefined);
    render(<MonthlyStatementDeliveryRecovery rows={[row]} onRefresh={refresh} />);
    const button = screen.getByRole('button', { name: 'Güvenli tekrar' }); fireEvent.click(button); fireEvent.click(button);
    expect(mocks.recover).toHaveBeenCalledTimes(1); expect(mocks.recover).toHaveBeenCalledWith('statement-1');
    await act(async () => complete({ enabled: true, target: { outcome: 'DELIVERED' } }));
    expect(document.body.contains(await screen.findByText('Sağlayıcı kabulü kaydedildi.'))).toBe(true); expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('reconciliation is displayed as send-free evidence repair', async () => {
    mocks.recover.mockResolvedValue({ enabled: true, target: { outcome: 'RECONCILED' } });
    render(<MonthlyStatementDeliveryRecovery rows={[{ ...row, state: 'RECONCILE_SENT' }]} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Kanıtı uzlaştır' }));
    expect(document.body.contains(await screen.findByText(/Gönderim kanıtı uzlaştırıldı; yeni e-posta gönderilmedi/))).toBe(true);
  });

  it('403 remains a visible denial, never success or an empty list', async () => {
    mocks.recover.mockRejectedValue({ response: { status: 403, data: { message: 'Yetki reddedildi' } } });
    render(<MonthlyStatementDeliveryRecovery rows={[row]} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Güvenli tekrar' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Yetki reddedildi'));
    expect(screen.queryByText('Aylık teslim kaydı yok.')).toBeNull(); expect(screen.queryByText('Sağlayıcı kabulü kaydedildi.')).toBeNull();
  });

  it('ortak dosyanın toplam faizini taşıyan ekstre gönderilmeyince nedeni yazar; "ulaşmış olabilir" demez', async () => {
    const target = { outcome: 'RECONCILIATION_REQUIRED', reason: 'statement-renewal-required' };
    mocks.recover.mockResolvedValue({ enabled: true, target }); mocks.reopen.mockResolvedValue({ enabled: true, target });
    const rows: MonthlyDeliveryRow[] = [row, { ...row, statementId: 'kapali', attempts: 3, state: 'EXHAUSTED', canRecover: false, canReopen: true }];
    render(<MonthlyStatementDeliveryRecovery rows={rows} onRefresh={async () => {}} />);
    for (const start of ['Güvenli tekrar', 'Yeniden aç ve gönder']) {
      fireEvent.click(screen.getByRole('button', { name: start }));
      if (start !== 'Güvenli tekrar') fireEvent.click(screen.getByRole('button', { name: 'Göndermeyi onayla' }));
      await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Bu işlemde e-posta gönderilmedi: .*birden çok müvekkilli bir dosyanın toplam faizini.*yenileyin/));
      expect(screen.getByRole('status').textContent).not.toMatch(/ulaşmış olabilir|belirsiz/);
    }
    expect(mocks.reopen).toHaveBeenCalledTimes(1);
  });

  it('refresh failure preserves the mutation result and cannot silently send again', async () => {
    mocks.recover.mockResolvedValue({ enabled: true, target: { outcome: 'RECONCILIATION_REQUIRED' } });
    render(<MonthlyStatementDeliveryRecovery rows={[row]} onRefresh={async () => { throw new Error('refresh failure'); }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Güvenli tekrar' }));
    expect(document.body.contains(await screen.findByText(/Güncel görünüm yenilenemedi; tekrar gönderim başlatmadan listeyi yenileyin/))).toBe(true);
    expect(mocks.recover).toHaveBeenCalledTimes(1);
  });
});

describe('F07 K14 — kapanan aylık teslimi yetkili yeniden açar', () => {
  beforeEach(() => { mocks.recover.mockReset(); mocks.reopen.mockReset(); });
  afterEach(cleanup);
  const closed: MonthlyDeliveryRow = { ...row, attempts: 3, state: 'EXHAUSTED', canRecover: false, canReopen: true, clientName: 'Deneme Müvekkil' };
  const open = (target: MonthlyDeliveryRow = closed, refresh = vi.fn().mockResolvedValue(undefined)) => {
    render(<MonthlyStatementDeliveryRecovery rows={[target]} onRefresh={refresh} />);
    fireEvent.click(screen.getByRole('button', { name: 'Yeniden aç ve gönder' }));
    return { refresh, confirm: screen.getByRole('group', { name: 'Yeniden açma onayı' }) };
  };

  it('kime, hangi dönem için ve kaç kez gideceği onaylanmadan hiçbir istek çıkmaz', () => {
    const { confirm } = open();
    expect(confirm.textContent).toContain('Deneme Müvekkil');
    expect(confirm.textContent).toContain('2026-10');
    expect(confirm.textContent).toContain('bir kez gönderilir');
    expect(confirm.textContent).toContain('kendiliğinden yeniden denemez');
    expect(mocks.reopen).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Vazgeç' }));
    expect(screen.queryByRole('group', { name: 'Yeniden açma onayı' })).toBeNull();
    expect(mocks.reopen).not.toHaveBeenCalled(); expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('onay çift tıklansa da tek istek gider; istekte yalnız ekstre kimliği vardır ve liste yenilenir', async () => {
    let complete!: (value: unknown) => void;
    mocks.reopen.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const { confirm, refresh } = open();
    const button = within(confirm).getByRole('button', { name: 'Göndermeyi onayla' });
    fireEvent.click(button); fireEvent.click(button);
    expect(mocks.reopen).toHaveBeenCalledTimes(1); expect(mocks.reopen).toHaveBeenCalledWith('statement-1');
    await act(async () => complete({ enabled: true, target: { outcome: 'DELIVERED' } }));
    expect(document.body.contains(await screen.findByText('Sağlayıcı kabulü kaydedildi.'))).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1); expect(mocks.recover).not.toHaveBeenCalled();
  });

  it.each([
    ['gönderilemedi', { enabled: true, target: { outcome: 'FAILED' } }, /Gönderilemedi; teslim yine kapalı/],
    ['belirsiz', { enabled: true, target: { outcome: 'RECONCILIATION_REQUIRED' } }, /ulaşmış olabilir.*Sistem yeniden göndermez/],
    ['adres yok', { enabled: true, target: { outcome: 'SKIPPED_NO_RECIPIENT' } }, /e-posta adresi yok.*müvekkil kartına/],
    ['dönem teslimi var', { enabled: true, target: { outcome: 'SKIPPED_ALREADY_DELIVERED' } }, /başka bir ekstrenin gönderim kaydı var; ikinci gönderim yapılmadı/],
    ['kapalı değil', { enabled: true, target: { outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'delivery-not-closed' } }, /Teslim kapalı değil; gönderim yapılmadı/],
    ['başkası açmış', { enabled: true, target: { outcome: 'SKIPPED_LEDGER_CLAIM_LOST', reason: 'ledger-claim-lost' } }, /İşlem yapılmadı; güncel teslim durumunu kontrol edin/],
    ['özellik kapalı', { enabled: false, target: null }, /Aylık teslim kapalı; işlem yapılmadı/],
  ])('sonuç "%s" ise başarı gösterilmez, ne yapılacağı söylenir', async (_label, result, text) => {
    mocks.reopen.mockResolvedValue(result);
    const { confirm } = open();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Göndermeyi onayla' }));
    expect(document.body.contains(await screen.findByText(text))).toBe(true);
    expect(screen.queryByText('Sağlayıcı kabulü kaydedildi.')).toBeNull(); expect(mocks.reopen).toHaveBeenCalledTimes(1);
  });

  it('alıcısı değişmiş teslimde adresin önce doğrulanması istenir', () => {
    const { confirm } = open({ ...closed, state: 'RECIPIENT_CHANGED' });
    expect(document.body.contains(screen.getByText(/Alıcı adresi değişti/))).toBe(true);
    expect(confirm.textContent).toContain('önce müvekkil kartından doğrulayın');
  });

  it('gönderildiği kanıtlı teslim onay istemeden ve göndermeden uzlaştırılır', async () => {
    mocks.reopen.mockResolvedValue({ enabled: true, target: { outcome: 'RECONCILED' } });
    render(<MonthlyStatementDeliveryRecovery rows={[{ ...closed, state: 'RECONCILE_SENT' }]} onRefresh={async () => {}} />);
    expect(screen.queryByRole('button', { name: 'Yeniden aç ve gönder' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Kanıtı uzlaştır' }));
    expect(document.body.contains(await screen.findByText(/yeni e-posta gönderilmedi/))).toBe(true);
    expect(mocks.reopen).toHaveBeenCalledWith('statement-1'); expect(mocks.recover).not.toHaveBeenCalled();
  });

  it('yetki ya da koşul yoksa neden görünür, düğme çıkmaz; belirsiz sonuç sunucu yanlış bildirse de açılamaz', () => {
    render(<MonthlyStatementDeliveryRecovery rows={[
      { ...closed, statementId: 'a', canReopen: false, clientName: null }, { ...closed, statementId: 'b', state: 'RECIPIENT_MISSING', canReopen: false },
      { ...closed, statementId: 'c', state: 'PERIOD_DELIVERY_EXISTS', canReopen: false }, { ...closed, statementId: 'd', state: 'RECONCILIATION_REQUIRED' },
      { ...closed, statementId: 'e', state: 'SENT' }, { ...closed, statementId: 'f', state: 'IN_PROGRESS' }]} onRefresh={async () => {}} />);
    for (const text of [/Deneme sınırı doldu/, /e-posta adresi yok/, /başka bir ekstrenin gönderim kaydı var/, /Sonuç belirsiz/]) {
      expect(document.body.contains(screen.getByText(text))).toBe(true);
    }
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('403 görünür kalır; başarı ya da boş liste gösterilmez', async () => {
    mocks.reopen.mockRejectedValue({ response: { status: 403, data: { message: 'Yetki reddedildi' } } });
    const { confirm } = open();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Göndermeyi onayla' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Yetki reddedildi'));
    expect(screen.queryByText('Sağlayıcı kabulü kaydedildi.')).toBeNull();
  });
});

describe('S34 (A) / Y-61 — avukat onayı bekleyen, hiç gönderilmemiş aylık teslim', () => {
  beforeEach(() => { mocks.recover.mockReset(); mocks.reopen.mockReset(); mocks.get.mockReset().mockReturnValue(new Promise(() => {})); });
  afterEach(cleanup);
  const result = { enabled: true, target: { outcome: 'SKIPPED_OUTBOUND_DISABLED', reason: 'outbound-disabled' } };
  const waiting = 'Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi ve teslim bekliyor. Sistem yöneticisi gönderimi açtıktan sonra yeniden deneyin.';
  const unchanged = 'Gönderim kapalı; e-posta gönderilmedi, deneme hakkı düşmedi ve teslim durumu değişmedi. Sistem yöneticisi gönderimi açtıktan sonra yeniden deneyin.';
  /** Z1 sunucusu: hiç denenmemiş (0 deneme) ve bildirim satırı olmayan teslim. */
  const held: MonthlyDeliveryRow = { ...row, attempts: 0, state: 'NOT_STARTED', canRecover: false, canReopen: true, clientName: 'Deneme Müvekkil' };

  it.each([
    ['olağan tekrar', row, false, unchanged], ['kapanmış teslimi açma', { ...held, attempts: 3, state: 'EXHAUSTED' }, true, unchanged],
    ['bekleyen satırı açma', held, true, waiting],
  ])('%s: gönderimin kapalı olduğu söylenir; yalnız hiç denenmemiş teslim için "bekliyor" denir; istek yinelenmez', async (_label, target, reopen, text) => {
    (reopen ? mocks.reopen : mocks.recover).mockResolvedValue(result);
    render(<MonthlyStatementDeliveryRecovery rows={[target]} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByRole('button', { name: !reopen ? 'Güvenli tekrar' : target.attempts ? 'Yeniden aç ve gönder' : 'İncele ve onayla' }));
    if (reopen && !target.attempts) fireEvent.click(screen.getByRole('checkbox'));
    if (reopen) fireEvent.click(screen.getByRole('button', { name: target.attempts ? 'Göndermeyi onayla' : 'Onayla ve gönder' }));
    expect((await screen.findByRole('status')).textContent).toBe(text);
    expect(screen.queryByText(/İşlem yapılmadı|Sağlayıcı kabulü kaydedildi/)).toBeNull();
    expect(mocks.recover.mock.calls.length + mocks.reopen.mock.calls.length).toBe(1);
  });

  it.each([
    ['onaylayabilen', true, /hiç gönderilmedi; inceleyip onaylayabilirsiniz ·/],
    ['yetkisi olmayan', false, /hiç gönderilmedi ·/],
  ])('gönderim açıkken satır avukat onayı beklediğini yazar; kendiliğinden gönderileceğini söylemez (%s)', (_label, canReopen, text) => {
    render(<MonthlyStatementDeliveryRecovery rows={[{ ...held, canReopen }]} outboundDisabled={false} onRefresh={async () => {}} />);
    expect(screen.getByText(/Avukat onayı bekliyor/).textContent).toMatch(text);
    expect(screen.queryByText(/şu an kapalı|sonraki aylık koşu/)).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(canReopen ? 1 : 0);
  });

  it('gönderimin şu anki durumu bilinmiyorsa satır kapalı ya da açık olduğunu iddia etmez', () => {
    render(<MonthlyStatementDeliveryRecovery rows={[held]} onRefresh={async () => {}} />);
    expect(screen.getByText(/2026-10/).textContent).toContain('Avukat onayı bekliyor — hiç gönderilmedi;');
    expect(screen.queryByText(/şu an kapalı|sonraki aylık koşu/)).toBeNull();
  });

  it('gönderim kapalıyken hiç denenmemiş satır hem onay beklediğini hem gönderimin kapalı olduğunu yazar; durmuş (kapalı) teslim gibi yazılmaz', () => {
    render(<MonthlyStatementDeliveryRecovery rows={[held]} outboundDisabled onRefresh={async () => {}} />);
    expect(document.body.contains(screen.getByText(/Avukat onayı bekliyor — hiç gönderilmedi; gönderim şu an kapalı, açılınca onaylanabilir/))).toBe(true);
    expect(screen.queryByText(/teslim kapalı/)).toBeNull();
  });

  it('eski sunucu: denenmiş ama başlamadan durmuş teslimin metni değişmez; alıcı sorunu bekleme metniyle örtülmez', () => {
    render(<MonthlyStatementDeliveryRecovery rows={[{ ...held, attempts: 1 }, { ...held, statementId: 'b', state: 'RECIPIENT_MISSING', canReopen: false }]} onRefresh={async () => {}} />);
    expect(document.body.contains(screen.getByText(/Gönderim başlamadan durdu — teslim kapalı/))).toBe(true);
    expect(document.body.contains(screen.getByText(/e-posta adresi yok — teslim kapalı/))).toBe(true);
    expect(screen.queryByText(/bekliyor/)).toBeNull();
  });

  it('ekstre içeriği gösterilir; kutu işaretlenmeden istek çıkmaz, işaretlenince onay beyanıyla tek istek gider', async () => {
    mocks.get.mockResolvedValue({ id: 'statement-1', periodStart: '2026-09-30T21:00:00.000Z', periodEnd: '2026-10-31T20:59:59.999Z', openingBalance: '0', closingBalance: '777.43', currency: 'TRY', lines: [
      { id: 'l1', lineDate: '2026-10-05T09:00:00.000Z', lineType: 'CLIENT_PAYMENT', refType: 'ExpensePayment', refId: 'p1', debit: '0', credit: '777.43' }] });
    mocks.reopen.mockResolvedValue({ enabled: true, target: { outcome: 'DELIVERED' } });
    render(<MonthlyStatementDeliveryRecovery rows={[held]} onRefresh={async () => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'İncele ve onayla' }));
    const panel = screen.getByRole('group', { name: 'Avukat onayı' });
    expect((await within(panel).findByRole('region', { name: 'Ekstre içeriği' })).textContent).toMatch(/777,43[\s\S]*Masraf Tahsil Edildi/);
    const send = within(panel).getByRole('button', { name: 'Onayla ve gönder' });
    fireEvent.click(send); expect(mocks.reopen).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole('checkbox')); fireEvent.click(send); fireEvent.click(send);
    expect((await screen.findByRole('status')).textContent).toBe('Sağlayıcı kabulü kaydedildi.');
    expect(mocks.reopen).toHaveBeenCalledTimes(1); expect(mocks.reopen).toHaveBeenCalledWith('statement-1', true);
  });
});
