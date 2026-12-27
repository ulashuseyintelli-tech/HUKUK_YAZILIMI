import {
  attachDistributionDecisionView,
  decisionActorDisplayName,
  distributionRejectionNoteOf,
  independentDistributionApproverCounter,
  type DistributionApproverAccount,
} from '../expense-distribution-decision-view';

/**
 * F06 R03 PR-5 — masraf dağıtım kararının salt okunur görünürlüğü (saf sayaç + satır zenginleştirme).
 *
 * Sayım, gerçek kararın (`decideDistribution`: `isDirectOfficeApprover` + `isSameApprovalIdentity`, uçta VIEWER kapısı)
 * kabul edeceği KİŞİLERİ sayar. Gerçek HTTP + PostgreSQL eşleşmesi:
 * expense-distribution-visibility.http.db-gated.integration.spec.ts.
 *
 * Kimlik numaraları sentetiktir (denetim hanesi kuralını sağlayan üretilmiş değerler; gerçek kişi değildir).
 */
const T = 'tenant-a';
const P1 = '10000000146';
const P2 = '20000000046';
const P3 = '30000000014';

type Card = { rank?: string; tckn?: string | null; delegate?: boolean; tenantId?: string; isActive?: boolean };
const account = (
  id: string,
  opts: { lawyer?: Card; staff?: { tckn?: string | null } | true; role?: string; isActive?: boolean; tenantId?: string } = {},
): DistributionApproverAccount => ({
  id,
  tenantId: opts.tenantId ?? T,
  role: opts.role ?? 'USER',
  isActive: opts.isActive ?? true,
  lawyer: opts.lawyer
    ? {
        tenantId: opts.lawyer.tenantId ?? opts.tenantId ?? T,
        isActive: opts.lawyer.isActive ?? true,
        tckn: opts.lawyer.tckn ?? null,
        lawyerRank: opts.lawyer.rank ?? 'PARTNER',
        canApproveOfficeActions: opts.lawyer.delegate === true,
      }
    : null,
  staffMember: opts.staff ? { tenantId: opts.tenantId ?? T, tckn: opts.staff === true ? null : opts.staff.tckn ?? null } : null,
});
const partner = (id: string, tckn?: string) => account(id, { lawyer: { rank: 'PARTNER', tckn } });
const count = (accounts: DistributionApproverAccount[], requesterId: string | null) =>
  independentDistributionApproverCounter(accounts, T)(requesterId);

