/**
 * Owner kararı 27.12.2026, soru 17 (B) — kişi kartında "Müvekkil Mali Bilgileri": liste, izin verme, geri alma; reddin nedeni.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkScopePermissionCard } from '@/components/settings/work-scope-permission-card';
import { api } from '@/lib/api';

let role: 'ADMIN' | 'USER' = 'ADMIN';
vi.mock('@/lib/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', tenantId: 't1', role }, loading: false }) }));
vi.mock('@/lib/api', () => ({
  api: { getWorkScopePermissions: vi.fn(), setWorkScopePermission: vi.fn(), revokeWorkScopePermission: vi.fn(), getPermissionClients: vi.fn(), getFinanceAuthorityHistory: vi.fn() },
}));
const mocked = vi.mocked(api);
const PERSON = { personType: 'lawyer' as const, personId: 'l1' };
const SECOND = { assigned: false, isPerson: false, recorded: false };
/** Bakan kişi mali yetki sahibidir (soru 51, B); öteki durumlar `authority` ile verilir. */
const state = (clientFinance: unknown[], linked = true, authority: object | null = { canManage: true, managerAssigned: true, secondApprover: SECOND }) =>
  ({ ...PERSON, linked, permissions: [], clientFinance, financeAuthority: linked ? authority : null }) as never;
const show = (formDirty = false) => render(<WorkScopePermissionCard {...PERSON} formDirty={formDirty} />);
const section = () => screen.findByRole('region', { name: 'Müvekkil Mali Bilgileri' });

const page = (items: Array<{ clientId: string; clientName: string; identityMasked?: string | null }>, hasMore = false, number = 1) =>
  ({ items: items.map((item) => ({ identityMasked: null, ...item })), page: number, hasMore });

