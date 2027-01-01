import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import OpenAI from 'openai';
import { DecisionType, type Prisma } from '@prisma/client';
import { debtSideAmount, DEBT_SIDE_LEDGER, sumAllocatedConfirmedCollections, sumAllocationHeldCollections } from '../../common/collection-confirmed.util';
import { turkeyTodayAsUtcMidnight } from '../../common/turkey-calendar';
import { CaseBalanceService } from '../interest-engine/orchestration/case-balance.service';
import { caseAllocationVerified } from '../interest-engine/orchestration/collection-split-check';
import { readComputedCaseDebt } from '../policy-engine/case-debt-metrics';
import { debtUnavailableReason, readCaseDebt, UNVERIFIED_SPLIT_REASON } from '../report/report-interest';

export interface AiSuggestion {
  action: string;
  reasoning: string;
  confidence: number;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  estimatedImpact: string;
}

/** Borç hesaplanamadıysa (S30-A) olasılık ve süre null döner, `unavailableReason` nedenini taşır. */
export interface AiPrediction {
  collectionProbability: number | null;
  estimatedDays: number | null;
  unavailableReason?: string;
  riskFactors: string[];
  recommendations: string[];
}

/** `splitReason`: tahsilatın ayrımı doğrulanamadı; kalan borç yazılmaz (kapak hesabıyla aynı kural). */
type CaseDebt = Awaited<ReturnType<typeof readCaseDebt>> & { splitReason?: string };

