import { turkeyToday } from '@/common/turkey-calendar';
import { interestRateUnverifiedError } from '../template-engine/interest-rate-gate';
import type { DocumentTextKey } from '../template-engine/document-text-registry';
import { executionOfficeAccount } from '../template-engine/document-party';
import { AMOUNT_SCOPES, letterText, SEIZURE_LETTERS } from '../template-engine/enforcement-letter-texts';
import { textPendingError } from '../template-engine/interest-text-plan';
import { interestAmountsVerified } from '../template-engine/verified-interest-rate';
import { assertRemainingDebt } from '../document/document-amounts';
import { PLEDGE_MISSING_CODE } from '../case-collateral/pledge-record';
import { PAYMENT_ORDER_PATH_UNCLEAR_CODE, paymentOrderNoticeText, resolvePaymentOrderPath } from '../template-engine/payment-order-notice';
import { isKambiyoKind, resolveProceedingSelection } from '../template-engine/template-case-classification';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfMake = require('pdfmake/build/pdfmake');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfFonts = require('pdfmake/build/vfs_fonts');

// PDF fonts
pdfMake.vfs = pdfFonts.pdfMake?.vfs || pdfFonts.vfs;

export interface DocumentGenerationRequest {
  prompt: string;
  documentType: 'DILEKCE' | 'SOZLESME' | 'IHTARNAME' | 'VEKALETNAME' | 'TUTANAK' | 'DIGER';
  outputFormat: 'PDF' | 'DOCX' | 'TEXT';
  metadata?: {
    title?: string;
    date?: string;
    parties?: { name: string; role: string }[];
    caseNumber?: string;
    courtName?: string;
    [key: string]: any;
  };
}

export interface GeneratedDocument {
  content: string;
  title: string;
  format: string;
  buffer?: Buffer;
  mimeType: string;
  filename: string;
}

const NOTICE_MARK = '{{odemeEmriIhtari}}';

