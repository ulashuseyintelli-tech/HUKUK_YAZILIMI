import { Controller, Get, NotFoundException, Post, Put, Delete, Body, Param, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { TariffService, TariffData, TariffSummary } from './tariff.service';
import { TariffChangeService } from './tariff-change.service';
import { GazetteWatcherService, GazetteNotification } from './gazette-watcher.service';
import { turkeyToday } from '../../common/turkey-calendar';
import type { Tariff as SharedTariff } from '@shared/types';

/** Kayıtlı olmayan tarife başarı koduyla dönmez. <remarks>Çağrıldığı yerler: TariffController.getActiveTariff() / getTariff() / exportTariff()</remarks> */
const tariffNotFound = (year: string): NotFoundException =>
  new NotFoundException({ code: 'TARIFF_NOT_FOUND', message: `${year} yılı harç ve masraf tarifesi kayıtlı değil.` });

// F02-D-2 dilim 2 (owner "Burada başla" 30.10.2026): VIEWER tarife oluşturamaz / güncelleyemez / silemez / içe aktaramaz (dosya yazma),
// Resmî Gazete bildirimini okundu işaretleyemez, manuel kontrol tetikleyemez (durum yazma + dış RSS çekimi). Ölçülen boşluk: yalnız JWT;
// TariffService ve GazetteWatcherService rol sormuyor. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard` (JwtAuthGuard'dan
// SONRA). Okuma uçları (liste, aktif, yıl, dışa aktarım, gazete bildirimleri/durum) DEĞİŞMEZ.
@Controller('tariffs')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class TariffController {
  constructor(
    private readonly tariffService: TariffService,
    private readonly gazetteWatcher: GazetteWatcherService,
    private readonly changes: TariffChangeService,
  ) {}

  // Tum tarifeleri listele
  @Get()
  getAllTariffs(): TariffSummary[] {
    return this.tariffService.getAllTariffs();
  }

  // Aktif tarifeyi getir
  @Get('active')
  getActiveTariff(): SharedTariff {
    const tariff = this.tariffService.getActiveTariff();
    if (!tariff) {
      throw tariffNotFound(turkeyToday().slice(0, 4));
    }
    return tariff;
  }

  // Belirli yilin tarifesini getir
  @Get(':year')
  getTariff(@Param('year') year: string): SharedTariff {
    const tariff = this.tariffService.getTariff(parseInt(year));
    if (!tariff) {
      throw tariffNotFound(year);
    }
    return tariff;
  }

  // R06b S27 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): dört yazma da yetki, dayanak (`basis`) ve denetim iziyle
  // TariffChangeService'ten geçer; ret 400 / 403 / 409'dur.
  // Yeni tarife olustur (onceki yildan kopyala)
  @Post(':year/create')
  async createTariff(
    @Param('year') year: string,
    @Body() body: { basis?: unknown },
    @Request() req: any,
  ): Promise<{ success: boolean; message: string; tariff: TariffData }> {
    const tariff = await this.changes.create(req.user, Number(year), body?.basis);
    return { success: true, message: `${year} yili tarifesi kaydedildi`, tariff };
  }

  // Tarifeyi guncelle
  @Put(':year')
  async updateTariff(
    @Param('year') year: string,
    @Body() body: TariffData & { basis?: unknown },
    @Request() req: any,
  ): Promise<{ success: boolean; message: string }> {
    const { basis, ...data } = body ?? ({} as TariffData & { basis?: unknown });
    await this.changes.update(req.user, Number(year), data, basis);
    return { success: true, message: `${year} yili tarifesi kaydedildi` };
  }

  // Tarifeyi geri cek (metin saklanir)
  @Delete(':year')
  async deleteTariff(
    @Param('year') year: string,
    @Body() body: { basis?: unknown },
    @Request() req: any,
  ): Promise<{ success: boolean; message: string }> {
    await this.changes.retire(req.user, Number(year), body?.basis);
    return { success: true, message: `${year} yili tarifesi geri cekildi` };
  }

  // JSON'dan import et
  @Post(':year/import')
  async importTariff(
    @Param('year') year: string,
    @Body() body: any,
    @Request() req: any,
  ): Promise<{ success: boolean; message: string }> {
    const { basis, ...jsonData } = body ?? {};
    await this.changes.import(req.user, Number(year), jsonData, basis);
    return { success: true, message: `${year} yili tarifesi kaydedildi` };
  }

  // JSON olarak export et
  @Get(':year/export')
  exportTariff(@Param('year') year: string): TariffData {
    const tariff = this.tariffService.getTariffData(parseInt(year));
    if (!tariff) {
      throw tariffNotFound(year);
    }
    return tariff;
  }

  // ============================================
  // RESMI GAZETE IZLEYICI ENDPOINT'LERI
  // ============================================

  // Resmi Gazete bildirimlerini getir
  @Get('gazette/notifications')
  getGazetteNotifications(): GazetteNotification[] {
    return this.gazetteWatcher.getNotifications();
  }

  // Okunmamis bildirimleri getir
  @Get('gazette/notifications/unread')
  getUnreadNotifications(): { count: number; notifications: GazetteNotification[] } {
    return {
      count: this.gazetteWatcher.getUnreadCount(),
      notifications: this.gazetteWatcher.getNotifications(true),
    };
  }

  // Bildirimi okundu olarak isaretle
  @Post('gazette/notifications/:id/read')
  markNotificationAsRead(@Param('id') id: string): { success: boolean } {
    return { success: this.gazetteWatcher.markAsRead(id) };
  }

  // Tum bildirimleri okundu olarak isaretle
  @Post('gazette/notifications/read-all')
  markAllNotificationsAsRead(): { success: boolean; count: number } {
    const count = this.gazetteWatcher.markAllAsRead();
    return { success: true, count };
  }

  // Manuel kontrol tetikle
  @Post('gazette/check')
  async checkGazette(): Promise<{ success: boolean; newCount: number; notifications: GazetteNotification[] }> {
    return this.gazetteWatcher.manualCheck();
  }

  // Son kontrol zamanini getir
  @Get('gazette/status')
  getGazetteStatus(): { lastCheck: Date | null; unreadCount: number } {
    return {
      lastCheck: this.gazetteWatcher.getLastCheckTime(),
      unreadCount: this.gazetteWatcher.getUnreadCount(),
    };
  }
}
