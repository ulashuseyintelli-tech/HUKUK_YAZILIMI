/**
 * K-EK-13 — kısıtlı profil, veritabanındaki `f03_guard` işlevi olmadan açılmaz ve nedenini yazar.
 *
 * Denetim gerçek `F03ProfileModule` ile Nest açılışında ölçülür; katalog yanıtı sentetiktir. Gerçek veritabanı ve gerçek
 * AppModule ile ölçüm `f03-restricted-role` ve `f03-guard-install` testlerindedir.
 */
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import * as policy from './f03-boundary';
import { F03ProfileModule } from './f03-profile.module';

const catalog = jest.fn();

@Global()
@Module({ providers: [{ provide: PrismaService, useValue: { $queryRaw: catalog } }], exports: [PrismaService] })
class SyntheticPrismaModule {}

async function start() {
  const moduleRef = await Test.createTestingModule({ imports: [SyntheticPrismaModule, F03ProfileModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  try {
    await app.init();
  } finally {
    await app.close();
  }
}

describe('F03 kısıtlı profil — açılış denetimi (K-EK-13)', () => {
  beforeEach(() => catalog.mockReset());
  afterEach(() => { Object.assign(policy, { limited: true }); });

  it('işlev kurulu değilse uygulama açılmaz; nedeni ve yapılacak iş yazılır', async () => {
    catalog.mockResolvedValue([]);
    await expect(start()).rejects.toThrow(
      'F03_GUARD_MISSING: Kısıtlı profil açılamaz. Veritabanında f03_guard.clear_channels işlevi kurulu değil. '
      + 'Veritabanı yöneticisi scripts/f03-guard-v1.sql dosyasını API\'nin veritabanı rolü için çalıştırmalı, ardından API yeniden başlatılmalıdır.',
    );
  });

  it('işlev var ama API\'nin rolü çalıştıramıyorsa da açılmaz; kurulu işlev için hak verilmesini söyler, yeniden kurulumu değil', async () => {
    catalog.mockResolvedValue([{ callable: false }]);
    const refusal = await start().then(() => null, (error: Error) => error.message);
    expect(refusal).toBe(
      'F03_GUARD_DENIED: Kısıtlı profil açılamaz. API\'nin veritabanı rolü f03_guard.clear_channels işlevini çalıştıramıyor. '
      + 'İşlev yalnız kurulumda yazılan rol içindir: önce API\'nin o rolle bağlandığını denetleyin. Rol doğruysa veritabanı yöneticisi '
      + 'ona f03_guard şemasında USAGE, işlevde EXECUTE hakkı vermeli, ardından API yeniden başlatılmalıdır.',
    );
  });

  it('işlev kurulu ve çalıştırılabilirse açılır', async () => {
    catalog.mockResolvedValue([{ callable: true }]);
    await expect(start()).resolves.toBeUndefined();
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  // Alanın gerçek üretilmiş istemcideki tanımı, eski şemadan üretilmiş istemcideki biçime (`@default(false)`) çevrilir.
  const staffField = (name: string) =>
    Prisma.dmmf.datamodel.models.find((model) => model.name === 'StaffMember')!.fields.find((field) => field.name === name)!;

  it.each(['canSeeFinance', 'canApproveFinance', 'canPrepareCollectionDisposition'])(
    'istemci %s sütununu eklemeye katıyorsa uygulama açılmaz ve veritabanına hiç gidilmez', async (name) => {
      catalog.mockResolvedValue([{ callable: true }]);
      const stale = jest.replaceProperty(staffField(name), 'default', false);
      try {
        await expect(start()).rejects.toThrow(
          `F03_CLIENT_MISMATCH: Kısıtlı profil açılamaz. Yüklenen Prisma istemcisi StaffMember.${name} varsayılanını veritabanına bırakmıyor.`,
        );
        expect(catalog).not.toHaveBeenCalled();
      } finally {
        stale.restore();
      }
    },
  );

  it('istemcide personel modeli yoksa da açılmaz (eksik ya da başka şemadan üretilmiş istemci)', async () => {
    const other = jest.replaceProperty(Prisma.dmmf.datamodel, 'models', []);
    try {
      await expect(start()).rejects.toThrow('F03_CLIENT_MISMATCH');
    } finally {
      other.restore();
    }
  });

  it('tam profilde istemci denetimi devreye girmez', async () => {
    Object.assign(policy, { limited: false });
    const stale = jest.replaceProperty(staffField('canSeeFinance'), 'default', false);
    try {
      await expect(start()).resolves.toBeUndefined();
    } finally {
      stale.restore();
    }
  });

  it('profil kapalıyken veritabanına hiçbir sorgu gitmez ve uygulama açılır', async () => {
    Object.assign(policy, { limited: false });
    await expect(start()).resolves.toBeUndefined();
    expect(catalog).not.toHaveBeenCalled();
  });
});
