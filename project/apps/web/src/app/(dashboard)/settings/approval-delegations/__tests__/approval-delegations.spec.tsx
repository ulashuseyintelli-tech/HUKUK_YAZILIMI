import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ApprovalDelegationsPage from '../page';
import { DELEGATION_REFUSAL_TEXT } from '../delegation-refusal';

const { api, session } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  session: { user: { id: 'owner', tenantId: 'office' } },
}));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/lib/auth-context', () => ({ useAuth: () => session }));

const base = '/approval-delegations';
const candidates = [{ userId: 'target', name: 'Deniz', surname: 'Örnek' }];
const input = {
  delegateUserId: 'target',
  actionCodes: ['CHANGE_STATUS', 'EXPENSE_REQUEST_SEND'],
  startsAt: '2035-05-03T06:30:00.000Z',
  endsAt: '2035-05-04T14:00:00.000Z',
};
const outgoing = {
  ...input, id: 'private-delegation-id', delegatorUserId: 'owner',
  delegatorName: 'Aslı Örnek', delegateName: 'Deniz Örnek',
  createdAt: '2035-05-03T06:25:00.000Z', revokedAt: null, status: 'ACTIVE',
};
const incoming = {
  ...outgoing, id: 'private-incoming-id', delegatorUserId: 'third',
  delegatorName: 'Sevgi Örnek', delegateUserId: 'owner', status: 'SCHEDULED',
};
const revoked = { ...outgoing, revokedAt: '2035-05-03T07:00:00.000Z', status: 'REVOKED' };
const envelope = (data: unknown) => ({ data: { success: true, data } });
const readList = vi.fn();
const readCandidates = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  session.user = { id: 'owner', tenantId: 'office' };
  readList.mockResolvedValue(envelope([]));
  readCandidates.mockResolvedValue(envelope(candidates));
  api.get.mockImplementation((path: string) => {
    if (path === base) return readList();
    if (path === base + '/candidates') return readCandidates();
    throw new Error('Beklenmeyen istek');
  });
});
afterEach(cleanup);

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function fillForm() {
  await screen.findByRole('option', { name: 'Deniz Örnek' });
  fill('Devralan avukat', 'target');
  fill('Başlangıç', '2035-05-03T09:30');
  fill('Bitiş', '2035-05-04T17:00');
  fireEvent.click(screen.getByLabelText('Dosya durumu değişikliği'));
  fireEvent.click(screen.getByLabelText('Masraf talebini müvekkile gönderme'));
}