describe('independentDistributionApproverCounter', () => {
  it('sunucunun ürettiği talep (talep eden kişi yok): kimse dışlanmaz, kimliği kanıtlı bütün doğrudan büro onaycıları sayılır', () => {
    expect(count([partner('a', P1), partner('b', P2), account('c', { lawyer: { rank: 'LAWYER', delegate: true, tckn: P3 } })], null)).toBe(3);
    expect(count([], null)).toBe(0);
  });

  it('kartı pasif onaycı sayılmaz; karar da 403 verir (B03-c)', () => {
    const passive = account('pasif', { lawyer: { rank: 'PARTNER', tckn: P2, isActive: false } });
    expect(count([passive], null)).toBe(0);
    expect(count([partner('a', P1), passive], null)).toBe(1);
  });

  it('talep eden dışlanır: tek onaycı talep edenin kendisiyse 0', () => {
    expect(count([partner('talep', P1)], 'talep')).toBe(0);
    expect(count([partner('talep', P1), partner('b', P2)], 'talep')).toBe(1);
    expect(count([partner('talep', P1), partner('b', P2), partner('c', P3)], 'talep')).toBe(2);
  });

  it('talep eden onaycı değilse (personel / sıradan avukat) kimse dışlanmaz; kimliği kanıtsızsa sayı üretilmez (null)', () => {
    const approvers = [partner('a', P1), partner('b', P2)];
    expect(count([...approvers, account('admin', { role: 'ADMIN' })], 'admin')).toBeNull();
    expect(count([...approvers, account('personel', { staff: { tckn: P3 } })], 'personel')).toBe(2);
    expect(count([...approvers, account('avukat', { lawyer: { rank: 'LAWYER', tckn: P3 } })], 'avukat')).toBe(2);
    // Talep eden hesap okunamadıysa (silinmiş / başka büro) kişinin kim olduğu bilinemez; gerçek karar da reddeder.
    expect(count(approvers, 'bilinmeyen-hesap')).toBeNull();
  });

  describe('aynı kişinin iki hesabı (aynı geçerli kimlik numarası)', () => {
    it('talep edenin İKİNCİ hesabı da dışlanır', () => {
      expect(count([partner('talep', P1), partner('talep-ikinci', P1)], 'talep')).toBe(0);
      expect(count([partner('talep', P1), partner('talep-ikinci', P1), partner('b', P2)], 'talep')).toBe(1);
    });

    it('talep eden personel hesabı + aynı kişinin ortak hesabı: ortak hesap dışlanır (kart türü fark etmez)', () => {
      expect(count([account('personel', { staff: { tckn: P1 } }), partner('ortak', P1), partner('b', P2)], 'personel')).toBe(1);
    });

    it('iki onaycı hesabı aynı kişiyse TEK kişi sayılır', () => {
      expect(count([partner('a1', P2), partner('a2', P2)], null)).toBe(1);
      expect(count([partner('a1', P2), partner('a2', P2), partner('b', P3)], null)).toBe(2);
    });

    it('kimlik numarası olmayan / geçersiz onaycı hesapları sayılmaz (gerçek karar bunları reddeder)', () => {
      const delegate = (id: string, tckn?: string | null) => account(id, { lawyer: { rank: 'LAWYER', delegate: true, tckn } });
      expect(count([delegate('d1'), delegate('d2', '12345678901'), partner('a', P1)], null)).toBe(1);
      // Kimliği kanıtsız talep edende "0 onaycı" uydurulmaz: sayı üretilmez.
      expect(count([delegate('d1'), partner('a', P1)], 'd1')).toBeNull();
    });
  });

  describe('yetkisiz hesaplar sayılmaz', () => {
    it.each([
      ['personel kartlı hesap (ortak avukat kartı olsa bile)', account('x', { lawyer: { rank: 'PARTNER', tckn: P2 }, staff: true })],
      ['yalnız personel', account('x', { staff: { tckn: P2 } })],
      ['kartsız ADMIN', account('x', { role: 'ADMIN' })],
      ['yetki verilmemiş avukat', account('x', { lawyer: { rank: 'LAWYER', tckn: P2 } })],
      ['yönetici avukat (MANAGER) — yetki verilmemiş', account('x', { lawyer: { rank: 'MANAGER', tckn: P2 } })],
      ['pasif kullanıcı', account('x', { lawyer: { rank: 'PARTNER', tckn: P2 }, isActive: false })],
      ['başka büronun ortağı', account('x', { lawyer: { rank: 'PARTNER', tckn: P2 }, tenantId: 'tenant-b' })],
      ['VIEWER rolündeki ortak (yazma kapısı reddeder)', account('x', { lawyer: { rank: 'PARTNER', tckn: P2 }, role: 'VIEWER' })],
    ])('%s', (_name, candidate) => {
      expect(count([candidate], null)).toBe(0);
      expect(count([candidate, partner('a', P1)], null)).toBe(1);
    });

    it('başka büronun avukat kartındaki kimlik numarası bu büroda kişi bağı kurmaz', () => {
      // Talep edenin kartı başka büroya aitse aday kümesi boştur: kişi kanıtlanamaz, sayı üretilmez (gerçek karar da reddeder).
      const requester = account('talep', { lawyer: { rank: 'LAWYER', tckn: P1, tenantId: 'tenant-b' } });
      expect(count([requester, partner('ortak', P1)], 'talep')).toBeNull();
    });
  });
});

describe('decisionActorDisplayName / distributionRejectionNoteOf', () => {
  it('ad + soyad; boşsa null', () => {
    expect(decisionActorDisplayName({ name: ' Sentetik ', surname: 'Onaycı' })).toBe('Sentetik Onaycı');
    expect(decisionActorDisplayName({ name: 'Tek', surname: '' })).toBe('Tek');
    expect(decisionActorDisplayName({ name: ' ', surname: null })).toBeNull();
    expect(decisionActorDisplayName(null)).toBeNull();
  });

  it('yalnız dağıtım kapsamındaki ret kaydının gerekçesi okunur', () => {
    expect(distributionRejectionNoteOf({ scope: 'DISTRIBUTION', note: 'Belge eksik' })).toBe('Belge eksik');
    expect(distributionRejectionNoteOf({ scope: 'DISTRIBUTION', note: null })).toBeNull();
    expect(distributionRejectionNoteOf({ scope: 'DISTRIBUTION' })).toBeNull();
    expect(distributionRejectionNoteOf({ scope: 'SEND', note: 'başka eksen' })).toBeUndefined();
    expect(distributionRejectionNoteOf(null)).toBeUndefined();
    expect(distributionRejectionNoteOf(['DISTRIBUTION'])).toBeUndefined();
  });
});

