/**
 * K-EK-13 — kısıtlı profil, veritabanındaki `f03_guard` işlevi olmadan açılmaz ve nedenini yazar.
 *
 * Denetim gerçek `F03ProfileModule` ile Nest açılışında ölçülür; katalog yanıtı sentetiktir. Gerçek veritabanı ve gerçek
 * AppModule ile ölçüm `f03-restricted-role` ve `f03-guard-install` testlerindedir.
 */
jest.mock('./f03-boundary', () => ({ ...jest.requireActual('./f03-boundary'), limited: true }));

import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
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

  it('işlev var ama API\'nin rolü çalıştıramıyorsa da açılmaz', async () => {
    catalog.mockResolvedValue([{ callable: false }]);
    await expect(start()).rejects.toThrow(/^F03_GUARD_DENIED: Kısıtlı profil açılamaz\. API'nin veritabanı rolü .* çalıştıramıyor\. .*f03-guard-v1\.sql/);
  });

  it('işlev kurulu ve çalıştırılabilirse açılır', async () => {
    catalog.mockResolvedValue([{ callable: true }]);
    await expect(start()).resolves.toBeUndefined();
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it('profil kapalıyken veritabanına hiçbir sorgu gitmez ve uygulama açılır', async () => {
    Object.assign(policy, { limited: false });
    await expect(start()).resolves.toBeUndefined();
    expect(catalog).not.toHaveBeenCalled();
  });
});
