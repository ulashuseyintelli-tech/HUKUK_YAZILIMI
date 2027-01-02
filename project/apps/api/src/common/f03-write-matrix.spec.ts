/**
 * K-EK-12 — kısıtlı profilde varsayılan ret: her yazma ucu ya belgeli izin matrisindedir ya 403 F03_READ_ONLY döner.
 *
 * Rotalar elle yazılmaz: gerçek `AppModule` grafiğindeki bütün denetleyicilerden okunur ve AppModule'e gerçekten kayıtlı
 * genel ara katmanlar her yazma ucu için çalıştırılır. Yeni bir uç eklendiğinde test onu kendiliğinden ölçer.
 * Uygulama açılmaz, veritabanı yoktur; kısıtlı rolle gerçek yazma `f03-restricted-role` HTTP testindedir.
 */
// CaseController grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir.
jest.mock('pdf-poppler', () => ({ convert: async () => { throw new Error('PDF bu testin kapsamı dışında'); } }));
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

// CI liste koşucusu NODE_ENV atamaz; tohum veri uçları yalnız test ortamında kayıtlıdır ve onlar da ölçülmelidir. AppModule'den önce kurulur.
process.env.NODE_ENV = 'test';

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CallHandler, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Prisma } from '@prisma/client';
import { EMPTY } from 'rxjs';
import { AppModule } from '../app.module';
import { F03_CLOSED_READ_COLUMNS, F03_DB_READ_RIGHTS, F03_TEST_REASONED_READS, F03_TEST_ROLE_READS } from './__tests__/f03-read-rights';
import { moduleGraph, WriteRoute, writeRoutesOf } from './__tests__/f03-write-routes';
import * as policy from './f03-boundary';
import { F03ReadGuard } from './f03-read.guard';
import { F03_DB_WRITE_RIGHTS, F03_PENDING_DB_WRITE_RIGHTS, F03_PREVIEW_ROUTES, F03_WRITE_ROUTES } from './f03-write-matrix';

const { controllers, interceptors } = moduleGraph(AppModule);
const writeRoutes = writeRoutesOf(controllers);