describe('attachDistributionDecisionView', () => {
  const at = new Date('2026-03-04T05:06:07.000Z');
  const row = (id: string, data: Partial<{ status: string; createdById: string; expenseApprovalStatus: string; approvedAt: Date | null; approvedById: string | null }> = {}) => ({
    id,
    status: 'PENDING',
    createdById: 'talep',
    expenseApprovalStatus: 'PENDING_APPROVAL',
    approvedAt: null,
    approvedById: null,
    totalAmount: 100,
    ...data,
  });

  function makeDb(opts: { accounts?: DistributionApproverAccount[]; names?: Array<{ id: string; name: string; surname: string }>; logs?: Array<{ expenseRequestId: string; details: unknown }> } = {}) {
    const userFindMany = jest.fn(async (args: { select: Record<string, unknown> }) => ('name' in args.select ? opts.names ?? [] : opts.accounts ?? []));
    const logFindMany = jest.fn(async () => opts.logs ?? []);
    return { db: { user: { findMany: userFindMany }, expenseAuditLog: { findMany: logFindMany } } as never, userFindMany, logFindMany };
  }
  const OPTIONS = { systemRequesterId: 'system', approverCountAvailable: true, actorUserId: 'b', financeApprovers: new Set(['talep', 'b', 'c']) };
  /** Karar bilgisi bulunmayan satır (yalnız verilen alanlar dolu). */
  const view = (over: Record<string, unknown> = {}) => ({ independentApproverCount: null, canDecide: false, decidedByName: null, decidedAt: null, rejectionNote: null, rejectionNoteRecorded: false, ...over });

  it('boş liste: sorgu yok', async () => {
    const { db, userFindMany, logFindMany } = makeDb();
    expect(await attachDistributionDecisionView(db, T, [], OPTIONS)).toEqual([]);
    expect(userFindMany).not.toHaveBeenCalled();
    expect(logFindMany).not.toHaveBeenCalled();
  });

  it('bekleyen talepler: TEK havuz okuması bütün taleplerde paylaşılır; mevcut alanlar aynen kalır', async () => {
    const { db, userFindMany, logFindMany } = makeDb({ accounts: [partner('talep', P1), partner('b', P2)] });

    const out = await attachDistributionDecisionView(db, T, [row('r1'), row('r2', { createdById: 'system' }), row('r3', { createdById: 'b' })], OPTIONS);

    expect(out.map((r) => [r.id, r.totalAmount, r.distributionDecision])).toEqual([
      ['r1', 100, view({ independentApproverCount: 1, canDecide: true })],
      ['r2', 100, view({ independentApproverCount: 2, canDecide: true })],
      ['r3', 100, view({ independentApproverCount: 1 })],
    ]);
    expect(userFindMany).toHaveBeenCalledTimes(1);
    expect(logFindMany).not.toHaveBeenCalled();
    const args = userFindMany.mock.calls[0][0] as unknown as { where: { tenantId: string; OR: Array<Record<string, unknown>> }; select: Record<string, unknown> };
    // Büro sınırı + 'system' bir hesap kimliği olarak ARANMAZ + ad / e-posta SEÇİLMEZ.
    expect(args.where.tenantId).toBe(T);
    expect(args.where.OR[0]).toEqual({ id: { in: ['talep', 'b'] } });
    expect(Object.keys(args.select).sort()).toEqual(['id', 'isActive', 'lawyer', 'role', 'staffMember', 'tenantId']);
  });

  it('talep edenin kimliği kanıtsızsa sayı yerine nedeni döner ve karar düğmesi çıkmaz (R06 / S34)', async () => {
    const { db } = makeDb({ accounts: [account('talep', { role: 'ADMIN' }), partner('b', P2)] });
    const [out] = await attachDistributionDecisionView(db, T, [row('r1')], OPTIONS);
    expect(out.distributionDecision).toEqual(view({ requesterIdentityUnproven: true }));
  });

  it('görünüm kapsamı verilirse talebi göremeyen onaycı YALNIZ o talepte sayılmaz; kapsam onaycı başına bir kez sorulur (K-EK-01)', async () => {
    const { db } = makeDb({ accounts: [partner('talep', P1), partner('b', P2), partner('c', P3), account('avukat', { lawyer: { rank: 'LAWYER' } })] });
    const visibleTo = jest.fn(async (approverId: string, _requestIds: readonly string[]) => new Set(approverId === 'b' ? ['r1', 'r2'] : ['r2']));

    const out = await attachDistributionDecisionView(db, T, [row('r1'), row('r2'), row('iptal', { status: 'CANCELLED' })], { ...OPTIONS, visibleTo });

    expect(out.map((r) => r.distributionDecision.independentApproverCount)).toEqual([1, 2, null]);
    // Sıradan avukat için kapsam sorulmaz; iptal edilmiş talep sorguya girmez.
    expect(visibleTo.mock.calls).toEqual([['talep', ['r1', 'r2']], ['b', ['r1', 'r2']], ['c', ['r1', 'r2']]]);
  });

  it("'system' sınıflandırması tam eşitliktir: benzer değerler talep eden hesap sayılır", async () => {
    const { db, userFindMany } = makeDb({ accounts: [partner('System', P1), partner('b', P2)] });

    const out = await attachDistributionDecisionView(db, T, [row('r1', { createdById: 'System' })], OPTIONS);

    expect(out[0].distributionDecision.independentApproverCount).toBe(1);
    expect((userFindMany.mock.calls[0][0] as unknown as { where: { OR: unknown[] } }).where.OR[0]).toEqual({ id: { in: ['System'] } });
  });

  it('karar verilmiş / iptal edilmiş talepte sayım null (0 değil); havuz okunmaz', async () => {
    const { db, userFindMany } = makeDb({ names: [{ id: 'b', name: 'Sentetik', surname: 'Onaycı' }] });

    const out = await attachDistributionDecisionView(
      db,
      T,
      [row('onayli', { expenseApprovalStatus: 'APPROVED', approvedAt: at, approvedById: 'b' }), row('iptal', { status: 'CANCELLED' })],
      OPTIONS,
    );

    expect(out[0].distributionDecision).toEqual(view({ decidedByName: 'Sentetik Onaycı', decidedAt: at.toISOString() }));
    expect(out[1].distributionDecision).toEqual(view());
    expect(userFindMany).toHaveBeenCalledTimes(1); // yalnız karar veren adı
    expect((userFindMany.mock.calls[0][0] as unknown as { where: unknown }).where).toEqual({ tenantId: T, id: { in: ['b'] } });
  });

  it('ret: en SON dağıtım reddinin gerekçesi; başka kapsamdaki kayıt atlanır; karar veren bulunamazsa ad null, zaman kalır', async () => {
    const { db, logFindMany } = makeDb({
      names: [],
      logs: [
        { expenseRequestId: 'red', details: { scope: 'SEND', note: 'başka eksen' } },
        { expenseRequestId: 'red', details: { scope: 'DISTRIBUTION', note: 'Son gerekçe' } },
        { expenseRequestId: 'red', details: { scope: 'DISTRIBUTION', note: 'Eski gerekçe' } },
      ],
    });

    const out = await attachDistributionDecisionView(db, T, [row('red', { expenseApprovalStatus: 'REJECTED', approvedAt: at, approvedById: 'silinmis' })], { ...OPTIONS, actorUserId: 'talep' });

    expect(out[0].distributionDecision).toEqual(view({ decidedAt: at.toISOString(), rejectionNote: 'Son gerekçe', rejectionNoteRecorded: true }));
    expect(logFindMany).toHaveBeenCalledWith({
      where: { expenseRequestId: { in: ['red'] }, action: 'APPROVAL_REJECTED', expenseRequest: { tenantId: T } },
      select: { expenseRequestId: true, details: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  it('onaylı talepte denetim kaydı okunmaz ve gerekçe null', async () => {
    const { db, logFindMany } = makeDb({ names: [] });
    const out = await attachDistributionDecisionView(db, T, [row('onayli', { expenseApprovalStatus: 'APPROVED', approvedAt: null, approvedById: null })], OPTIONS);
    expect(out[0].distributionDecision).toEqual(view());
    expect(logFindMany).not.toHaveBeenCalled();
  });

  it('onaycı yeterliliği doğrulanamayan kurulumda sayım üretilmez (null) — "onaycı yok" denmez', async () => {
    const { db, userFindMany } = makeDb({ accounts: [partner('b', P2)] });
    const out = await attachDistributionDecisionView(db, T, [row('r1')], { ...OPTIONS, approverCountAvailable: false });
    expect(out[0].distributionDecision).toEqual(view()); // sayı yok, düğme de yok
    expect(userFindMany).not.toHaveBeenCalled();
  });

  describe('FINAL R03 D06-3 — canDecide: okuyan kullanıcı bu kararı verebilir mi', () => {
    const accounts = [partner('talep', P1), partner('talep-ikinci', P1), partner('b', P2), partner('c', P3), account('avukat', { lawyer: { rank: 'LAWYER', tckn: '30000000014' } }), account('izleyici', { role: 'VIEWER', lawyer: { rank: 'PARTNER' } }), account('admin', { role: 'ADMIN' })];
    const decide = async (actorUserId: string | undefined, data: Parameters<typeof row>[1] = {}, extra: object = {}) =>
      (await attachDistributionDecisionView(makeDb({ accounts }).db, T, [row('r1', data)], { ...OPTIONS, actorUserId, ...extra }))[0].distributionDecision.canDecide;

    it('yalnız bağımsız, yetkili ve yazabilen hesapta true; talep edenin aynı kişiye ait ikinci hesabında false', async () => {
      const result: Record<string, boolean> = {};
      for (const { id } of accounts) result[id] = await decide(id);
      expect(result).toEqual({ talep: false, 'talep-ikinci': false, b: true, c: true, avukat: false, izleyici: false, admin: false });
      expect(await decide('talep', { createdById: 'system' })).toBe(true);
    });

    it('karar verilmiş, iptal edilmiş, kapsam dışı ya da okuyanı bilinmeyen talepte false (bilinmeyen yetki sayılmaz)', async () => {
      expect(await decide('b', { expenseApprovalStatus: 'APPROVED' })).toBe(false);
      expect(await decide('b', { status: 'CANCELLED' })).toBe(false);
      expect(await decide('b', {}, { visibleTo: async (id: string) => new Set(id === 'b' ? [] : ['r1']) })).toBe(false);
      expect(await decide('b', {}, { visibleTo: async (id: string) => new Set(id === 'b' ? ['r1'] : []) })).toBe(true);
      expect(await decide(undefined)).toBe(false);
      expect(await decide('olmayan-hesap')).toBe(false);
    });
  });

  describe('FINAL R03 D06-2 — ret gerekçesinin metni', () => {
    const accounts = [partner('talep-ikinci', P1), partner('b', P2), account('avukat', { lawyer: { rank: 'LAWYER' } }), account('izleyici', { role: 'VIEWER', lawyer: { rank: 'PARTNER' } }), account('admin', { role: 'ADMIN' })];
    const logs = [{ expenseRequestId: 'red', details: { scope: 'DISTRIBUTION', note: 'Gizli gerekçe' } }];
    const read = async (actorUserId: string | undefined, extra: object = {}) =>
      (await attachDistributionDecisionView(makeDb({ accounts, logs }).db, T, [row('red', { expenseApprovalStatus: 'REJECTED', approvedAt: at })], { ...OPTIONS, actorUserId, ...extra }))[0].distributionDecision;

    it('talebi oluşturan ve dağıtım kararı yetkisi olan okur; ötekine yalnız "kayıtlı" bilgisi gider', async () => {
      for (const actor of ['talep', 'b', 'talep-ikinci']) expect(await read(actor)).toMatchObject({ rejectionNote: 'Gizli gerekçe', rejectionNoteRecorded: true });
      for (const actor of ['avukat', 'izleyici', 'admin', 'olmayan-hesap', undefined]) {
        const out = await read(actor);
        expect({ actor, note: out.rejectionNote, recorded: out.rejectionNoteRecorded }).toEqual({ actor, note: null, recorded: true });
        expect(JSON.stringify(out)).not.toContain('Gizli');
      }
    });

    it('yazma kapsamı dışındaki ya da yeterliliği doğrulanamayan onaycıya metin verilmez; oluşturana verilir', async () => {
      const outside = { visibleTo: async () => new Set<string>() };
      expect((await read('b', outside)).rejectionNote).toBeNull();
      expect((await read('talep', outside)).rejectionNote).toBe('Gizli gerekçe');
      expect((await read('b', { approverCountAvailable: false })).rejectionNote).toBeNull();
      expect((await read('talep', { approverCountAvailable: false })).rejectionNote).toBe('Gizli gerekçe');
    });

    it('gerekçe metni olmayan ret kaydı "kayıtlı" sayılmaz', async () => {
      const { db } = makeDb({ accounts, logs: [{ expenseRequestId: 'red', details: { scope: 'DISTRIBUTION', note: null } }] });
      const [out] = await attachDistributionDecisionView(db, T, [row('red', { expenseApprovalStatus: 'REJECTED' })], OPTIONS);
      expect(out.distributionDecision).toMatchObject({ rejectionNote: null, rejectionNoteRecorded: false });
    });
  });
});