describe('Süreli onay devri', () => {
  it('gelen ve giden devirleri, zaman dilimini ve beş geçerlilik durumunu gösterir', async () => {
    readList.mockResolvedValue(envelope([
      outgoing, incoming, { ...revoked, id: 'old' },
      { ...outgoing, id: 'expired', status: 'EXPIRED' },
      { ...incoming, id: 'invalid', status: 'INVALID', delegatorName: null },
    ]));
    render(<ApprovalDelegationsPage />);
    expect(await screen.findByText('Sevgi Örnek')).toBeInTheDocument();
    for (const status of ['Etkin', 'Planlandı', 'Süresi doldu', 'Geri alındı', 'Geçersiz']) {
      expect(screen.getByText(status)).toBeInTheDocument();
    }
    expect(screen.getByText('Kimliği doğrulanamayan kullanıcı')).toBeInTheDocument();
    expect(screen.getAllByText(/Türkiye saati/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/09:30/).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('private-delegation-id');
    expect(screen.getAllByRole('button', { name: 'Geri al' })).toHaveLength(1);
    click('Gelen');
    expect(screen.queryByRole('button', { name: 'Geri al' })).toBeNull();
    click('Giden');
    expect(screen.queryByText('Sevgi Örnek')).toBeNull();
    expect(screen.getByRole('button', { name: 'Geri al' })).toBeEnabled();
  });

  it('ham kimliği ad yerine göstermez, doğrulanamayan adayı seçtirmez', async () => {
    readList.mockResolvedValue(envelope([{ ...incoming, delegatorName: incoming.delegatorUserId }]));
    readCandidates.mockResolvedValue(envelope([{ userId: 'private-user', name: 'private@example.test', surname: '' }]));
    render(<ApprovalDelegationsPage />);
    expect(await screen.findByRole('option', { name: 'Kimliği doğrulanamayan kullanıcı' })).toBeDisabled();
    expect(screen.getAllByText('Kimliği doğrulanamayan kullanıcı')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('private@example.test');
    expect(document.body.textContent).not.toContain(incoming.delegatorUserId);
  });

  it('başka bir kaydın iptalini sonuç saymaz ve yeniden yazmaz', async () => {
    const unrelated = { ...revoked, id: 'another' };
    readList.mockResolvedValueOnce(envelope([outgoing])).mockResolvedValue(envelope([outgoing, unrelated]));
    api.post.mockResolvedValue(envelope(unrelated));
    render(<ApprovalDelegationsPage />);
    await screen.findByText('Etkin');
    click('Geri al');
    click('Evet, geri al');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Geri al' })).toBeDisabled());
    expect(screen.getByRole('alert')).toHaveTextContent('Sonuç doğrulanamadı.');
    expect(screen.queryByText('Geri alma doğrulandı.')).toBeNull();
    click('Yenile');
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(3));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('kapalı işlem kodlu veriyi geçerli ya da boş liste saymaz', async () => {
    readList.mockResolvedValue(envelope([{ ...outgoing, actionCodes: ['CLIENT_PAYOUT_POST'] }]));
    render(<ApprovalDelegationsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Devirler yüklenemedi.');
    expect(document.body.textContent).not.toContain('CLIENT_PAYOUT_POST');
    expect(screen.queryByText('Henüz devir kaydı yok.')).toBeNull();
  });

  it('aday listesinde 403 olması gelen kayıtları gizlemez ve yeniden devir açmaz', async () => {
    readList.mockResolvedValue(envelope([incoming]));
    readCandidates.mockRejectedValue({ status: 403 });
    render(<ApprovalDelegationsPage />);
    expect(await screen.findByText('Sevgi Örnek')).toBeInTheDocument();
    expect(screen.getByText(/Devir oluşturma yetkiniz yok/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Devir oluştur' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Geri al' })).toBeNull();
  });

  it('403 ile gerçek boşluğu ve teknik hatayı ayırır, kuşkulu satırları açmaz', async () => {
    readList.mockRejectedValueOnce({ status: 403 }).mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce(envelope([{ ...incoming, delegateUserId: 'another' }]));
    render(<ApprovalDelegationsPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Yetkiniz yok');
    expect(screen.queryByText('Henüz devir kaydı yok.')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    click('Yenile');
    await screen.findByText('Devirler yüklenemedi.');
    click('Yenile');
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Yenile' })).toBeEnabled());
    expect(screen.getByText('Devirler yüklenemedi.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('private');
    expect(screen.queryByText('Sevgi Örnek')).toBeNull();
    click('Yenile');
    expect(await screen.findByText('Henüz devir kaydı yok.')).toBeInTheDocument();
  });

  it('aday bulunamamasıyla aday yükleme hatasını ayırır', async () => {
    readCandidates.mockRejectedValueOnce(new Error('private')).mockResolvedValue(envelope([]));
    render(<ApprovalDelegationsPage />);
    await screen.findByText('Uygun avukatlar yüklenemedi.');
    click('Yenile');
    await screen.findByText('Devir için uygun avukat bulunamadı.');
    expect(screen.queryByRole('button', { name: 'Devir oluştur' })).toBeNull();
  });

  it('iki işlemi ve Türkiye saatini gönderir, çift tıklamada tek POST yapar', async () => {
    readList.mockResolvedValueOnce(envelope([])).mockResolvedValue(envelope([outgoing]));
    api.post.mockResolvedValue(envelope(outgoing));
    render(<ApprovalDelegationsPage />);
    await fillForm();
    const button = screen.getByRole('button', { name: 'Devir oluştur' });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText('Devir oluşturuldu.');
    expect(api.post).toHaveBeenCalledExactlyOnceWith(base, input);
    expect(readList).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('Etkin')).toBeInTheDocument();
  });

  it('seçimsiz, sırası ters veya süresi dolmuş aralığı göndermez', async () => {
    render(<ApprovalDelegationsPage />);
    await fillForm();
    fill('Bitiş', '2035-05-03T09:30');
    click('Devir oluştur');
    expect(screen.getByRole('alert')).toHaveTextContent(/başlangıçtan sonra/i);
    fill('Başlangıç', '2001-01-01T10:00');
    fill('Bitiş', '2001-01-01T11:00');
    click('Devir oluştur');
    expect(screen.getByRole('alert')).toHaveTextContent(/gelecekte/i);
    fireEvent.click(screen.getByLabelText('Dosya durumu değişikliği'));
    fireEvent.click(screen.getByLabelText('Masraf talebini müvekkile gönderme'));
    click('Devir oluştur');
    expect(screen.getByRole('alert')).toHaveTextContent(/en az bir işlem/i);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('kişi kilidi çakışırsa yeni yetkiyi okur, geri almayı tekrar göndermez', async () => {
    readList.mockResolvedValueOnce(envelope([outgoing])).mockResolvedValue(envelope([revoked]));
    api.post.mockRejectedValue({ status: 409, body: { code: 'APPROVAL_AUTHORITY_CONFLICT' } });
    render(<ApprovalDelegationsPage />);
    await screen.findByText('Etkin');
    click('Geri al');
    click('Evet, geri al');
    expect(await screen.findByRole('alert')).toHaveTextContent(/yetki güncelleniyor/i);
    expect(await screen.findByText('Geri alındı')).toBeInTheDocument();
    expect(readList).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('belirsiz geri alma yalnız ilgili kaydı kilitler, diğer yetki geri alınabilir', async () => {
    const other = { ...outgoing, id: 'another' };
    readList.mockResolvedValue(envelope([outgoing, other]));
    api.post.mockRejectedValue(new Error('network'));
    render(<ApprovalDelegationsPage />);
    const [first] = await screen.findAllByRole('button', { name: 'Geri al' });
    fireEvent.click(first);
    click('Evet, geri al');
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Geri al' })[1]).toBeEnabled());
    const [locked, available] = screen.getAllByRole('button', { name: 'Geri al' });
    expect(locked).toBeDisabled();
    fireEvent.click(available);
    click('Evet, geri al');
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(3));
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[0][0]).not.toBe(api.post.mock.calls[1][0]);
    for (const button of screen.getAllByRole('button', { name: 'Geri al' })) expect(button).toBeDisabled();
  });

  it('önceki geri alma doğrulandığında ikinci geri almanın yetki hatasını korur', async () => {
    const other = { ...outgoing, id: 'another' };
    readList.mockResolvedValueOnce(envelope([outgoing, other])).mockResolvedValueOnce(envelope([outgoing, other]))
      .mockResolvedValue(envelope([revoked, other]));
    api.post.mockRejectedValueOnce(new Error('network'))
      .mockRejectedValueOnce({ status: 409, body: { code: 'APPROVAL_AUTHORITY_CONFLICT' } });
    render(<ApprovalDelegationsPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Geri al' }))[0]);
    click('Evet, geri al');
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Geri al' })[1]).toBeEnabled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Geri al' })[1]);
    click('Evet, geri al');
    await screen.findByText('Geri alındı');
    expect(screen.getByRole('alert')).toHaveTextContent(/yetki güncelleniyor/i);
    expect(screen.queryByText('Geri alma doğrulandı.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Geri al' })).toBeEnabled();
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('çakışma bildirimini başarı gibi göstermez, formu korur', async () => {
    api.post.mockRejectedValue({ status: 409, message: 'private' });
    render(<ApprovalDelegationsPage />);
    await fillForm();
    click('Devir oluştur');
    expect(await screen.findByRole('alert')).toHaveTextContent(/çakışan bir devir/i);
    expect(screen.getByLabelText('Devralan avukat')).toHaveValue('target');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('private');
  });

  // FINAL R03 / K-EK-11 (S04-B1): neden sunucunun `code` alanından okunur; sunucu iletisi ekrana yazılmaz.
  it.each([
    [403, 'APPROVAL_DELEGATION_ACTOR_NOT_ELIGIBLE', /etkin avukat kartı.*TCKN.*onay yetkisi/],
    [403, 'APPROVAL_DELEGATION_DELEGATE_NOT_ELIGIBLE', /Seçilen avukata onay yetkisi devredilemez/],
    [403, 'APPROVAL_DELEGATION_TO_SELF', /Kendinize devir yapamazsınız/],
    [404, 'APPROVAL_DELEGATION_DELEGATE_NOT_FOUND', /Seçilen avukat bulunamadı/],
    [400, 'APPROVAL_DELEGATION_PERIOD_PAST', /Bitiş gelecekte olmalıdır/],
    [409, 'APPROVAL_DELEGATION_OVERLAP', /çakışan bir devir var.*geri alın/],
    [403, 'YENI_KOD', /^Bu işlem için yetkiniz yok\.$/],
  ])('devir oluşturma reddi %s %s: nedeni ayırt eder, formu korur, yeniden göndermez', async (status, code, expected) => {
    api.post.mockRejectedValue({ status, message: 'private', body: { statusCode: status, code, message: 'private' } });
    render(<ApprovalDelegationsPage />);
    await fillForm();
    click('Devir oluştur');
    expect((await screen.findByRole('alert')).textContent).toMatch(expected);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Yenile' })).toBeEnabled());
    expect(screen.getByLabelText('Devralan avukat')).toHaveValue('target');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('private');
  });

  it('geri alma reddi: başkasının devri ile bulunamayan kayıt ayrı metin alır', async () => {
    readList.mockResolvedValue(envelope([outgoing]));
    for (const [status, code, expected] of [
      [403, 'APPROVAL_DELEGATION_NOT_OWNER', /yalnız devreden avukat geri alabilir/],
      [404, 'APPROVAL_DELEGATION_NOT_FOUND', /Devir kaydı bulunamadı/],
    ] as const) {
      api.post.mockRejectedValueOnce({ status, body: { code, message: 'private' } });
      const view = render(<ApprovalDelegationsPage />);
      await screen.findByText('Etkin');
      click('Geri al');
      click('Evet, geri al');
      expect((await screen.findByRole('alert')).textContent).toMatch(expected);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Yenile' })).toBeEnabled());
      expect(document.body.textContent).not.toContain('private');
      view.unmount();
    }
  });

  it('sunucu hatası kod taşısa bile kesin ret sayılmaz: sonuç doğrulanamadı der', async () => {
    api.post.mockRejectedValue({ status: 500, body: { code: 'APPROVAL_DELEGATION_OVERLAP' } });
    render(<ApprovalDelegationsPage />);
    await fillForm();
    click('Devir oluştur');
    expect(await screen.findByRole('alert')).toHaveTextContent(/sonuç doğrulanamadı/i);
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(2));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('ekranın tanıdığı her devir kodu sunucuda tanımlıdır', () => {
    const apiModule = resolvePath(__dirname, '../../../../../../../api/src/modules/office-approval');
    const source = ['office-approval-refusal.ts', 'approval-delegation-policy.ts']
      .map(file => readFileSync(resolvePath(apiModule, file), 'utf8')).join('');
    expect(DELEGATION_REFUSAL_TEXT.size).toBeGreaterThan(0);
    for (const code of DELEGATION_REFUSAL_TEXT.keys()) expect([code, source.includes("'" + code + "'")]).toEqual([code, true]);
  });

  it('önceki veya farklı kapsamlı devir belirsiz isteği doğrulamaz, yalnız GET ile uzlaştırır', async () => {
    const old = { ...outgoing, id: 'old', status: 'INVALID' };
    const mismatch = { ...outgoing, id: 'another', actionCodes: ['CHANGE_STATUS'] };
    readList.mockResolvedValueOnce(envelope([old])).mockResolvedValueOnce(envelope([old, mismatch]))
      .mockResolvedValue(envelope([old, mismatch, { ...outgoing, actionCodes: [...outgoing.actionCodes].reverse() }]));
    api.post.mockRejectedValue(new Error('network'));
    render(<ApprovalDelegationsPage />);
    await fillForm();
    click('Devir oluştur');
    expect(await screen.findByRole('alert')).toHaveTextContent(/sonuç doğrulanamadı/i);
    expect(readList).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Devir oluştur' })).toBeDisabled();
    click('Yenile');
    await screen.findByText('Eşleşen devir kaydı doğrulandı.');
    expect(readList).toHaveBeenCalledTimes(3);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('geri almayı açıkça onaylatır, belirsiz yanıtta aynı kaydın geri alındığını doğrular', async () => {
    readList.mockResolvedValueOnce(envelope([outgoing])).mockResolvedValue(envelope([revoked]));
    api.post.mockResolvedValue({ data: null });
    render(<ApprovalDelegationsPage />);
    await screen.findByText('Etkin');
    click('Geri al');
    expect(api.post).not.toHaveBeenCalled();
    click('Vazgeç');
    click('Geri al');
    click('Evet, geri al');
    expect(await screen.findByText('Geri alma doğrulandı.')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledExactlyOnceWith(base + '/private-delegation-id/revoke', {});
    expect(screen.queryByRole('button', { name: 'Geri al' })).toBeNull();
    expect(screen.getByText('Geri alındı')).toBeInTheDocument();
  });

  it('geçerli işlem cevabı sonrası okuma kesilirse başarıyı geri almaz', async () => {
    readList.mockResolvedValueOnce(envelope([])).mockRejectedValue(new Error('network'));
    api.post.mockResolvedValue(envelope(outgoing));
    render(<ApprovalDelegationsPage />);
    await fillForm();
    click('Devir oluştur');
    await screen.findByText('Devir oluşturuldu.');
    expect(await screen.findByText('Devirler yüklenemedi.')).toBeInTheDocument();
    click('Yenile');
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(3));
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('hesap değişince seçim ve eski hesap kayıtları kaldırılır', async () => {
    readList.mockResolvedValueOnce(envelope([incoming]));
    const view = render(<ApprovalDelegationsPage />);
    await fillForm();
    expect(screen.getByText('Sevgi Örnek')).toBeInTheDocument();
    session.user = { id: 'next', tenantId: 'other' };
    view.rerender(<ApprovalDelegationsPage />);
    expect(screen.queryByText('Sevgi Örnek')).toBeNull();
    await screen.findByText('Henüz devir kaydı yok.');
    expect(screen.getByLabelText('Devralan avukat')).toHaveValue('');
  });
});
