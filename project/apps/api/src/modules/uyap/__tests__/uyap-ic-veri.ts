import type { INestApplication } from '@nestjs/common';
import { UyapCaseMapperService } from '../../uyap-export/uyap-case-mapper.service';
import { UYAP_FILE_NOT_AVAILABLE_CODE, UYAP_FILE_NOT_AVAILABLE_MESSAGE } from '../uyap-file-gate';
import { UyapXmlService } from '../uyap-xml.service';

/**
 * UYAP'a yüklenecek dosya hiçbir uçtan verilmez (bkz. uyap-file-gate.ts). Uç testleri: dosyanın kendi engeli yoksa yanıt
 * `KAPI` kodudur. İçerik testleri, dosya kaydından hazırlanan iç doğrulama verisini gerçek veritabanından okur.
 */
export const KAPI = UYAP_FILE_NOT_AVAILABLE_CODE;
export const KAPI_ILETISI = UYAP_FILE_NOT_AVAILABLE_MESSAGE;

/** Genel kapı dışındaki nedenler. */
export const kendiNedenleri = (errors: string[]): string[] => errors.filter((error) => error !== KAPI_ILETISI);

/** e-Takip iç doğrulama XML'i (kalem, tutar, faiz başlangıcı). */
export const eTakipXml = async (app: INestApplication, caseId: string, tenantId: string, actorUserId?: string): Promise<string> =>
  (await app.get(UyapXmlService, { strict: false }).buildInternalCheckXml(caseId, tenantId, { actorUserId })).xml;

/** Dışa aktarım satırlarının "alacak ve faiz" açıklaması. */
export const aktarimMetni = async (app: INestApplication, caseId: string, tenantId: string, actorUserId?: string): Promise<string> =>
  (await app.get(UyapCaseMapperService, { strict: false }).mapCaseToTakipTalebi(caseId, tenantId, actorUserId)).madde48_4Aciklama;

/** Kalemlerin faiz başlangıç günleri, YYYY-AA-GG. */
export const faizBaslangiclari = (xml: string): string[] =>
  [...xml.matchAll(/baslangicTarihi="(\d{2})\/(\d{2})\/(\d{4})"/g)].map(([, gun, ay, yil]) => `${yil}-${ay}-${gun}`);
