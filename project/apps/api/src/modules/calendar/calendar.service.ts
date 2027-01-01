import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { turkeyDayStart, turkeyMonthStartOf } from "../../common/turkey-calendar";
import { PrismaService } from "../../prisma/prisma.service";
import { looseCaseIdWhere } from "../case/case-view-scope.service";
import { requiredDayInput } from "../../common/calendar-day.validator";

/** F02 P3 tarama S7: aday dosya kimliklerinden aktörün görebildiklerini çözer (`null` → süzme yok). */
export type CaseVisibility = (caseIds: Array<string | null>) => Promise<Set<string> | null>;

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * F02 P3 tarama S7 — takvim kaydı dosyaya FK'siz `caseId` ile bağlıdır: aynı sorgunun aday dosya kimlikleri çözülür,
   * dosyalı kayıtlar yalnız görünen dosyalarla sınırlanır; dosyasız kayıtlar kalır. Verilmezse (bayrak kapalı) süzgeç yok.
   */
  private async caseScope(where: Prisma.CalendarEventWhereInput, caseVisibility?: CaseVisibility) {
    if (!caseVisibility) return {};
    const candidates = await this.prisma.calendarEvent.findMany({ where: { ...where, caseId: { not: null } }, distinct: ["caseId"], select: { caseId: true } });
    const filter = looseCaseIdWhere(await caseVisibility(candidates.map((row) => row.caseId)));
    return filter ? { AND: [filter] } : {};
  }

  /**
   * K-EK-09 — yazılacak kayıt okumayla AYNI kurala tabidir: dosyası aktöre görünmeyen (ya da var olmayan) kayıt, var olmayan
   * kayıtla aynı 404'ü alır; kaydı eklemiş olmak dosya erişimi üretmez. Dosyasız kayıt mevcut yetkisinde kalır.
   *
   * @remarks Çağrıldığı yerler: updateEvent() → PUT /calendar/events/:id; deleteEvent() → DELETE /calendar/events/:id.
   */
  private async assertWritableEvent(tenantId: string, eventId: string, caseVisibility?: CaseVisibility): Promise<void> {
    const event = await this.prisma.calendarEvent.findFirst({ where: { id: eventId, tenantId } });
    const visible = event?.caseId ? await caseVisibility?.([event.caseId]) : null;
    if (!event || (visible && !visible.has(event.caseId as string))) {
      throw new NotFoundException("Etkinlik bulunamadı");
    }
  }

  async getEvents(tenantId: string, year: number, month: number, caseVisibility?: CaseVisibility) {
    // Ay sınırları Türkiye takvimindedir
    const where: Prisma.CalendarEventWhereInput = { tenantId, date: { gte: turkeyMonthStartOf(year, month), lt: turkeyMonthStartOf(year, month + 1) } };
    return this.prisma.calendarEvent.findMany({
      where: { ...where, ...(await this.caseScope(where, caseVisibility)) },
      orderBy: { date: "asc" },
    });
  }

  async createEvent(tenantId: string, userId: string, data: {
    title: string;
    description?: string;
    date: string;
    time?: string;
    type: string;
    caseId?: string;
    location?: string;
  }) {
    const event = await this.prisma.calendarEvent.create({
      data: {
        tenantId,
        createdById: userId,
        title: data.title,
        description: data.description,
        date: requiredDayInput(data.date, "Etkinlik tarihi"),
        time: data.time,
        type: data.type,
        caseId: data.caseId,
        location: data.location,
      },
    });

    this.logger.log(`Takvim etkinliği oluşturuldu: ${data.title}`);
    return event;
  }

  async updateEvent(tenantId: string, eventId: string, data: {
    title?: string;
    description?: string;
    date?: string;
    time?: string;
    type?: string;
    location?: string;
    isCompleted?: boolean;
  }, caseVisibility?: CaseVisibility) {
    await this.assertWritableEvent(tenantId, eventId, caseVisibility);

    return this.prisma.calendarEvent.update({
      where: { id: eventId },
      // Gövde tipi çalışma anında süzülmez: yalnız bu alanlar yazılır (kaydın dosyası, bürosu, oluşturanı DEĞİŞMEZ).
      data: {
        title: data.title,
        description: data.description,
        date: data.date ? requiredDayInput(data.date, "Etkinlik tarihi") : undefined,
        time: data.time,
        type: data.type,
        location: data.location,
        isCompleted: data.isCompleted,
      },
    });
  }

  async deleteEvent(tenantId: string, eventId: string, caseVisibility?: CaseVisibility) {
    await this.assertWritableEvent(tenantId, eventId, caseVisibility);

    await this.prisma.calendarEvent.delete({
      where: { id: eventId },
    });

    return { success: true };
  }

  /**
   * Bugün ve izleyen günlerdeki tamamlanmamış etkinlikler.
   *
   * <remarks>Çağrıldığı yerler: CalendarController.getUpcomingEvents() → GET /calendar/upcoming.</remarks>
   */
  async getUpcomingEvents(tenantId: string, days: number = 7, caseVisibility?: CaseVisibility) {
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + days);

    // Alt sınır bugünün başıdır: bugünkü duruşma saati geçse de gün bitene kadar listede kalır
    const where: Prisma.CalendarEventWhereInput = { tenantId, date: { gte: turkeyDayStart(), lte: futureDate }, isCompleted: false };
    return this.prisma.calendarEvent.findMany({
      where: { ...where, ...(await this.caseScope(where, caseVisibility)) }, // süzgeç `take`ten ÖNCE uygulanır
      orderBy: { date: "asc" },
      take: 10,
    });
  }
}