describe('Soru 17 — müvekkil bazında mali görme izni', () => {
  beforeEach(() => {
    role = 'ADMIN';
    Object.values(mocked).forEach((fn) => fn.mockReset());
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    mocked.getPermissionClients.mockResolvedValue(page([{ clientId: 'c1', clientName: 'Örnek Müvekkil A' }, { clientId: 'c2', clientName: 'Örnek Müvekkil B' }]));
    mocked.setWorkScopePermission.mockResolvedValue({} as never);
    mocked.revokeWorkScopePermission.mockResolvedValue({} as never);
  });
  afterEach(cleanup);

  it('izin yoksa kapalı olduğunu yazar; seçilen müvekkil için izin, bitiş ve nedenle kaydedilir ve liste yeniden okunur', async () => {
    show();
    const box = within(await section());
    expect(box.getByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeInTheDocument();
    await waitFor(() => expect(box.getByLabelText('Müvekkil ara')).toBeEnabled());
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: ' Örnek ' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.click(await box.findByLabelText('Örnek Müvekkil B'));
    expect(mocked.getPermissionClients).toHaveBeenCalledWith('Örnek', 1);
    fireEvent.change(box.getByLabelText(/Bitiş/), { target: { value: '2027-03-01' } });
    fireEvent.change(box.getByLabelText('Neden'), { target: { value: 'vekâlet devri' } });
    mocked.getWorkScopePermissions.mockResolvedValue(state([{ clientId: 'c2', clientName: 'Örnek Müvekkil B', effect: 'ALLOW', validUntil: null }]));
    fireEvent.click(box.getByRole('button', { name: 'İzni kaydet' }));
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenCalledWith({
      ...PERSON, key: 'office.client_finance.view:c2', effect: 'ALLOW', validUntil: new Date('2027-03-01T23:59:59.999').toISOString(), reason: 'vekâlet devri',
    }));
    expect(await screen.findByRole('button', { name: 'Örnek Müvekkil B iznini geri al' })).toBeInTheDocument();
    expect(screen.queryByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeNull();
  });

  it('müvekkil seçilmeden kaydedilemez; geri alma yalnız o müvekkilin iznini kaldırır', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([
      { clientId: 'c1', clientName: 'Örnek Müvekkil A', effect: 'ALLOW', validUntil: null }, { clientId: 'c2', clientName: 'Örnek Müvekkil B', effect: 'DENY', validUntil: null },
    ]));
    show();
    const box = within(await section());
    expect(box.getByText('Mali bilgileri görür')).toBeInTheDocument();
    expect(box.getByText('Açık ret (görmez)')).toBeInTheDocument();
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Örnek' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    expect(await box.findByRole('button', { name: 'İzni kaydet' })).toBeDisabled();
    fireEvent.click(await box.findByLabelText('Örnek Müvekkil A (şu an: Mali bilgileri görür)'));
    // Gerekçe yazılmadan ne kaydedilir ne geri alınır.
    for (const name of ['İzni kaydet', 'Örnek Müvekkil A iznini geri al', 'Örnek Müvekkil B iznini geri al']) expect(box.getByRole('button', { name })).toBeDisabled();
    fireEvent.change(box.getByLabelText('Neden'), { target: { value: '   ' } });
    expect(box.getByRole('button', { name: 'Örnek Müvekkil A iznini geri al' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Neden'), { target: { value: 'Sentetik neden' } });
    fireEvent.click(box.getByRole('button', { name: 'Örnek Müvekkil A iznini geri al' }));
    await waitFor(() => expect(mocked.revokeWorkScopePermission).toHaveBeenCalledWith({ ...PERSON, key: 'office.client_finance.view:c1', reason: 'Sentetik neden' }));
    await waitFor(() => expect(box.getByLabelText('Neden')).toHaveValue(''));
    expect(mocked.setWorkScopePermission).not.toHaveBeenCalled();
  });

  it('yeni kurulum: listelenen müvekkiller tek onayla seçilir, her biri için AYRI izin isteği gider; kaydı olan toplu seçime girmez', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([{ clientId: 'c3', clientName: 'Örnek Müvekkil C', effect: 'DENY', validUntil: null }]));
    mocked.getPermissionClients.mockResolvedValue(page(['c1', 'c2', 'c3'].map((clientId, i) => ({ clientId, clientName: `Örnek Müvekkil ${'ABC'[i]}` }))));
    show();
    const box = within(await section());
    await waitFor(() => expect(box.getByRole('button', { name: 'Ara' })).toBeEnabled());
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.click(await box.findByLabelText('Görünen müvekkilleri seç (2)'));
    expect(box.getByLabelText(/Örnek Müvekkil C \(şu an/)).not.toBeChecked();
    expect(box.getByText(/sonradan eklenen müvekkilleri kapsamaz/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Neden'), { target: { value: 'Sentetik neden' } });
    fireEvent.click(box.getByRole('button', { name: '2 müvekkil için izni kaydet' }));
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenCalledTimes(2));
    expect(mocked.setWorkScopePermission.mock.calls.map(([body]) => body)).toEqual(['c1', 'c2'].map((id) => ({ ...PERSON, key: `office.client_finance.view:${id}`, effect: 'ALLOW', reason: 'Sentetik neden' })));
  });

  it('toplu kayıtta ilk redde durur; kaçının kaydedildiğini yazar, kalanlar işaretli kalır', async () => {
    mocked.setWorkScopePermission.mockResolvedValueOnce({} as never).mockRejectedValueOnce(Object.assign(new Error('404'), { status: 404, body: { message: 'Müvekkil bulunamadı' } }));
    show();
    const box = () => within(screen.getByRole('region', { name: 'Müvekkil Mali Bilgileri' }));
    await section();
    await waitFor(() => expect(box().getByRole('button', { name: 'Ara' })).toBeEnabled());
    fireEvent.click(box().getByRole('button', { name: 'Ara' }));
    fireEvent.click(await screen.findByLabelText('Görünen müvekkilleri seç (2)'));
    mocked.getWorkScopePermissions.mockResolvedValue(state([{ clientId: 'c1', clientName: 'Örnek Müvekkil A', effect: 'ALLOW', validUntil: null }]));
    fireEvent.change(screen.getByLabelText('Neden'), { target: { value: 'Sentetik neden' } });
    fireEvent.click(screen.getByRole('button', { name: '2 müvekkil için izni kaydet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/2 müvekkilden 1 tanesinin izni kaydedildi.*Örnek Müvekkil B.*Müvekkil bulunamadı/);
    expect(mocked.setWorkScopePermission).toHaveBeenCalledTimes(2);
    expect(box().getByLabelText('Örnek Müvekkil B')).toBeChecked();
    expect(box().getByLabelText(/Örnek Müvekkil A \(şu an/)).not.toBeChecked();
  });

  it('sunucu reddederse nedeni yazılır; izin verilmiş gibi görünmez', async () => {
    mocked.setWorkScopePermission.mockRejectedValue(Object.assign(new Error('403'), { status: 403, body: { message: 'Bu işlem için yönetici hesabı gerekir.' } }));
    show();
    const box = within(await section());
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Örnek' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.click(await box.findByLabelText('Örnek Müvekkil A'));
    fireEvent.change(screen.getByLabelText('Neden'), { target: { value: 'Sentetik neden' } });
    fireEvent.click(box.getByRole('button', { name: 'İzni kaydet' }));
    expect(await box.findByRole('alert')).toHaveTextContent('Bu işlem için yönetici hesabı gerekir.');
    expect(box.getByText(/Hiçbir müvekkil için izin verilmemiş/)).toBeInTheDocument();
  });

  it('giriş hesabı olmayan kişide ve kaydedilmemiş formda kapalıdır; yönetici olmayan hiç görmez', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([], false));
    const first = show();
    expect(within(await section()).getByLabelText('Müvekkil ara')).toBeDisabled();
    first.unmount();
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    const second = show(true);
    expect(within(await section()).getByLabelText('Müvekkil ara')).toBeDisabled();
    second.unmount();
    role = 'USER';
    show();
    expect(screen.queryByTestId('client-finance-permissions')).toBeNull();
  });

  it("E3 — bölümdeki hiçbir girdide Enter kişi kartının formunu göndermez; arama kutusunda arar, düğmede düğmeyi çalıştırır", async () => {
    show();
    const box = within(await section());
    await waitFor(() => expect(box.getByLabelText('Müvekkil ara')).toBeEnabled());
    // fireEvent, varsayılan davranış durdurulduysa false döner.
    expect(fireEvent.keyDown(box.getByLabelText('Müvekkil ara'), { key: 'Enter' })).toBe(false);
    const check = await box.findByLabelText('Örnek Müvekkil A');
    expect(mocked.getPermissionClients).toHaveBeenCalledTimes(1);
    fireEvent.click(check);
    for (const input of [check, box.getByLabelText('Neden'), box.getByLabelText(/Bitiş/), box.getByLabelText(/Görünen müvekkilleri seç/)]) {
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
      expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true);
    }
    expect(fireEvent.keyDown(box.getByRole('button', { name: 'İzni kaydet' }), { key: 'Enter' })).toBe(true);
  });

  it('E5 — toplu kayıt sürerken bağlantı koparsa bölüm ve kısmi sonuç ekranda kalır', async () => {
    const down = new TypeError('Failed to fetch');
    mocked.setWorkScopePermission.mockResolvedValueOnce({} as never).mockRejectedValue(down);
    show();
    const box = within(await section());
    await waitFor(() => expect(box.getByRole('button', { name: 'Ara' })).toBeEnabled());
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.click(await screen.findByLabelText('Görünen müvekkilleri seç (2)'));
    mocked.getWorkScopePermissions.mockRejectedValue(down);
    fireEvent.change(screen.getByLabelText('Neden'), { target: { value: 'Sentetik neden' } });
    fireEvent.click(screen.getByRole('button', { name: '2 müvekkil için izni kaydet' }));
    expect(await screen.findByText(/2 müvekkilden 1 tanesinin izni kaydedildi/)).toBeInTheDocument();
    expect(screen.getByLabelText('Örnek Müvekkil B')).toBeChecked();
    expect(screen.getAllByRole('alert')).toHaveLength(2); // kartın okuma hatası + bölümün kısmi sonucu
  });

  it('E5 — kart başka kişiye geçince önceki kişinin izinleri okuma hatasında ekranda kalmaz', async () => {
    mocked.getWorkScopePermissions.mockResolvedValueOnce(state([{ clientId: 'c1', clientName: 'Örnek Müvekkil A', effect: 'ALLOW', validUntil: null }]));
    const view = show();
    await section();
    mocked.getWorkScopePermissions.mockRejectedValue(new Error('okunamadı'));
    view.rerender(<WorkScopePermissionCard personType="lawyer" personId="l2" formDirty={false} />);
    await screen.findByRole('alert');
    expect(screen.queryByTestId('client-finance-permissions')).toBeNull();
  });

  it('E4 — aynı adlı müvekkiller seçimde de verilmiş izinlerde de maskeli kimlik no ile, o yoksa kayıt koduyla ayrılır', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([
      { clientId: 'kayit-0004', clientName: 'Aynı Ad', identityMasked: '400****46', effect: 'ALLOW', validUntil: null },
      { clientId: 'kayit-0003', clientName: 'Aynı Ad', identityMasked: null, effect: 'DENY', validUntil: null },
    ]));
    mocked.getPermissionClients.mockResolvedValue(page([
      { clientId: 'kayit-0001', clientName: 'Aynı Ad', identityMasked: '100****46' }, { clientId: 'kayit-0002', clientName: 'Aynı Ad', identityMasked: '100****46' },
      { clientId: 'kayit-0005', clientName: 'Tek Ad', identityMasked: '500****46' }, { clientId: 'kayit-0006', clientName: 'Kimliksiz Tek' },
    ]));
    show();
    const box = within(await section());
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    await box.findByLabelText('Kimliksiz Tek');
    for (const label of ['Aynı Ad (kimlik no 100****46, kayıt …t-0001)', 'Aynı Ad (kimlik no 100****46, kayıt …t-0002)', 'Tek Ad (kimlik no 500****46)']) expect(box.getByLabelText(label)).toBeInTheDocument();
    expect(box.getByRole('button', { name: 'Aynı Ad (kimlik no 400****46) iznini geri al' })).toBeInTheDocument();
    expect(box.getByRole('button', { name: 'Aynı Ad (kayıt …t-0003) iznini geri al' })).toBeInTheDocument();
  });

  it('E1 — liste sayfalıdır: kalan olduğunu söyler, devamı eklenir; seçim yalnız ekrandakileri kapsar', async () => {
    mocked.getPermissionClients.mockResolvedValueOnce(page([{ clientId: 'c1', clientName: 'Örnek Müvekkil A' }, { clientId: 'c2', clientName: 'Örnek Müvekkil B' }], true))
      .mockResolvedValueOnce(page([{ clientId: 'c2', clientName: 'Örnek Müvekkil B' }, { clientId: 'c3', clientName: 'Örnek Müvekkil C' }], false, 2));
    show();
    const box = within(await section());
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Örnek' } });
    fireEvent.click(box.getByRole('button', { name: 'Ara' }));
    fireEvent.click(await box.findByLabelText('Görünen müvekkilleri seç (2)'));
    expect(box.getByText(/Yalnız ekrandaki/)).toBeInTheDocument();
    expect(box.getByText('Listenin devamı var; ekranda 2 müvekkil gösteriliyor.')).toBeInTheDocument();
    // Arama kutusu bu arada değişse de devam, gösterilen aramanın devamıdır.
    fireEvent.change(box.getByLabelText('Müvekkil ara'), { target: { value: 'Başka' } });
    fireEvent.click(box.getByRole('button', { name: 'Daha fazla göster' }));
    const third = await box.findByLabelText('Örnek Müvekkil C');
    expect(mocked.getPermissionClients).toHaveBeenLastCalledWith('Örnek', 2);
    expect(box.getAllByLabelText('Örnek Müvekkil B')).toHaveLength(1);
    expect([(box.getByLabelText('Örnek Müvekkil A') as HTMLInputElement).checked, (third as HTMLInputElement).checked]).toEqual([true, false]);
    expect(box.getByLabelText('Görünen müvekkilleri seç (3)')).not.toBeChecked();
    expect(box.queryByText(/Listenin devamı var/)).toBeNull();
    expect(box.queryByRole('button', { name: 'Daha fazla göster' })).toBeNull();
  });
});

const GRANTED = [{ clientId: 'c1', clientName: 'Örnek Müvekkil A', effect: 'ALLOW', validUntil: null }];
const authority = (over: object = {}, second: object = {}) => ({ canManage: true, managerAssigned: true, ...over, secondApprover: { ...SECOND, ...second } });
const secondSection = async () => within(await screen.findByRole('region', { name: 'İkinci mali yetkili' }));

describe('Soru 51 (B) — mali yetki sahibi ve ikinci mali yetkili', () => {
  beforeEach(() => {
    role = 'ADMIN';
    Object.values(mocked).forEach((fn) => fn.mockReset());
    mocked.setWorkScopePermission.mockResolvedValue({} as never);
    mocked.revokeWorkScopePermission.mockResolvedValue({} as never);
    mocked.getFinanceAuthorityHistory.mockResolvedValue({ items: [], managers: [] });
  });
  afterEach(cleanup);
  const writeReason = async (text: string) => {
    const input = await screen.findByLabelText('Gerekçe (zorunlu)');
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: text } });
  };

  it.each([
    ['yönetici, mali yetki sahibi değil', authority({ canManage: false }), /yalnız büronun mali yetki sahibi verebilir/],
    ['mali yetki sahibi kurulmamış', authority({ canManage: false, managerAssigned: false }), /mali yetki sahibi henüz kurulmadı/],
    ['eski sunucu: durum bilinmiyor', undefined, /yalnız büronun mali yetki sahibi verebilir/],
  ])('%s: izinler salt okunur, nedeni yazar', async (_name, given, text) => {
    mocked.getWorkScopePermissions.mockResolvedValue({ ...(state(GRANTED) as object), financeAuthority: given } as never);
    show();
    const box = within(await section());
    expect(box.getByRole('note')).toHaveTextContent(text);
    expect(box.getByText(/Örnek Müvekkil A/)).toBeInTheDocument();
    expect(box.queryByLabelText('Müvekkil ara')).toBeNull();
    expect(box.queryByRole('button')).toBeNull();
  });

  it('ikinci mali yetkili yokken nedeni yazar; yalnız mali yetki sahibi verebilir', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([], true, authority({ canManage: false })));
    const first = show();
    expect((await secondSection()).getByText(/İkinci mali yetkili henüz belirlenmedi/)).toBeInTheDocument();
    expect((await secondSection()).queryByRole('button')).toBeNull();
    first.unmount();
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    show();
    const button = await screen.findByRole('button', { name: 'Bu kişiyi ikinci mali yetkili yap' });
    await writeReason('   ');
    expect(button).toBeDisabled(); // gerekçesiz atama yok
    await writeReason(' Sentetik atama ');
    expect(button).toBeEnabled();
    mocked.getWorkScopePermissions.mockResolvedValue(state([], true, authority({}, { assigned: true, isPerson: true, recorded: true })));
    fireEvent.click(button);
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenCalledWith({ ...PERSON, key: 'office.finance.second_approver', effect: 'ALLOW', reason: 'Sentetik atama' }));
    expect(await screen.findByText('Bu kişi büronun ikinci mali yetkilisidir.')).toBeInTheDocument();
    const remove = screen.getByRole('button', { name: 'İkinci mali yetkiyi geri al' });
    expect(remove).toBeDisabled(); // önceki gerekçe yeni işleme taşınmaz
    mocked.revokeWorkScopePermission.mockResolvedValue({ reopenedApprovals: 2 } as never);
    await writeReason('Sentetik ayrılma');
    fireEvent.click(remove);
    await waitFor(() => expect(mocked.revokeWorkScopePermission).toHaveBeenCalledWith({ ...PERSON, key: 'office.finance.second_approver', reason: 'Sentetik ayrılma' }));
    expect(await screen.findByRole('status')).toHaveTextContent('2 onay geçersizleşti ve yeniden onaya döndü');
  });

  it('başka bir kişi ikinci mali yetkiliyse açık değiştirme düğmesi çıkar, yalnız mali yetki sahibine; geçersizleşmiş izin geri alınabilir', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([], true, authority({}, { assigned: true })));
    const first = show();
    expect((await secondSection()).getByText(/başka bir kişidir/)).toBeInTheDocument();
    expect((await secondSection()).queryByRole('button', { name: 'Bu kişiyi ikinci mali yetkili yap' })).toBeNull();
    const replace = (await secondSection()).getByRole('button', { name: 'İkinci mali yetkiliyi bu kişiyle değiştir' });
    expect(replace).toBeDisabled();
    await writeReason('Sentetik değişiklik');
    fireEvent.click(replace);
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenCalledWith({ ...PERSON, key: 'office.finance.second_approver', effect: 'ALLOW', reason: 'Sentetik değişiklik', replaceExisting: true }));
    first.unmount();
    mocked.getWorkScopePermissions.mockResolvedValue(state([], true, authority({ canManage: false }, { assigned: true })));
    const other = show();
    expect((await secondSection()).getByText(/başka bir kişidir/)).toBeInTheDocument();
    expect((await secondSection()).queryByRole('button')).toBeNull();
    expect((await secondSection()).queryByLabelText('Gerekçe (zorunlu)')).toBeNull();
    other.unmount();
    mocked.getWorkScopePermissions.mockResolvedValue(state([], true, authority({}, { recorded: true })));
    show();
    expect((await secondSection()).getByText(/şu anda geçerli değil/)).toBeInTheDocument();
    expect((await secondSection()).getByRole('button', { name: 'İkinci mali yetkiyi geri al' })).toBeInTheDocument();
  });

  it('sunucu reddederse nedeni yazılır (kendisine verme)', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    mocked.setWorkScopePermission.mockRejectedValue(Object.assign(new Error('409'), { status: 409, body: { message: 'İkinci mali yetkili, mali yetki sahibinden ayrı bir kişi olmalıdır.' } }));
    show();
    const button = await screen.findByRole('button', { name: 'Bu kişiyi ikinci mali yetkili yap' });
    await writeReason('Sentetik atama');
    fireEvent.click(button);
    expect(await (await secondSection()).findByRole('alert')).toHaveTextContent('ayrı bir kişi olmalıdır');
    expect(screen.getByLabelText('Gerekçe (zorunlu)')).toHaveValue('Sentetik atama'); // retten sonra yazılan kaybolmaz
  });

  it('geçerliliği bozulmuş eski yetkili varsa sunucunun reddi değiştirme düğmesini açar', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    mocked.setWorkScopePermission.mockRejectedValueOnce(Object.assign(new Error('409'), { status: 409, body: { code: 'SECOND_FINANCE_APPROVER_EXISTS', message: 'Büroda ikinci mali yetkili zaten belirli.' } }));
    show();
    await writeReason('Sentetik atama');
    fireEvent.click(await screen.findByRole('button', { name: 'Bu kişiyi ikinci mali yetkili yap' }));
    fireEvent.click(await screen.findByRole('button', { name: 'İkinci mali yetkiliyi bu kişiyle değiştir' }));
    await waitFor(() => expect(mocked.setWorkScopePermission).toHaveBeenLastCalledWith({ ...PERSON, key: 'office.finance.second_approver', effect: 'ALLOW', reason: 'Sentetik atama', replaceExisting: true }));
  });

  it('geçmiş açılınca okunur: kişi, işlem, gerekçe, işlemi yapan; okunamazsa boş liste gibi gösterilmez', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    mocked.getFinanceAuthorityHistory.mockResolvedValue({
      items: [
        { id: 'h2', action: 'REMOVED', personName: 'Örnek Kişi B', actorName: 'Örnek Kişi A', reason: 'Görev değişikliği', reopenedApprovals: 1, at: '2026-12-31T09:00:00.000Z' },
        { id: 'h1', action: 'ASSIGNED', personName: 'Örnek Kişi B', actorName: 'Örnek Kişi A', reason: 'İlk atama', reopenedApprovals: 0, at: '2026-12-30T09:00:00.000Z' },
      ],
      managers: [{ id: 'm1', personName: 'Örnek Kişi A', reason: null, from: '2026-12-29T09:00:00.000Z', until: null }],
    });
    const first = show();
    await secondSection();
    expect(mocked.getFinanceAuthorityHistory).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('Mali yetki geçmişi'));
    const list = within(await screen.findByRole('list', { name: 'Mali yetki geçmişi' }));
    expect(list.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      expect.stringMatching(/Örnek Kişi B ikinci mali yetkilikten alındı.*Gerekçe: Görev değişikliği.*İşlemi yapan: Örnek Kişi A.*1 onay geçersizleşti/),
      expect.stringMatching(/Örnek Kişi B ikinci mali yetkili yapıldı.*Gerekçe: İlk atama/),
      expect.stringMatching(/Örnek Kişi A mali yetki sahibi.*kurulum adımıyla/),
    ]);
    first.unmount();
    mocked.getFinanceAuthorityHistory.mockRejectedValue(new Error('500'));
    show();
    fireEvent.click(await screen.findByText('Mali yetki geçmişi'));
    expect(await screen.findByText('Mali yetki geçmişi okunamadı.')).toBeInTheDocument();
  });

  it('personel kartında sınırı yazar: mali iletiyi avukat onaylar; yönetici yetkisi doğmaz', async () => {
    mocked.getWorkScopePermissions.mockResolvedValue(state([]));
    render(<WorkScopePermissionCard personType="staff" personId="s1" formDirty={false} />);
    const box = await secondSection();
    expect(box.getByText(/Personel ikinci mali yetkili.*müvekkile giden mali iletileri onaylayamaz/)).toBeInTheDocument();
    expect(box.getByText(/sistem yöneticiliği vermez/)).toBeInTheDocument();
  });
});