/** Uca takılı F03 koruması ile AppModule'e kayıtlı genel ara katmanların verdiği karar: geçen uç 'GECER', yoksa ret kodu. */
function verdict(route: WriteRoute): string {
  const context = {
    getType: () => 'http',
    getClass: () => route.controller,
    getHandler: () => route.handler,
    switchToHttp: () => ({ getRequest: () => ({ method: route.method }) }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => EMPTY };
  try {
    const guards = [route.controller, route.handler].flatMap((target) => Reflect.getMetadata(GUARDS_METADATA, target) ?? []);
    if (guards.includes(F03ReadGuard)) new F03ReadGuard().canActivate(context);
    interceptors.forEach((Interceptor) => new Interceptor().intercept(context, next));
    return 'GECER';
  } catch (error) {
    return error instanceof ForbiddenException ? String((error.getResponse() as { code?: string }).code) : `BEKLENMEYEN ${String(error)}`;
  }
}

const listed = (route: WriteRoute) => route.key in F03_WRITE_ROUTES || F03_PREVIEW_ROUTES.has(route.key);

describe('F03 kısıtlı profil — yazma izin matrisi ile rotaların karşılaştırılması (K-EK-12)', () => {
  it('rotalar gerçek uygulama grafiğinden okundu; her fiil tanınıyor', () => {
    expect(controllers.length).toBeGreaterThan(110);
    expect(writeRoutes.length).toBeGreaterThan(550);
    expect([...new Set(writeRoutes.map((route) => route.method))].sort()).toEqual(['DELETE', 'PATCH', 'POST', 'PUT']);
    expect(writeRoutes.map((route) => route.key)).toEqual(expect.arrayContaining(['POST /tasks', 'POST /cases', 'DELETE /cases/:id', 'POST /seed/clients']));
  });

  it('her yazma ucu ya matriste (ya da belgeli önizleme listesinde) ya da 403 F03_READ_ONLY', () => {
    const open = writeRoutes.filter((route) => !listed(route) && verdict(route) !== 'F03_READ_ONLY');
    expect(open.map((route) => `${route.key} → ${verdict(route)}`)).toEqual([]);
  });

  // S49-A: dosya satırı bu profilde kilitlenemez; iptal talebi ile kapatmanın yarışı, uçların hepsi kapalı olduğu için doğmaz.
  it('tahsilat iptali ve dosya kapatma uçlarının hiçbiri kısıtlı profilde çalışmaz', () => {
    const keys = ['POST /collections/:id/cancel', 'POST /cases/:id/collections/:collectionId/cancel', 'POST /case-status/:caseId/change', 'PUT /cases/:id', 'PATCH /cases/:id'];
    expect(keys.map((key) => { const route = writeRoutes.find((row) => row.key === key); return [key, route && verdict(route)]; })).toEqual(keys.map((key) => [key, 'F03_READ_ONLY']));
  });

  it('matristeki her uç ve belgeli her önizleme açık kalır', () => {
    const closed = writeRoutes.filter((route) => listed(route) && verdict(route) !== 'GECER');
    expect(closed.map((route) => `${route.key} → ${verdict(route)}`)).toEqual([]);
  });

  it('VIEWER işareti tek başına ucu açmaz: işaretli olup iz yazan UYAP mal varlığı sorgusu kapalıdır, öteki işaretli uçlar belgelidir', () => {
    const marked = writeRoutes.filter((route) => route.readOnlyPost);
    expect(marked.filter((route) => !F03_PREVIEW_ROUTES.has(route.key)).map((route) => `${route.key} → ${verdict(route)}`).sort())
      .toEqual(['POST /claim-items/calculate-interest → F03_READ_ONLY', 'POST /policy-engine/cases/:caseId/can-perform-action → F03_READ_ONLY',
        // Y-60 (16-A): kimlik erişim izi yazarlar; önizleme listesinde değil, yazma matrisinde belgelidirler.
        'POST /template-engine/takip-talebi/pdf → GECER', 'POST /template-engine/takip-talebi/word → GECER', 'POST /template-engine/takip-talebi/xml → GECER',
        'POST /uyap/debtor/assets → F03_READ_ONLY']);
    expect([...F03_PREVIEW_ROUTES].filter((key) => key in F03_WRITE_ROUTES || !marked.some((route) => route.key === key))).toEqual([]);
  });

  it('matristeki her satır uygulamada tam bir uca karşılık gelir', () => {
    const count = (key: string) => writeRoutes.filter((route) => route.key === key).length;
    expect([...Object.keys(F03_WRITE_ROUTES), ...F03_PREVIEW_ROUTES].filter((key) => count(key) !== 1)).toEqual([]);
  });

  it('matris yalnız belgeli veritabanı haklarını kullanır: başka tablo, silme ya da silme ucu yok', () => {
    const undocumented = Object.entries(F03_WRITE_ROUTES).flatMap(([key, { writes }]) => writes
      .filter((write) => {
        const [table, operation] = write.split(':');
        return !(F03_DB_WRITE_RIGHTS[table] ?? F03_PENDING_DB_WRITE_RIGHTS[table])?.[operation as 'INSERT' | 'UPDATE'];
      })
      .map((write) => `${key} → ${write}`));
    expect(undocumented).toEqual([]);
    expect(Object.keys(F03_WRITE_ROUTES).filter((key) => key.startsWith('DELETE '))).toEqual([]);
  });

  it('politikada bekleyen ek hak üç tablodadır: belge hesap kaydı ve mali yetki geçmişi (yalnız okuma ve ekleme), izin satırı; politika listesinde yoktur', () => {
    expect(Object.keys(F03_PENDING_DB_WRITE_RIGHTS)).toEqual(['InterestCalculationRecord', 'PermissionGrant', 'FinanceAuthorityChange']);
    expect(Object.keys(F03_DB_WRITE_RIGHTS).filter((table) => table in F03_PENDING_DB_WRITE_RIGHTS)).toEqual([]);
    for (const table of ['InterestCalculationRecord', 'FinanceAuthorityChange']) {
      const model = Prisma.dmmf.datamodel.models.find((item) => item.name === table)!;
      const all = model.fields.filter((field) => field.kind !== 'object').map((field) => field.name).sort();
      const { SELECT, INSERT: added, ...rest } = F03_PENDING_DB_WRITE_RIGHTS[table];
      expect([[...SELECT!].sort(), [...(added as readonly string[])].sort(), rest]).toEqual([all, all, {}]);
    }
  });

  it('görev açma izninin ek hakkı iki uçtadır ve satırın kimliğini değiştirmez', () => {
    expect(Object.entries(F03_WRITE_ROUTES).filter(([, { writes }]) => writes.some((write) => write.startsWith('PermissionGrant:'))).map(([key]) => key))
      .toEqual(['POST /office/view-all-permissions', 'POST /office/view-all-permissions/revoke']);
    const { INSERT, UPDATE } = F03_PENDING_DB_WRITE_RIGHTS.PermissionGrant;
    expect(UPDATE).toEqual(['updatedAt', 'validUntil']);
    const columns = Prisma.dmmf.datamodel.models.find((item) => item.name === 'PermissionGrant')!.fields.filter((field) => field.kind !== 'object').map((field) => field.name);
    expect([...(INSERT as readonly string[])].sort()).toEqual(columns.sort());
  });

  it('belgeli haklar şemayla uyumlu: her tablo ve sütun şemada var; mali yetki sütunları listede yok', () => {
    const schema = readFileSync(resolve(__dirname, '../../prisma/schema.prisma'), 'utf8');
    const model = (table: string) => new RegExp(`^model ${table} \\{([\\s\\S]*?)^\\}`, 'm').exec(schema)?.[1] ?? '';
    const missing = Object.entries(F03_DB_WRITE_RIGHTS).flatMap(([table, rights]) => [rights.INSERT, rights.UPDATE]
      .flatMap((columns) => (Array.isArray(columns) ? columns : []))
      .filter((column) => !new RegExp(`^\\s+${column}\\s`, 'm').test(model(table)))
      .map((column) => `${table}.${column}`));
    expect(missing).toEqual([]);
    expect(Object.keys(F03_DB_WRITE_RIGHTS).filter((table) => model(table) === '')).toEqual([]);
    expect(JSON.stringify(F03_DB_WRITE_RIGHTS)).not.toMatch(/canSeeFinance|canApproveFinance|canPrepareCollectionDisposition|password/i);
  });

  describe('okuma hakları sütun düzeyindedir (F03-NORMAL-07)', () => {
    /** Tablo → modeldeki sütunlar; ilişki alanları sütun değildir. */
    const columns = Object.fromEntries(Prisma.dmmf.datamodel.models.map((item) => [
      item.dbName ?? item.name, item.fields.filter((field) => field.kind !== 'object').map((field) => field.dbName ?? field.name),
    ]));
    /** Okunan tabloların, rolün okuyamadığı model sütunları. */
    const unreadable = (model: Record<string, string[]>) => Object.fromEntries(Object.entries(F03_DB_READ_RIGHTS)
      .map(([table, rights]) => [table, rights === true ? [] : (model[table] ?? []).filter((column) => !rights.includes(column)).sort()] as const)
      .filter(([, closed]) => closed.length > 0));

    it('politikadaki her tablo ve sütun modelde var', () => {
      const missing = Object.entries(F03_DB_READ_RIGHTS).flatMap(([table, rights]) => (columns[table]
        ? (rights === true ? [] : rights).filter((column) => !columns[table].includes(column)).map((column) => `${table}.${column}`)
        : [table]));
      expect(missing).toEqual([]);
    });

    // Burada düşen yeni sütun kısıtlı profilde okunamaz ve tabloyu `select`siz okuyan her uç 403 verir. Politikada olmayan sütunu hak
    // listesine EKLEMEYİN: okuyan yolları açık `select` ile düzeltin ya da politika değişikliğini owner'a götürün.
    it('politikanın vermediği model sütunları yalnız adıyla yazılı olanlardır', () => {
      expect(unreadable(columns)).toEqual(F03_CLOSED_READ_COLUMNS);
    });

    // Özet, listelerin politika 07 (sha256 11bf2dc5…) ile satır satır karşılaştırıldığı hâlden alındı. Testi geçirmek için DEĞİŞTİRMEYİN:
    // önce politika değişmeli, listeler yeni politikayla yeniden karşılaştırılmalıdır.
    it('hak listeleri politikayla karşılaştırılmış hâlinden farklılaşmadı', () => {
      const sorted = (rights: object): unknown => Object.entries(rights).sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value === true ? true : sorted(value)]);
      const digest = createHash('sha256').update(JSON.stringify([sorted(F03_DB_READ_RIGHTS), sorted(F03_DB_WRITE_RIGHTS)])).digest('hex');
      expect(digest).toBe('08d750123beffd6fc84fdb26a4bff71bac2fb111283ddcb19ddc09abeefe7810');
    });

    // R06b EK-M8: test rolü politikadan geniş olamaz; sekiz tabloda yalnız gerekçesi yazılı alanı okur.
    it('test rolü politikanın alt kümesidir; sekiz tabloda gerekçesi yazılmamış alan verilmez', () => {
      const eight = ['Asset', 'ClaimItemLiabilityParty', 'DebtorCommunication', 'EstateHeir', 'ExpenseAuditLog', 'PortalDocument', 'PortalMessage', 'rate_schedule'];
      expect(Object.keys(F03_TEST_REASONED_READS).sort()).toEqual([...eight].sort());
      const wider = Object.entries(F03_TEST_ROLE_READS).flatMap(([table, rights]) => {
        const policyRights = F03_DB_READ_RIGHTS[table];
        if (policyRights === true) return [];
        return rights === true ? [table] : rights.filter((column) => !policyRights?.includes(column)).map((column) => `${table}.${column}`);
      });
      expect(wider).toEqual([]);
      for (const table of eight) {
        const fields = F03_TEST_REASONED_READS[table];
        expect(F03_TEST_ROLE_READS[table] ?? []).toEqual(Object.keys(fields));
        expect(Object.values(fields).filter((reason) => !reason.trim())).toEqual([]);
      }
      expect(eight.filter((table) => table in F03_TEST_ROLE_READS)).toEqual(['Asset', 'EstateHeir']);
    });

    it.each(['DebtorAddress', 'Tebligat', 'ClientStatement'])('%s modeline eklenen yeni sütunu bu denetim yakalar', (table) => {
      const grown = { ...columns, [table]: [...columns[table], 'sentetikYeniSutun'] };
      expect(unreadable(grown)[table]).toContain('sentetikYeniSutun');
    });
  });

  it('profil kapalıyken hiçbir yazma ucu etkilenmez', () => {
    Object.assign(policy, { limited: false });
    try {
      expect(writeRoutes.filter((route) => verdict(route) !== 'GECER').map((route) => route.key)).toEqual([]);
    } finally {
      Object.assign(policy, { limited: true });
    }
  });
});