/** Elle yazılan Türkçe tutar ("1.234,56", "777,43", "777.43"); çözülemeyen yazı null. */
const typedAmount = (value: unknown): number | null => {
  const text = String(value ?? '').trim();
  if (/^-?(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(text)) return Number(text.replace(/\./g, '').replace(',', '.'));
  return /^-?\d+\.\d{1,2}$/.test(text) ? Number(text) : null;
};

@Injectable()
export class AiDocumentService {
  private readonly logger = new Logger(AiDocumentService.name);
  private openai: OpenAI | null = null;

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('OPENAI_API_KEY');
    if (apiKey && apiKey !== 'sk-your-openai-api-key-here') {
      this.openai = new OpenAI({ apiKey });
    }
  }

  async generateDocument(request: DocumentGenerationRequest): Promise<GeneratedDocument> {
    const { prompt, documentType, outputFormat, metadata } = request;

    // AI ile içerik oluştur
    const content = await this.generateContentWithAI(prompt, documentType, metadata);
    
    // Başlık oluştur
    const title = metadata?.title || this.generateTitle(documentType);
    const filename = this.generateFilename(title, outputFormat);

    // Format'a göre çıktı oluştur
    if (outputFormat === 'PDF') {
      const buffer = await this.generatePDF(content, title, metadata);
      return {
        content,
        title,
        format: 'PDF',
        buffer,
        mimeType: 'application/pdf',
        filename,
      };
    }

    // TEXT format
    return {
      content,
      title,
      format: 'TEXT',
      mimeType: 'text/plain',
      filename: filename.replace('.pdf', '.txt'),
    };
  }


  private async generateContentWithAI(
    prompt: string,
    documentType: string,
    metadata?: any
  ): Promise<string> {
    const systemPrompt = this.getSystemPrompt(documentType);
    const userPrompt = this.buildUserPrompt(prompt, metadata);

    if (this.openai) {
      try {
        const model = this.configService.get<string>('OPENAI_MODEL') || 'gpt-3.5-turbo';
        const response = await this.openai.chat.completions.create({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.3,
          ...(model.startsWith("o1") ? { max_completion_tokens: 2000 } : { max_tokens: 2000 }),
        });

        return response.choices[0]?.message?.content || this.getFallbackContent(documentType, prompt);
      } catch (error) {
        this.logger.error('OpenAI error:', error);
        return this.getFallbackContent(documentType, prompt);
      }
    }

    return this.getFallbackContent(documentType, prompt);
  }

  private getSystemPrompt(documentType: string): string {
    const prompts: Record<string, string> = {
      DILEKCE: `Sen bir Türk hukuk uzmanısın. Dilekçe yazımında uzmansın.
        Dilekçeler resmi dilde, açık ve net olmalı.
        Türk hukuk terminolojisini doğru kullan.
        Dilekçe formatı: Başlık, Muhatap, Konu, Açıklamalar, Sonuç ve Talep, İmza bölümlerini içermeli.`,
      
      SOZLESME: `Sen bir Türk hukuk uzmanısın. Sözleşme hazırlamada uzmansın.
        Sözleşmeler Türk Borçlar Kanunu'na uygun olmalı.
        Taraflar, konu, bedel, süre, fesih şartları gibi temel unsurları içermeli.`,
      
      IHTARNAME: `Sen bir Türk hukuk uzmanısın. İhtarname yazımında uzmansın.
        İhtarnameler noter aracılığıyla gönderilecek şekilde hazırlanmalı.
        Yasal sürelere ve sonuçlara dikkat çekilmeli.`,
      
      VEKALETNAME: `Sen bir Türk hukuk uzmanısın. Vekaletname hazırlamada uzmansın.
        Vekaletnameler noter onaylı olacak şekilde hazırlanmalı.
        Yetki kapsamı açıkça belirtilmeli.`,
      
      TUTANAK: `Sen bir Türk hukuk uzmanısın. Tutanak hazırlamada uzmansın.
        Tutanaklar tarih, saat, yer ve katılımcı bilgilerini içermeli.
        Olaylar kronolojik sırayla ve objektif şekilde yazılmalı.`,
      
      DIGER: `Sen bir Türk hukuk uzmanısın. Hukuki belge hazırlamada uzmansın.
        Belgeler resmi dilde ve hukuki terminolojiye uygun olmalı.`,
    };

    return prompts[documentType] || prompts.DIGER;
  }

  private buildUserPrompt(prompt: string, metadata?: any): string {
    let fullPrompt = prompt;

    if (metadata) {
      if (metadata.parties?.length) {
        fullPrompt += `\n\nTaraflar:\n${metadata.parties.map((p: any) => `- ${p.role}: ${p.name}`).join('\n')}`;
      }
      if (metadata.caseNumber) {
        fullPrompt += `\n\nDosya No: ${metadata.caseNumber}`;
      }
      if (metadata.courtName) {
        fullPrompt += `\n\nMahkeme: ${metadata.courtName}`;
      }
      if (metadata.date) {
        fullPrompt += `\n\nTarih: ${metadata.date}`;
      }
    }

    return fullPrompt;
  }

  private getFallbackContent(documentType: string, prompt: string): string {
    const date = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
    
    return `
${this.generateTitle(documentType).toLocaleUpperCase('tr-TR')}

Tarih: ${date}

KONU: ${prompt.substring(0, 100)}...

${prompt}

---
Bu belge otomatik olarak oluşturulmuştur.
Lütfen içeriği kontrol ediniz ve gerekli düzenlemeleri yapınız.
    `.trim();
  }

  private generateTitle(documentType: string): string {
    const titles: Record<string, string> = {
      DILEKCE: 'Dilekçe',
      SOZLESME: 'Sözleşme',
      IHTARNAME: 'İhtarname',
      VEKALETNAME: 'Vekaletname',
      TUTANAK: 'Tutanak',
      DIGER: 'Belge',
    };
    return titles[documentType] || 'Belge';
  }

  private generateFilename(title: string, format: string): string {
    const date = turkeyToday();
    const safeName = title.toLowerCase()
      .replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u')
      .replace(/ö/g, 'o').replace(/ç/g, 'c').replace(/ı/g, 'i')
      .replace(/[^a-z0-9]/g, '_');
    return `${safeName}_${date}.${format.toLowerCase()}`;
  }

  private async generatePDF(content: string, title: string, metadata?: any): Promise<Buffer> {
    const docDefinition: any = {
      content: [
        { text: title.toLocaleUpperCase('tr-TR'), style: 'header', alignment: 'center' },
        { text: `Tarih: ${metadata?.date || new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })}`, style: 'date', alignment: 'right' },
        { text: '', margin: [0, 20, 0, 0] },
        ...this.parseContentToPdfElements(content),
      ],
      styles: {
        header: { fontSize: 16, bold: true, margin: [0, 0, 0, 10] },
        date: { fontSize: 10, color: '#666', margin: [0, 0, 0, 20] },
        paragraph: { fontSize: 11, lineHeight: 1.5, margin: [0, 5, 0, 5] },
        bold: { bold: true },
      },
      defaultStyle: { font: 'Roboto' },
    };

    return new Promise((resolve, reject) => {
      const pdfDoc = pdfMake.createPdf(docDefinition);
      pdfDoc.getBuffer((buffer: Buffer) => {
        resolve(Buffer.from(buffer)); // pdfmake kendi Buffer türünü verir; Express onu ham bayt değil JSON olarak yazar
      });
    });
  }

  private parseContentToPdfElements(content: string): any[] {
    const lines = content.split('\n');
    return lines.map(line => {
      if (line.trim() === '') {
        return { text: '', margin: [0, 5, 0, 5] };
      }
      if (line.startsWith('#')) {
        return { text: line.replace(/^#+\s*/, ''), style: 'bold', margin: [0, 10, 0, 5] };
      }
      return { text: line, style: 'paragraph' };
    });
  }

  // Şablon bazlı doküman oluşturma
  /** `approved`: büronun geçerli metin onayları; verilmezse yasal ihtar ya da haciz talebi basan belge durur. */
  /// <remarks>Çağrıldığı yerler: AiController.generateFromTemplate() → POST /ai/document/template/:templateCode.</remarks>
  async generateFromTemplate(
    templateCode: string,
    variables: Record<string, string>,
    approved: ReadonlySet<DocumentTextKey> = new Set(),
  ): Promise<GeneratedDocument> {
    const template = this.getTemplate(templateCode);
    let content = template.content;
    variables = variables ?? {};
    if (template.textKey && !approved.has(template.textKey)) throw textPendingError([template.textKey]);
    // Soru 56-A: kaynağı doğrulanamayan faiz tutarı belgeye yazılmaz; tutar sıfır değilse belge durur
    if (!interestAmountsVerified() && content.includes('{{faiz}}') && /[1-9]/.test(variables.faiz ?? '')) throw interestRateUnverifiedError();
    if (content.includes(NOTICE_MARK)) content = content.replace(NOTICE_MARK, () => this.paymentOrderNotice(variables.takipYolu, approved));

    // Doldurulmayan alan belgeye "{{borclu}}" ya da boş satır olarak basılmaz
    const missing = [...new Set([...content.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]))].filter((key) => !String(variables[key] ?? '').trim());
    if (missing.length > 0) {
      throw new BadRequestException({ code: 'SABLON_ALANI_BOS_KALDI', message: 'Belgenin zorunlu alanları doldurulmadığı için belge hazırlanmadı.', eksikler: missing });
    }

    // Tutarın kapsamı serbest yazılmaz: yalnız onaya sunulan sözlerden biri
    if (content.includes('{{borcKapsami}}') && !AMOUNT_SCOPES.includes(variables.borcKapsami)) {
      throw new BadRequestException({ code: 'BORC_KAPSAMI_TANINMIYOR', message: `Tutarın neyi kapsadığı seçilmediği için belge hazırlanmadı. Geçerli yazılışlar: ${AMOUNT_SCOPES.join('; ')}.` });
    }

    // Haciz yazısı yalnız ödenmemiş borç için hazırlanır: sıfır, eksi ya da okunamayan tutarla belge çıkmaz
    if (content.includes('{{borcMiktari}}')) {
      const total = typedAmount(variables.borcMiktari);
      if (total === null) throw new BadRequestException({ code: 'BORC_TUTARI_OKUNAMADI', message: 'Borç tutarı okunamadığı için belge hazırlanmadı. Tutarı 1.234,56 biçiminde yazın.' });
      assertRemainingDebt({ total });
    }

    // Değişkenleri yerleştir
    Object.entries(variables).forEach(([key, value]) => {
      content = content.replace(new RegExp(`{{${key}}}`, 'g'), value);
    });

    // Başlık ve tarih PDF'in üstünde ayrıca basılır: metindeki satırları ikinci kez yazılmaz
    const printed = [template.title.toLocaleUpperCase('tr-TR'), `Tarih: ${variables.date}`];
    const body = content.split('\n').filter((line) => !printed.includes(line)).join('\n').trim();
    const buffer = await this.generatePDF(body, template.title, { date: variables.date });

    return {
      content,
      title: template.title,
      format: 'PDF',
      buffer,
      mimeType: 'application/pdf',
      filename: this.generateFilename(template.title, 'PDF'),
    };
  }

  /** Ödeme emrinin süreleri takip yoluna göre değişir: `takipYolu` yazılmamışsa ya da bu taslağa uymuyorsa belge durur. */
  private paymentOrderNotice(takipYolu: string | undefined, approved: ReadonlySet<DocumentTextKey>): string {
    const source = { takipTuruCode: takipYolu };
    const { kind, explicit } = resolveProceedingSelection(source);
    if (!explicit || (kind !== 'ILAMSIZ' && !isKambiyoKind(kind))) {
      throw new BadRequestException({ code: PAYMENT_ORDER_PATH_UNCLEAR_CODE, message: 'Ödeme emrinin yasal süreleri takip yoluna göre değişir. Takip yolu yazılmadığı ya da bu taslağa uymadığı için belge üretilmedi; ödeme emrini dosya sayfasından alın.' });
    }
    const path = resolvePaymentOrderPath(source, { kind });
    if (path === 'IPOTEK' || path === 'TASINIR_REHNI') {
      throw new BadRequestException({ code: PLEDGE_MISSING_CODE, message: 'Rehin ve ipotek takibinde ödeme emri; rehnedileni, malikini ve ipotekte akit tablosunun niteliğini gerektirir. Bu taslakta bu bilgiler yer almadığı için belge üretilmedi; ödeme emrini dosya sayfasından alın.' });
    }
    if (!approved.has(`ODEME_EMRI_${path}`)) throw textPendingError([`ODEME_EMRI_${path}`]);
    return paymentOrderNoticeText(path);
  }

  /** `textKey`: belgenin sabit metni; büro onaylamadan belge çıkmaz (S44-A). */
  private getTemplate(code: string): { title: string; content: string; textKey?: DocumentTextKey } {
    const seizureValues = { alacaklı: '{{alacakli}}', borçlu: '{{borclu}}', tutar: '{{borcMiktari}} TL', kapsam: '{{borcKapsami}}' };
    const account = executionOfficeAccount(); // dosya bağı yok: hesap yeri görünür biçimde boş kalır
    const templates: Record<string, { title: string; content: string; textKey?: DocumentTextKey }> = {
      ODEME_EMRI: {
        title: 'Ödeme Emri',
        content: `
ÖDEME EMRİ

Dosya No: {{dosyaNo}}
Alacaklı: {{alacakli}}
Borçlu: {{borclu}}

Yukarıda bilgileri yazılı alacaklının, aşağıda yazılı alacağı için aleyhinize icra takibi başlatılmıştır.

Ana Para: {{anaPara}} TL
Faiz: {{faiz}} TL
Toplam: {{toplam}} TL

${NOTICE_MARK}

Tarih: {{date}}
        `.trim(),
      },
      HACIZ_MUZEKKERE: {
        title: 'Haciz Müzekkeresi',
        textKey: 'HACIZ_BANKA',
        content: `
${SEIZURE_LETTERS.BANK.title}

Dosya No: {{dosyaNo}}
Tarih: {{date}}

Sayın: {{muhatap}}

${letterText(SEIZURE_LETTERS.BANK.intro, seizureValues)}

${letterText(SEIZURE_LETTERS.BANK.request, seizureValues)}

İCRA DAİRESİ HESAP BİLGİLERİ:
Banka: ${account.bank}
IBAN: ${account.iban}

İcra Müdürü


İmza - Mühür
        `.trim(),
      },
    };

    return templates[code] || { title: 'Belge', content: '{{content}}' };
  }
}
