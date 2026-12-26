import { defaultMessageTemplateRows, defaultMessageTemplateTokens, fieldFreeTemplate } from './message-template-defaults';
import { Injectable, NotFoundException, ConflictException, Optional } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { MessageTemplateCategory, MessageTemplateChannel } from '@prisma/client';
import { UpdateMessageTemplateDto, validateMessageTemplateUpdate } from './dto/update-message-template.dto';
export { UpdateMessageTemplateDto } from './dto/update-message-template.dto';

export interface CreateMessageTemplateDto {
  code: string;
  name: string;
  description?: string;
  category: MessageTemplateCategory;
  channel: MessageTemplateChannel;
  subject?: string;
  body: string;
  availableTokens?: string[];
}

// Token değerleri için tip
export interface TemplateTokens {
  clientName?: string;
  caseFileNumber?: string;
  executionFileNumber?: string;
  executionOfficeName?: string;
  totalAmount?: string;
  dueDate?: string;
  items?: string;
  lawyerName?: string;
  officePhone?: string;
  officeEmail?: string;
  officeName?: string;
  officeIban?: string;
  debtorName?: string;
  [key: string]: string | undefined;
}

/**
 * Render sonrası çözülmemiş {{token}} kaldığında fail-closed hata: malformed içerik
 * provider'a GÖNDERİLMEZ (sessiz global strip YOK). Yalnız token ADLARINI taşır —
 * değer/PII/secret İÇERMEZ; çağıran dispatch bunu kontrollü FAILED'a çevirir.
 */
export class UnresolvedTemplateTokenError extends Error {
  constructor(public readonly tokenNames: string[]) {
    super(`Çözülmemiş şablon token(lar)ı: ${tokenNames.join(', ')}`);
    this.name = 'UnresolvedTemplateTokenError';
  }
}

/**
 * Kurulu masraf şablonları tutar alanının yanına sabit "TL" yazar. Döviz talebinde bu etiketin yerine talebin para birimi
 * konur (F07 K10). Kayıtlı şablon değişmez; `{{currency}}` kullanan şablonda değişecek etiket yoktur.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - NotificationDispatcherService.dispatch() → `amountCurrency` veren çağıran (masraf hatırlatması)
 * </remarks>
 */
export function withAmountCurrency(template: { subject: string | null; body: string }, currency: string): { subject: string | null; body: string } {
  if (currency === 'TRY') return template;
  const relabel = (text: string) => text
    .replace(/(\{\{\s*(?:totalAmount|remainingAmount)\s*\}\}\s*)(?:TL|TRY|₺)(?![\p{L}\d])/gu, (_label, amount: string) => amount + currency)
    .replace(/₺\s*(\{\{\s*(?:totalAmount|remainingAmount)\s*\}\})/gu, (_label, amount: string) => `${amount} ${currency}`);
  return { subject: template.subject && relabel(template.subject), body: relabel(template.body) };
}

/** Eksik varsayılan şablonları yükleme sonucu (F07 K17). `keptCount`: katalogdaki şablonlardan büroda zaten olanlar. */
export interface DefaultTemplateLoadResult {
  success: true;
  added: Array<{ code: string; name: string }>;
  keptCount: number;
  message: string;
}