/** Hesap günü: Türkiye takvimine göre bugün. */
const today = (): string => turkeyTodayAsUtcMidnight().toISOString().slice(0, 10);
const currencyOf = (caseData: any): string => caseData.currency || 'TRY';
const money = (amount: number, currency: string): string => `${Math.round(amount * 100) / 100} ${currency === 'TRY' ? 'TL' : currency}`;
/** Hesaplanamayan tutar yerine nedeni yazılır; sıfır ya da asıl alacak yazılmaz. */
const moneyOr = (amount: number | null | undefined, currency: string, reason?: string): string =>
  amount == null ? `hesaplanamadı. ${reason ?? ''}`.trim() : money(amount, currency);

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private openai: OpenAI | null = null;

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    // İstemdeki toplam ve kalan borç: borç raporu ve kapak hesabıyla aynı kaynak. Yoksa tutar yazılmaz.
    @Optional() private readonly caseBalance?: CaseBalanceService,
  ) {
    const apiKey = this.configService.get<string>('OPENAI_API_KEY');
    if (apiKey && apiKey !== 'sk-your-openai-api-key-here') {
      this.openai = new OpenAI({ apiKey });
      this.logger.log('OpenAI client initialized');
    } else {
      this.logger.warn('OpenAI API key not configured - using fallback mode');
    }
  }

  // Dosya için AI önerisi al
  async getSuggestions(tenantId: string, caseId: string): Promise<AiSuggestion[]> {
    const caseData = await this.getCaseWithDetails(tenantId, caseId);
    if (!caseData) {
      throw new Error('Case not found');
    }

    // OpenAI varsa gerçek öneri al
    if (this.openai) {
      return this.getOpenAiSuggestions(tenantId, caseData);
    }

    // Fallback: Kural bazlı öneri
    return this.getRuleBasedSuggestions(caseData);
  }


  // Tahsilat tahmini
  async getPrediction(tenantId: string, caseId: string): Promise<AiPrediction> {
    const caseData = await this.getCaseWithDetails(tenantId, caseId);
    if (!caseData) {
      throw new Error('Case not found');
    }

    // S30-A: hesaplanamayan borç için olasılık üretilmez; model de çağrılmaz.
    const debt = await readComputedCaseDebt(this.prisma, this.caseBalance, { tenantId, caseId });
    if (debt.unavailableReason) {
      return { collectionProbability: null, estimatedDays: null, riskFactors: [], recommendations: [], unavailableReason: `Tahsilat olasılığı hesaplanamadı. ${debt.unavailableReason}` };
    }

    if (this.openai) {
      return this.getOpenAiPrediction(tenantId, caseData);
    }

    return this.getRuleBasedPrediction(caseData);
  }

  // Dosya detaylarını al
  private async getCaseWithDetails(tenantId: string, caseId: string) {
    return this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        debtors: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          include: {
            debtor: {
              include: { assets: true },
            },
          },
        },
        // K3-L: mahsubu bekletilen tahsilat borçtan düşülmez → mahsup durumu birlikte okunur
        collections: { include: { allocationHold: { select: { status: true } }, ledgerEntries: DEBT_SIDE_LEDGER } },
        enforcementActions: true,
        decisionLogs: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
        lifecycleEvents: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
        riskReports: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        formType: true,
      },
    });
  }

  // OpenAI ile öneri al
  private async getOpenAiSuggestions(tenantId: string, caseData: any): Promise<AiSuggestion[]> {
    const model = this.configService.get<string>('OPENAI_MODEL') || 'gpt-4';
    
    try {
      const prompt = this.buildSuggestionPrompt(caseData, await this.readDebt(tenantId, caseData));
      const response = await this.openai!.chat.completions.create({
        model,
        messages: [
          {
            role: 'system',
            content: `Sen bir icra-iflas hukuku uzmanısın. Türk İcra İflas Kanunu'na göre dosya analizi yapıyorsun.
            Verilen dosya bilgilerine göre en uygun sonraki adımları öner.
            JSON formatında yanıt ver: { "suggestions": [{ "action": string, "reasoning": string, "confidence": number (0-100), "priority": "LOW"|"MEDIUM"|"HIGH"|"URGENT", "estimatedImpact": string }] }`
          },
          { role: 'user', content: prompt }
        ],
        temperature: 0.3,
        ...(model.startsWith("o1") ? { max_completion_tokens: 1000 } : { max_tokens: 1000 }),
      });

      const content = response.choices[0]?.message?.content || '{}';
      const parsed = JSON.parse(content);
      
      // Karar loguna kaydet
      await this.logDecision(caseData.id, DecisionType.NEXT_ACTION, parsed.suggestions?.[0]?.action || 'AI öneri', {
        suggestions: parsed.suggestions,
        confidence: parsed.suggestions?.[0]?.confidence,
      });

      return parsed.suggestions || [];
    } catch (error) {
      this.logger.error('OpenAI suggestion error:', error);
      return this.getRuleBasedSuggestions(caseData);
    }
  }

  // OpenAI ile tahmin al
  private async getOpenAiPrediction(tenantId: string, caseData: any): Promise<AiPrediction> {
    const model = this.configService.get<string>('OPENAI_MODEL') || 'gpt-4';
    
    try {
      const prompt = this.buildPredictionPrompt(caseData, await this.readDebt(tenantId, caseData));
      const response = await this.openai!.chat.completions.create({
        model,
        messages: [
          {
            role: 'system',
            content: `Sen bir icra-iflas hukuku ve tahsilat uzmanısın. Dosya verilerine göre tahsilat tahmini yap.
            JSON formatında yanıt ver: { "collectionProbability": number (0-100), "estimatedDays": number, "riskFactors": string[], "recommendations": string[] }`
          },
          { role: 'user', content: prompt }
        ],
        temperature: 0.3,
        ...(model.startsWith("o1") ? { max_completion_tokens: 800 } : { max_tokens: 800 }),
      });

      const content = response.choices[0]?.message?.content || '{}';
      const parsed = JSON.parse(content);
      
      await this.logDecision(caseData.id, DecisionType.RISK_ASSESSMENT, 'AI tahmin', {
        prediction: parsed,
      });

      return {
        collectionProbability: typeof parsed.collectionProbability === 'number' ? parsed.collectionProbability : null,
        estimatedDays: typeof parsed.estimatedDays === 'number' ? parsed.estimatedDays : null,
        ...(typeof parsed.collectionProbability === 'number' ? {} : { unavailableReason: 'Tahsilat olasılığı hesaplanamadı. Yapay zekâ hizmeti olasılık bildirmedi.' }),
        riskFactors: parsed.riskFactors || [],
        recommendations: parsed.recommendations || [],
      };
    } catch (error) {
      this.logger.error('OpenAI prediction error:', error);
      return this.getRuleBasedPrediction(caseData);
    }
  }


  private async readDebt(tenantId: string, caseData: any): Promise<CaseDebt> {
    const debt = await readCaseDebt(this.caseBalance, tenantId, caseData.id, currencyOf(caseData), today());
    const verified = await caseAllocationVerified(this.prisma, this.caseBalance, { tenantId, caseId: caseData.id });
    return verified ? debt : { ...debt, splitReason: UNVERIFIED_SPLIT_REASON };
  }

  /** Dosyanın para birimindeki, bugüne kadarki tahsilatlar (borç raporu ve kapak hesabıyla aynı kural). */
  private countedCollections(caseData: any): any[] {
    const currency = currencyOf(caseData);
    const asOfDate = today();
    return (caseData.collections ?? []).map((c: any) => ({ ...c, ...debtSideAmount(c, currency) })).filter(
      (c: any) => c.currency === currency && !(c.date && new Date(c.date).toISOString().slice(0, 10) > asOfDate),
    );
  }

  // Prompt oluştur - Öneri
  private buildSuggestionPrompt(caseData: any, { interest, others, splitReason }: CaseDebt): string {
    const currency = currencyOf(caseData);
    const totals = interest.available ? interest.totals : undefined;
    const collections = this.countedCollections(caseData);
    
    return `
İCRA DOSYASI ANALİZİ:
- Dosya No: ${caseData.fileNumber}
- Takip Türü: ${caseData.type}
- Mevcut Aşama: ${caseData.workflowStage}
- Ana Para: ${money(totals?.principal ?? Number(caseData.principalAmount || 0), currency)}
- Tahsil Edilen: ${money(sumAllocatedConfirmedCollections(collections), currency)}
- Mahsubu Bekleyen Tahsilat (borçtan düşülmedi): ${money(sumAllocationHeldCollections(collections), currency)}
${[
  `- Kalan Borç: ${moneyOr(splitReason ? null : totals?.remainingDebt, currency, debtUnavailableReason(interest) ?? splitReason)}`,
  ...others.map((row) => `- Kalan Borç (${row.currency}): ${moneyOr(splitReason ? null : row.remainingDebt, row.currency, row.reason ?? splitReason)}`),
].join('\n')}
- Risk Skoru: ${caseData.riskScore ?? 'Hesaplanamadı'}
- Otomatik Mod: ${caseData.isAutoMode ? 'Açık' : 'Kapalı'}

BORÇLU BİLGİLERİ:
${caseData.debtors?.map((d: any) => `- ${d.debtor.name} (${d.debtor.type})`).join('\n') || 'Borçlu bilgisi yok'}

VARLIKLAR:
${caseData.debtors?.flatMap((d: any) => d.debtor.assets?.map((a: any) => `- ${a.type}: ${a.description} (${a.value} TL)`)).join('\n') || 'Varlık bilgisi yok'}

SON İŞLEMLER:
${caseData.lifecycleEvents?.map((e: any) => `- ${e.stage}: ${e.action}`).join('\n') || 'İşlem yok'}

HACİZ İŞLEMLERİ:
${caseData.enforcementActions?.map((e: any) => `- ${e.type}: ${e.status}`).join('\n') || 'Haciz işlemi yok'}

Bu dosya için en uygun 3 sonraki adımı öner.
    `;
  }

  // Prompt oluştur - Tahmin
  private buildPredictionPrompt(caseData: any, { interest, others }: CaseDebt): string {
    const currency = currencyOf(caseData);
    const totals = interest.available ? interest.totals : undefined;
    const principal = totals?.principal ?? Number(caseData.principalAmount || 0);
    const totalCollected = sumAllocatedConfirmedCollections(this.countedCollections(caseData));
    const caseAge = Math.floor((Date.now() - new Date(caseData.createdAt).getTime()) / (1000 * 60 * 60 * 24));
    
    return `
TAHSİLAT TAHMİNİ İÇİN DOSYA VERİLERİ:
- Takip Türü: ${caseData.type}
- Dosya Yaşı: ${caseAge} gün
- Mevcut Aşama: ${caseData.workflowStage}
- Ana Para: ${money(principal, currency)}
${[
  `- Toplam Borç: ${moneyOr(totals?.totalClaim, currency, debtUnavailableReason(interest))}`,
  ...others.map((row) => `- Toplam Borç (${row.currency}): ${moneyOr(row.totalClaim, row.currency, row.reason)}`),
].join('\n')}
- Tahsil Edilen: ${money(totalCollected, currency)}
- Tahsilat Oranı: ${principal > 0 ? ((totalCollected / principal) * 100).toFixed(1) : 0}% (ana paraya göre)
- Risk Skoru: ${caseData.riskScore ?? 'Hesaplanamadı'}

BORÇLU PROFİLİ:
- Tip: ${caseData.debtors?.[0]?.debtor?.type || 'Bilinmiyor'}
- Varlık Sayısı: ${caseData.debtors?.flatMap((d: any) => d.debtor.assets || []).length || 0}

GEÇMİŞ KARARLAR:
${caseData.decisionLogs?.map((d: any) => `- ${d.decisionType}: ${d.outcome || 'Beklemede'}`).join('\n') || 'Karar yok'}

Bu dosya için tahsilat olasılığını ve tahmini süreyi hesapla.
    `;
  }

  // Kural bazlı öneri (fallback)
  private getRuleBasedSuggestions(caseData: any): AiSuggestion[] {
    const suggestions: AiSuggestion[] = [];
    const stage = caseData.workflowStage;

    switch (stage) {
      case 'INITIAL':
        suggestions.push({
          action: 'Ödeme emri gönder',
          reasoning: 'Dosya yeni açılmış, ilk adım ödeme emri göndermek',
          confidence: 95,
          priority: 'HIGH',
          estimatedImpact: 'Yasal süreç başlatılır',
        });
        break;

      case 'PAYMENT_ORDER':
      case 'WAITING_RESPONSE':
        suggestions.push({
          action: 'Tebligat durumunu kontrol et',
          reasoning: 'Tebliğ tarihine göre ödeme ve itiraz süresi takip edilmeli (süre takip yoluna göre değişir)',
          confidence: 90,
          priority: 'MEDIUM',
          estimatedImpact: 'Süre dolunca haciz aşamasına geçilebilir',
        });
        break;

      case 'ENFORCEMENT':
        suggestions.push({
          action: 'Banka haczi başlat',
          reasoning: 'En hızlı tahsilat yöntemi',
          confidence: 85,
          priority: 'HIGH',
          estimatedImpact: 'Hesaplarda para varsa hızlı tahsilat',
        });
        suggestions.push({
          action: 'Araç sorgulaması yap',
          reasoning: 'Borçlu adına kayıtlı araç olabilir',
          confidence: 75,
          priority: 'MEDIUM',
          estimatedImpact: 'Araç haczi ile teminat sağlanır',
        });
        break;

      case 'SEIZURE':
        suggestions.push({
          action: 'Satış talebi hazırla',
          reasoning: 'Hacizli malların paraya çevrilmesi gerekli',
          confidence: 80,
          priority: 'HIGH',
          estimatedImpact: 'Tahsilat için satış süreci başlar',
        });
        break;

      default:
        suggestions.push({
          action: 'Dosya durumunu değerlendir',
          reasoning: 'Mevcut aşamaya göre strateji belirle',
          confidence: 70,
          priority: 'MEDIUM',
          estimatedImpact: 'Doğru yönlendirme sağlanır',
        });
    }

    return suggestions;
  }

  // Kural bazlı tahmin (fallback)
  private getRuleBasedPrediction(caseData: any): AiPrediction {
    const totalDebt = Number(caseData.principalAmount || 0);
    const totalCollected = sumAllocatedConfirmedCollections(this.countedCollections(caseData));
    const hasAssets = caseData.debtors?.some((d: any) => d.debtor.assets?.length > 0);
    const riskScore: number | null = caseData.riskScore ?? null;

    let collectionProbability = 50;
    let estimatedDays = 90;
    const riskFactors: string[] = [];
    const recommendations: string[] = [];

    // Varlık durumu
    if (hasAssets) {
      collectionProbability += 20;
      estimatedDays -= 20;
    } else {
      riskFactors.push('Borçlunun tespit edilmiş varlığı yok');
      recommendations.push('Kapsamlı varlık araştırması yapılmalı');
    }

    // Risk skoru etkisi
    if (riskScore !== null && riskScore < 30) {
      collectionProbability += 15;
      estimatedDays -= 15;
    } else if (riskScore !== null && riskScore > 70) {
      collectionProbability -= 20;
      estimatedDays += 30;
      riskFactors.push('Yüksek risk skoru');
    }

    // Kısmi tahsilat varsa
    if (totalCollected > 0) {
      collectionProbability += 10;
      recommendations.push('Borçlu ödeme yapıyor, taksitlendirme önerilebilir');
    }

    // Borç miktarı
    if (totalDebt > 500000) {
      estimatedDays += 30;
      riskFactors.push('Yüksek borç miktarı');
    }

    return {
      collectionProbability: Math.min(95, Math.max(5, collectionProbability)),
      estimatedDays: Math.max(30, estimatedDays),
      riskFactors,
      recommendations,
    };
  }

  // Karar loguna kaydet
  private async logDecision(caseId: string, type: DecisionType, decision: string, data: any) {
    await this.prisma.decisionLog.create({
      data: {
        caseId,
        decisionType: type,
        decision,
        reasoning: data.suggestions?.[0]?.reasoning || data.prediction?.recommendations?.[0],
        confidence: data.confidence || data.suggestions?.[0]?.confidence,
        inputData: data,
        isAutomatic: true,
      },
    });
  }

  // İstatistikler
  async getAiStats(tenantId: string, caseFilter?: Prisma.CaseWhereInput) {
    const ofCase = caseFilter ?? { tenantId }; // K-EK-09: süzgeç verilirse yalnız bu süzgece uyan dosyaların kararları
    const [totalDecisions, successfulDecisions, avgConfidence] = await Promise.all([
      this.prisma.decisionLog.count({
        where: { case: ofCase, isAutomatic: true },
      }),
      this.prisma.decisionLog.count({
        where: { case: ofCase, isAutomatic: true, outcome: 'SUCCESS' },
      }),
      this.prisma.decisionLog.aggregate({
        where: { case: ofCase, isAutomatic: true },
        _avg: { confidence: true },
      }),
    ]);

    return {
      totalDecisions,
      successfulDecisions,
      successRate: totalDecisions > 0 ? ((successfulDecisions / totalDecisions) * 100).toFixed(1) : 0,
      avgConfidence: avgConfidence._avg.confidence?.toFixed(1) || 0,
      isOpenAiConfigured: this.openai !== null,
    };
  }
}