@Injectable()
export class MessageTemplateService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly audit: AuditService = new AuditService(prisma),
  ) {}

  async findAll(tenantId: string, params?: { category?: MessageTemplateCategory; channel?: MessageTemplateChannel; isActive?: boolean }) {
    const where: any = { tenantId };
    if (params?.category) where.category = params.category;
    if (params?.channel) where.channel = params.channel;
    if (params?.isActive !== undefined) where.isActive = params.isActive;

    return this.prisma.messageTemplate.findMany({
      where,
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async findOne(tenantId: string, id: string) {
    const template = await this.prisma.messageTemplate.findFirst({
      where: { id, tenantId },
    });

    if (!template) {
      throw new NotFoundException('Şablon bulunamadı');
    }

    return template;
  }

  async findByCode(tenantId: string, code: string) {
    const template = await this.prisma.messageTemplate.findFirst({
      where: { tenantId, code, isActive: true },
    });

    if (!template) {
      throw new NotFoundException(`Şablon bulunamadı: ${code}`);
    }

    return template;
  }

  async create(tenantId: string, dto: CreateMessageTemplateDto) {
    fieldFreeTemplate(dto.code, dto);
    // Check if code already exists
    const existing = await this.prisma.messageTemplate.findFirst({
      where: { tenantId, code: dto.code },
    });

    if (existing) {
      throw new ConflictException(`Bu kod zaten kullanılıyor: ${dto.code}`);
    }

    return this.prisma.messageTemplate.create({
      data: {
        tenantId,
        code: dto.code,
        name: dto.name,
        description: dto.description,
        category: dto.category,
        channel: dto.channel,
        subject: dto.subject,
        body: dto.body,
        availableTokens: dto.availableTokens || this.getDefaultTokens(dto.category),
        isActive: true,
        isSystem: false,
      },
    });
  }

  /** Caller: MessageTemplateController.update. Existing F01 and system-template policies are unchanged. */
  async update(tenantId: string, id: string, input: UpdateMessageTemplateDto) {
    const dto = await validateMessageTemplateUpdate(input);
    const existing = await this.findOne(tenantId, id);
    fieldFreeTemplate(existing.code, { subject: dto.subject ?? existing.subject, body: dto.body ?? existing.body });

    // System templates can only update body and subject
    if (existing.isSystem) {
      return this.prisma.messageTemplate.update({
        where: { id, tenantId },
        data: {
          subject: dto.subject,
          body: dto.body,
        },
      });
    }

    return this.prisma.messageTemplate.update({
      where: { id, tenantId },
      data: {
        name: dto.name, description: dto.description, subject: dto.subject,
        body: dto.body, isActive: dto.isActive, sortOrder: dto.sortOrder,
      },
    });
  }

  async delete(tenantId: string, id: string) {
    const existing = await this.findOne(tenantId, id);

    if (existing.isSystem) {
      throw new ConflictException('Sistem şablonları silinemez');
    }

    await this.prisma.messageTemplate.delete({ where: { id } });
    return { success: true };
  }

  // Token'ları değiştirerek mesaj oluştur
  //
  // Çağrıldığı yerler:
  // - NotificationDispatcherService.dispatch() (gönderim + persistedTokens ile saklanacak metin)
  // - NotificationDispatcherService.dispatchQueuedIntent()
  // - MessageTemplateController.renderTemplate() → POST /message-templates/:id/render (önizleme)
  renderTemplate(template: { subject?: string | null; body: string }, tokens: TemplateTokens): { subject?: string; body: string } {
    // F07 R03 PR-7 — TEK GEÇİŞ + DÜZ METİN: alanlar yalnız ÖZGÜN şablon üzerinde, tek taramada
    // çözülür. Yerleştirilen değer yeniden taranmaz (değer içindeki {{…}} aynen kalır) ve işlevli
    // değiştirici kullanıldığından `$&`, `$'`, `$$` gibi String.replace desenleri yorumlanmaz.
    // `{{ ad }}` (boşluklu) biçimi `{{ad}}` ile aynı alandır.
    //
    // FAIL-CLOSED (owner kritik düzeltmesi): özgün şablonda karşılığı olmayan {{token}} varsa
    // malformed içerik ÜRETİLMEZ — sessiz strip YOK. Yalnız token ADLARI toplanır (değer/PII/secret
    // sızmaz); çağıran dispatch bunu kontrollü FAILED'a çevirir, provider'a gönderilmez.
    const unresolved = new Set<string>();
    const hasToken = (name: string): boolean => Object.prototype.hasOwnProperty.call(tokens, name);
    // DOĞRUSAL TARAMA: ifadede TEK niceleyici vardır; boşluk kırpma ifadenin dışında (trim) yapılır.
    // Boşluğu birden çok niceleyicinin paylaştığı bir ifade, kapanmayan `{{` + uzun boşluk dizisinde
    // kübik geri izleme yapar ve eşzamanlı çalıştığı için olay döngüsünü kilitler.
    const render = (source: string): string =>
      source.replace(/{{([^{}]*)}}/g, (placeholder: string, raw: string) => {
        const name = raw.trim();
        // Boş ya da yalnız boşluk içeren `{{}}` alan değildir: aynen kalır.
        if (!name) return placeholder;
        if (hasToken(name)) return tokens[name] || '';
        // Alan adı biçiminde olmayan `{{…}}` (ör. tireli) eskiden de alan sayılmıyordu: aynen kalır.
        if (/^[\w.]+$/.test(name)) unresolved.add(name);
        return placeholder;
      });

    const subject = template.subject ? render(template.subject) : undefined;
    const body = render(template.body);
    if (unresolved.size > 0) {
      throw new UnresolvedTemplateTokenError([...unresolved].sort());
    }

    return { subject, body };
  }

  // Kategori bazlı varsayılan token'lar
  private getDefaultTokens(category: MessageTemplateCategory): string[] {
    return defaultMessageTemplateTokens(category);
  }

  /**
   * F07 K17 — büroda EKSİK olan varsayılan şablonları ekler. Var olan şablon (özelleştirilmiş ya da kapalı) değiştirilmez.
   * Eklenen satırlar ile denetim kaydı aynı işlemde yazılır; denetim yazılamazsa şablon da eklenmez.
   *
   * Çağrıldığı yerler:
   * - MessageTemplateController.seedDefaults() → POST /message-templates/seed (web: `DefaultTemplatesCard`)
   */
  async seedDefaultTemplates(tenantId: string, actorUserId?: string): Promise<DefaultTemplateLoadResult> {
    const rows = defaultMessageTemplateRows(tenantId);
    return this.prisma.$transaction(async (tx) => {
      const inserted = await tx.messageTemplate.createManyAndReturn({ data: rows, skipDuplicates: true, select: { code: true, name: true } });
      const added = inserted.sort((a, b) => a.code.localeCompare(b.code, 'en'));
      const addedCodes = added.map((row) => row.code);
      const keptCodes = rows.map((row) => row.code).filter((code) => !addedCodes.includes(code)).sort();
      await this.audit.logInTransaction(tx, {
        tenantId, userId: actorUserId, action: 'MESSAGE_TEMPLATE_DEFAULTS_LOADED', entityType: 'MESSAGE_TEMPLATE',
        metadata: { addedCodes, keptCodes },
      });
      const outcome = added.length > 0 ? `${added.length} eksik şablon eklendi.` : 'Eksik şablon yok.';
      return { success: true, added, keptCount: keptCodes.length, message: `${outcome} Mevcut şablonlar değiştirilmedi.` };
    });
  }
}
