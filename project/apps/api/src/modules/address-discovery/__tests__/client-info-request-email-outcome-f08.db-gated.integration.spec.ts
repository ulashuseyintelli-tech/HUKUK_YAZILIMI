/**
 * F08 R03 PR-2 — BİLGİ TALEBİ E-POSTASI VE GÖNDERİM SONUCU (gerçek PostgreSQL, sentetik veri).
 *
 * Ölçülen kurallar (paket §3.3–§3.5, §4 PR-2):
 *   - Tek metin: kullanıcı gövdeyi düzenlediyse HTML de aynı metinden (kaçışlanarak) üretilir;
 *     varsayılan şablon ayrıca gönderilmez. Önizlenen = kayda yazılan = sağlayıcıya giden metin.
 *   - Yetim bağlantı kalmaz: gönderim kesin başarısız / belirsizse ya da e-posta gidip talep kaydı
 *     yazılamadıysa bu girişimin form bağlantısı iptal edilir.
 *   - Reddedilen işlemde gönderim ve bağlantı üretimi BAŞLAMAZ (alıcı yok; üretimde test sağlayıcısı).
 *   - Belirsiz sonuçta otomatik tekrar gönderim yoktur.
 *   - Varsayılan alıcı kanonik çözümleyicidir; açıkça verilen KAYITLI alıcı değiştirilmez (kayıtlı olmayan
 *     adresin reddi, F08 K3: client-info-request-registered-recipient-r03).
 *
 * Form bağlantısı servisi GERÇEKTİR (üretim + iptal veritabanında ölçülür). E-posta sağlayıcısı
 * TAKLİTTİR: gerçek alıcıya e-posta gitmez.
 */
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';

import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { ClientIntakeLinkService } from '../../client-intake-link/client-intake-link.service';
import { ClientInfoRequestService } from '../client-info-request.service';

const TEST_DATABASE_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DATABASE_URL) {
  throw new Error('INFO_REQUEST_EMAIL_OUTCOME_TEST_DATABASE_REQUIRED');
}
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

/**
 * FINAL-R01 B15-5 — HTML gövdenin GÖRÜNÜR metni (test yardımcısı).
 * Kapsayıcının paragrafları sırayla döner: satır kırılımı satır sonuna çevrilir, etiketler sökülür, kaçış BİR KEZ
 * çözülür (`&amp;` en son). Kapsayıcıda paragraf DIŞINDA içerik (başlık, kutu, imza) varsa `outside` doludur.
 */
function visibleHtmlBody(html: string): { paragraphs: string[]; outside: string; hrefs: string[] } {
  const decode = (value: string) =>
    value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  /** Etiketler arasındaki metin parçaları; geriye ham `<` / `>` kalırsa (yarım etiket) test düşer, sessizce silinmez. */
  const textOf = (markup: string) => {
    const text = markup.split(/<[^<>]+>/).join('');
    if (/[<>]/.test(text)) throw new Error('HTML gövdede kaçışlanmamış ya da yarım etiket var');
    return decode(text);
  };
  const container = /<div class="container">([\s\S]*)<\/div>\s*<\/body>/.exec(html)?.[1] ?? '<<kapsayıcı yok>>';
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/g;
  return {
    paragraphs: [...container.matchAll(paragraph)].map(match => textOf(match[1].replace(/<br\s*\/?>\n/g, '\n'))),
    outside: container.replace(paragraph, '').trim(),
    hrefs: [...html.matchAll(/href="([^"]*)"/g)].map(match => decode(match[1])),
  };
}

type ProviderResult = { success: boolean; deliveryOutcome?: 'ACCEPTED' | 'REJECTED' | 'INDETERMINATE'; errorMessage?: string; errorCode?: string; retryable?: true };

describeWithDatabase('F08 PR-2 bilgi talebi e-postası ve gönderim sonucu (gerçek PostgreSQL)', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaClient;
  let service: ClientInfoRequestService;
  let intakeLink: ClientIntakeLinkService;
  let sent: any[];
  let providerName: string;
  let providerResult: ProviderResult | Error;
  /** FINAL-R01 B15-1: doluysa sağlayıcı yanıtı bu söz çözülene kadar bekletilir (gönderim "yolda" iken ölçüm). */
  let providerHold: Promise<void> | undefined;
  let tenantId: string;
  let caseId: string;
  let debtorId: string;
  let actorId: string;
  let clientId: string;
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, PUBLIC_INTAKE_BASE_URL: process.env.PUBLIC_INTAKE_BASE_URL };

  const actor = () => ({ userId: actorId, tenantId, role: 'ADMIN' });
  const links = () => prisma.clientIntakeLink.findMany({ where: { tenantId }, select: { id: true, status: true } });
  const requests = () => prisma.clientInfoRequest.findMany({ where: { tenantId } });
  const base = () => ({ caseId, clientId, debtorId });

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL! } } });
    await prisma.$connect();
  });
  afterAll(async () => {
    process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.PUBLIC_INTAKE_BASE_URL === undefined) delete process.env.PUBLIC_INTAKE_BASE_URL;
    else process.env.PUBLIC_INTAKE_BASE_URL = savedEnv.PUBLIC_INTAKE_BASE_URL;
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.PUBLIC_INTAKE_BASE_URL = 'https://form.example.test';
    sent = [];
    providerName = 'smtp';
    providerResult = { success: true, deliveryOutcome: 'ACCEPTED' };
    providerHold = undefined;
    const sfx = randomUUID().slice(0, 8);
    tenantId = (await prisma.tenant.create({ data: { name: `F08P2 ${sfx}`, slug: `f08p2-${sfx}` }, select: { id: true } })).id;
    actorId = (await prisma.user.create({
      data: { tenantId, email: `aktor-${sfx}@test.invalid`, passwordHash: 'x'.repeat(20), name: 'Sentetik', surname: 'Aktor', role: 'ADMIN' },
      select: { id: true },
    })).id;
    clientId = (await prisma.client.create({
      data: {
        tenantId, type: 'INDIVIDUAL', firstName: 'Sentetik', lastName: 'Muvekkil', displayName: 'Sentetik <b>Muvekkil</b>',
        name: 'Sentetik Muvekkil', email: 'duz-alan@test.invalid', isActive: true,
      },
      select: { id: true },
    })).id;
    caseId = (await prisma.case.create({
      data: { tenantId, fileNumber: `F08P2-${sfx}`, type: 'GENERAL_EXECUTION', clientId, caseStatus: 'DERDEST' },
      select: { id: true },
    })).id;
    await prisma.caseClient.create({ data: { caseId, clientId } });
    const lawyer = await prisma.lawyer.create({
      data: { tenantId, userId: actorId, name: 'Sentetik', surname: 'Avukat', lawyerRank: 'LAWYER', isActive: true },
      select: { id: true },
    });
    await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
    debtorId = (await prisma.debtor.create({ data: { tenantId, name: 'Sentetik Borclu', type: 'INDIVIDUAL' }, select: { id: true } })).id;
    await prisma.caseDebtor.create({ data: { caseId, debtorId } });

    const db = prisma as unknown as PrismaService;
    const audit = new AuditService(db);
    const emailProvider: any = {
      get providerName() { return providerName; },
      send: jest.fn(async (payload: any) => {
        sent.push(payload);
        if (providerHold) await providerHold;
        if (providerResult instanceof Error) throw providerResult;
        return providerResult;
      }),
    };
    const dispatcher: any = { dispatch: jest.fn(async () => { throw new Error('bilgi talebi yolu dagiticiyi cagirmamali'); }) };
    const office: any = { getOfficeIdentity: jest.fn(async () => ({ name: 'Sentetik Buro' })) };
    intakeLink = new ClientIntakeLinkService(db, dispatcher, office, audit);
    service = new ClientInfoRequestService(db, emailProvider, audit, { isApproverEligible: jest.fn().mockResolvedValue(true) } as any, intakeLink);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
  });

  /** F08 K3: açıkça verilen alıcı müvekkil kartında kayıtlı olmalıdır. */
  const registerChosenRecipient = () =>
    prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'secilen@test.invalid', isPrimary: false } });

  /**
   * FINAL-R01 B15-1: talep kaydı artık bilgi talebi işleminin İÇİNDE yazılır; yazım hatası kök istemcide değil
   * işlem istemcisinde taklit edilir. Yalnız İLK işlem (bilgi talebi işlemi) etkilenir; beklentiler aynıdır.
   */
  function failRequestWriteOnce() {
    const realTransaction = prisma.$transaction.bind(prisma) as any;
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(((run: any, options: any) =>
      realTransaction((tx: any) => {
        jest.spyOn(tx.clientInfoRequest, 'create').mockRejectedValueOnce(new Error('sentetik yazım hatası') as never);
        return run(tx);
      }, options)) as any);
  }

  async function rejects(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (error: any) {
      return { status: error.getStatus?.() as number, body: error.getResponse?.() as any };
    }
    throw new Error('ret bekleniyordu');
  }

  describe('tek metin (§3.3)', () => {
    const edited = 'Sayın müvekkilimiz,\n<script>alert(1)</script> & "özel" metin\nİkinci satır';

    it('düzenlenen metin: düz metin, HTML ve kayıt aynı metinden gelir; varsayılan şablon gönderilmez; HTML kaçışlıdır', async () => {
      await registerChosenRecipient();
      const result: any = await service.createRequest(tenantId, { ...base(), emailTo: 'secilen@test.invalid', emailBody: edited }, actor());
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('secilen@test.invalid');
      expect(sent[0].text).toBe(edited);
      expect(sent[0].html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;özel&quot; metin<br>');
      expect(sent[0].html).toContain('İkinci satır');
      expect(sent[0].html).not.toContain('<script>');
      // Varsayılan şablonun cümlesi ve başlığı HTML'de YOK: ikinci bir metin gönderilmez.
      expect(sent[0].html).not.toContain('Tarafınız adına başlatılan icra dosyasında');
      expect(sent[0].html).not.toContain('Borçlu Bilgi Talebi');
      const [row] = await requests();
      expect(row.emailBody).toBe(edited);
      expect(result.emailBody).toBe(edited);
    });

    it('düzenlenen metin + form bağlantısı: bağlantı düz metinde ve HTML\'de aynı adrestir; kayıt bağlantı taşımaz', async () => {
      await service.createRequest(tenantId, { ...base(), emailBody: edited, attachIntakeLink: true } as any, actor());
      const url = /https:\/\/form\.example\.test\/intake\/[^\s"<]+/.exec(sent[0].text)?.[0];
      expect(url).toBeTruthy();
      expect(sent[0].text.startsWith(edited)).toBe(true);
      expect(sent[0].html).toContain(`href="${url}"`);
      expect(sent[0].html).toContain('&lt;script&gt;');
      const [row] = await requests();
      expect(row.emailBody).toBe(edited);
      expect(JSON.stringify(row)).not.toContain('/intake/');
      expect(await links()).toEqual([{ id: expect.any(String), status: 'ACTIVE' }]);
    });

    it('metin düzenlenmediyse varsayılan şablon gider; müvekkil adı HTML\'de kaçışlıdır', async () => {
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent[0].html).toContain('Borçlu Bilgi Talebi');
      expect(sent[0].html).toContain('Sentetik &lt;b&gt;Muvekkil&lt;/b&gt;');
      expect(sent[0].html).not.toContain('<b>Muvekkil</b>');
    });
  });

  // FINAL-R01 B15-5 — gerçek gönderim yolunda (servisin sağlayıcıya verdiği yük) TAM EŞİTLİK. Önceki testler HTML
  // için yalnız "içerir / içermez" denetliyordu.
  describe('FINAL-R01 B15-5 — HTML / düz metin eşliği (tam eşitlik)', () => {
    const edited = 'Sayın müvekkilimiz,\n\nSentetik <metin> & "özel" \'tek\' karakterler\n  girintili satır';

    it('bağlantısız: gönderilen HTML\'in görünür metni düz metne ve kayda EŞİTTİR; başka içerik yoktur', async () => {
      await service.createRequest(tenantId, { ...base(), emailBody: edited }, actor());
      expect(sent).toHaveLength(1);
      const body = visibleHtmlBody(sent[0].html);
      expect(sent[0].text).toBe(edited);
      expect(body.paragraphs).toEqual([sent[0].text]);
      expect(body.outside).toBe('');
      expect(body.hrefs).toEqual([]);
      expect((await requests())[0].emailBody).toBe(edited);
    });

    it('bağlantılı: düzenlenen metin birebir; AYNI adres ve AYNI son tarih iki biçimde de vardır; varsayılan şablon cümlesi yoktur', async () => {
      await service.createRequest(tenantId, { ...base(), emailBody: edited, attachIntakeLink: true } as any, actor());
      expect(sent).toHaveLength(1);
      const link = await prisma.clientIntakeLink.findFirstOrThrow({ where: { tenantId }, select: { expiresAt: true } });
      const deadline = link.expiresAt!.toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Istanbul' });
      const intro = 'Bilgileri güvenli formumuz üzerinden iletebilirsiniz:';
      const url = /https:\/\/form\.example\.test\/intake\/\S+/.exec(sent[0].text)?.[0];
      expect(url).toBeTruthy();
      expect(sent[0].text).toBe(`${edited}\n\n${intro}\n${url}\n(Bağlantı ${deadline} tarihine kadar geçerlidir.)`);
      const body = visibleHtmlBody(sent[0].html);
      expect(body.paragraphs).toEqual([edited, intro, 'Bilgi Formunu Aç', `Bağlantı ${deadline} tarihine kadar geçerlidir.`]);
      expect(body.outside).toBe('');
      expect(body.hrefs).toEqual([url]);
      for (const templateOnly of ['Borçlu Bilgi Talebi', 'Tarafınız adına başlatılan icra dosyasında', 'Saygılarımızla']) {
        expect(sent[0].html).not.toContain(templateOnly);
        expect(sent[0].text).not.toContain(templateOnly);
      }
    });

    it('karşı örnek: metin düzenlenmediyse varsayılan şablon gider — eşitlik yalnız düzenlenen metin için geçerlidir', async () => {
      await service.createRequest(tenantId, base() as any, actor());
      const body = visibleHtmlBody(sent[0].html);
      expect(body.outside).not.toBe(''); // başlık / bilgi kutusu / imza
      expect(sent[0].html).toContain('Borçlu Bilgi Talebi');
      expect(sent[0].text).toContain('Tarafınız adına başlatılan icra dosyasında');
    });
  });

  describe('kanonik alıcı (§3.5)', () => {
    it('alıcı verilmezse: birincil e-posta satırı → uygun e-posta satırı → müvekkil e-postası', async () => {
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent[0].to).toBe('duz-alan@test.invalid');

      await prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'ikincil@test.invalid', isPrimary: false } });
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent[1].to).toBe('ikincil@test.invalid');

      await prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'birincil@test.invalid', isPrimary: true } });
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent[2].to).toBe('birincil@test.invalid');
      expect((await requests()).map(row => row.emailTo).sort()).toEqual(['birincil@test.invalid', 'duz-alan@test.invalid', 'ikincil@test.invalid']);
    });

    it('açıkça verilen kayıtlı alıcı değiştirilmez (birincil satır olsa da)', async () => {
      await registerChosenRecipient();
      await prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'birincil@test.invalid', isPrimary: true } });
      await service.createRequest(tenantId, { ...base(), emailTo: 'secilen@test.invalid' }, actor());
      expect(sent[0].to).toBe('secilen@test.invalid');
    });

    it('otomatik yol aynı çözümleyiciyi kullanır: birincil satır müvekkil e-postasının önündedir', async () => {
      await prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'birincil@test.invalid', isPrimary: true } });
      await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
      expect(sent.map(mail => mail.to)).toEqual(['birincil@test.invalid']);
    });

    // F08 R03 PR-11 (§7.4): e-postası YALNIZ iletişim satırında olan müvekkil; elle ve otomatik yol aynı alıcı.
    it.each([
      ['düz e-posta BOŞ + tek EMAIL satırı (birincil)', null, true],
      ['düz e-posta BOŞ + tek EMAIL satırı (birincil değil)', null, false],
      ['düz e-posta dolu + birincil OLMAYAN EMAIL satırı', 'duz-alan@test.invalid', false],
    ] as const)('%s: elle talep alıcıyı bulur; otomatik ve elle yol AYNI alıcıyı seçer', async (_label, flatEmail, isPrimary) => {
      await prisma.client.update({ where: { id: clientId }, data: { email: flatEmail } });
      await prisma.clientContact.create({ data: { clientId, type: 'EMAIL', value: 'yalniz-satir@test.invalid', isPrimary } });
      // Otomatik yol önce koşar (aynı üçlü için önceki talep varken otomatik yol yeniden göndermez).
      await service.sendAutoRequestOnCaseCreate(tenantId, caseId);
      expect(sent.map(mail => mail.to)).toEqual(['yalniz-satir@test.invalid']);
      const manual: any = await service.createRequest(tenantId, base() as any, actor());
      expect(manual).toMatchObject({ status: 'SENT', emailSent: true });
      expect(sent).toHaveLength(2);
      expect(sent[1].to).toBe('yalniz-satir@test.invalid');
      expect(sent[1].to).toBe(sent[0].to);
      expect((await requests()).map(row => row.emailTo)).toEqual(['yalniz-satir@test.invalid', 'yalniz-satir@test.invalid']);
    });

    it('hiç e-posta yoksa 400: gönderim ve form bağlantısı BAŞLAMAZ', async () => {
      await prisma.client.update({ where: { id: clientId }, data: { email: null } });
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(400);
      // Arayüz bu kodla "alıcıyı yazın" penceresini açar (hiçbir şey gönderilmemiştir).
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_NO_RECIPIENT');
      expect(sent).toHaveLength(0);
      expect(await links()).toEqual([]);
      expect(await requests()).toEqual([]);
    });
  });

  describe('gönderim sonucu ve yetim bağlantı (§3.4)', () => {
    it.each([
      ['kesin ret', { success: false, deliveryOutcome: 'REJECTED', errorMessage: 'sentetik ret' } as ProviderResult, 'CLIENT_INFO_REQUEST_EMAIL_FAILED'],
      ['belirsiz yanıt', { success: false, deliveryOutcome: 'INDETERMINATE', errorMessage: 'zaman aşımı' } as ProviderResult, 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE'],
      ['kesinlik bildirmeyen başarısızlık', { success: false } as ProviderResult, 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE'],
      ['sağlayıcı istisnası', new Error('sentetik bağlantı koptu'), 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE'],
    ])('%s → 503 %s; talep kaydı yok, form bağlantısı İPTAL, tek gönderim denemesi', async (_label, result, reasonCode) => {
      providerResult = result as any;
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(503);
      expect(body).toMatchObject({ reasonCode, intakeLinkRevoked: true });
      expect(body.message).toContain('form bağlantısı iptal edildi');
      expect(sent).toHaveLength(1); // otomatik tekrar gönderim yok
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'REVOKED' }]);
      expect(await prisma.clientNotification.count({ where: { tenantId } })).toBe(0);
      expect(await prisma.addressAuditLog.count({ where: { tenantId } })).toBe(0);
      expect(JSON.stringify(body)).not.toContain('/intake/');
    });

    it('bağlantısız talepte başarısız gönderim: iptal alanı ve iptal cümlesi yoktur', async () => {
      providerResult = { success: false, deliveryOutcome: 'REJECTED' };
      const { body } = await rejects(service.createRequest(tenantId, base() as any, actor()));
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_FAILED');
      expect(body).not.toHaveProperty('intakeLinkRevoked');
      expect(body.message).not.toContain('form bağlantısı');
    });

    it('e-posta gitti ama talep kaydı yazılamadı → ayrı kod; form bağlantısı İPTAL; "alıcıyla teyit edin"', async () => {
      failRequestWriteOnce();
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(503);
      expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', intakeLinkRevoked: true });
      expect(body.message).toContain('alıcıyla teyit edin');
      expect(body.message).toContain('form bağlantısı iptal edildi');
      expect(sent).toHaveLength(1);
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'REVOKED' }]);
    });

    it('e-posta gitti, kayıt yazılamadı VE iptal de başarısız: asıl kod korunur, bağlantının yaşadığı söylenir', async () => {
      failRequestWriteOnce();
      jest.spyOn(intakeLink, 'revoke').mockRejectedValueOnce(new Error('sentetik iptal hatası'));
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(503);
      expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', intakeLinkRevoked: false });
      expect(body.message).toContain('İPTAL EDİLEMEDİ');
      expect(sent).toHaveLength(1);
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'ACTIVE' }]);
      // Talep kaydı yokken "gönderildi" izlenimi veren yan kayıt (bildirim / adres denetimi) oluşmaz.
      expect(await prisma.clientNotification.count({ where: { tenantId } })).toBe(0);
      expect(await prisma.addressAuditLog.count({ where: { tenantId } })).toBe(0);
    });

    it('iptal de başarısız olursa asıl sonuç korunur ve bağlantının iptal EDİLEMEDİĞİ söylenir', async () => {
      providerResult = { success: false, deliveryOutcome: 'REJECTED' };
      jest.spyOn(intakeLink, 'revoke').mockRejectedValueOnce(new Error('sentetik iptal hatası'));
      const { body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', intakeLinkRevoked: false });
      expect(body.message).toContain('İPTAL EDİLEMEDİ');
      expect(await links()).toEqual([{ id: expect.any(String), status: 'ACTIVE' }]);
    });

    it('OLUMLU: kabul edilen gönderimde talep SENT yazılır ve form bağlantısı ACTIVE kalır', async () => {
      const result: any = await service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor());
      expect(result).toMatchObject({ status: 'SENT', emailSent: true, intakeLinkId: expect.any(String) });
      expect(await links()).toEqual([{ id: result.intakeLinkId, status: 'ACTIVE' }]);
      expect(await requests()).toHaveLength(1);
    });
  });

  // FINAL-R01 B07 — sağlayıcının ham hata iletisi (SMTP yanıtı, istisna metni) alıcı adresini taşıyabilir; bilgi
  // talebi servisi günlüğe yalnız kapalı biçimli hata kodunu yazar. Çağırana dönen neden kodları değişmez.
  describe('FINAL-R01 B07 — günlükte ham sağlayıcı hata iletisi yok', () => {
    const LEAK_ADDRESS = 'sizan.alici@example.test';
    const LEAK_MESSAGE = `550 5.1.1 <${LEAK_ADDRESS}>: Recipient address rejected SIZINTI-ISARETI`;

    const captureLogs = () => {
      const spies = (['log', 'error', 'warn', 'debug', 'verbose'] as const).map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
      );
      return () => spies.flatMap((spy) => spy.mock.calls.flat()).map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join('\n');
    };
    const assertNoLeak = (flat: string) => {
      expect(flat).not.toContain(LEAK_ADDRESS);
      expect(flat).not.toContain('sizan.alici');
      expect(flat).not.toContain('SIZINTI-ISARETI');
      expect(flat).not.toContain('Recipient address rejected');
    };

    it('kesin ret: günlükte hata kodu var, ham ileti yok; neden kodu değişmedi', async () => {
      providerResult = { success: false, deliveryOutcome: 'REJECTED', errorCode: 'EENVELOPE', errorMessage: LEAK_MESSAGE };
      const flat = captureLogs();
      const { status, body } = await rejects(service.createRequest(tenantId, base() as any, actor()));
      expect(status).toBe(503);
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_FAILED');
      expect(flat()).toContain('E-posta gönderilemedi (failed): EENVELOPE');
      assertNoLeak(flat());
      expect(JSON.stringify(body)).not.toContain(LEAK_ADDRESS);
    });

    it('karşı örnek: kapalı biçime uymayan hata kodu (adres taşıyan serbest metin) günlüğe UNKNOWN yazılır', async () => {
      providerResult = { success: false, deliveryOutcome: 'INDETERMINATE', errorCode: `REJECT <${LEAK_ADDRESS}>`, errorMessage: LEAK_MESSAGE };
      const flat = captureLogs();
      const { body } = await rejects(service.createRequest(tenantId, base() as any, actor()));
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE');
      expect(flat()).toContain('E-posta gönderilemedi (indeterminate): UNKNOWN');
      assertNoLeak(flat());
    });

    it('sağlayıcı istisnası: günlükte sınıf adı + güvenli kod var, istisna iletisi yok', async () => {
      providerResult = Object.assign(new TypeError(`fetch failed for ${LEAK_ADDRESS} SIZINTI-ISARETI`), { code: 'ECONNRESET' });
      const flat = captureLogs();
      const { body } = await rejects(service.createRequest(tenantId, base() as any, actor()));
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE');
      expect(flat()).toContain('E-posta saglayicisi istisna atti: TypeError (ECONNRESET)');
      assertNoLeak(flat());
    });

    it('hatırlatma: sağlayıcı reddinde günlükte hata kodu var, ham ileti yok; sayaç değişmez', async () => {
      const created: any = await service.createRequest(tenantId, base() as any, actor());
      providerResult = { success: false, deliveryOutcome: 'REJECTED', errorCode: 'EENVELOPE', errorMessage: LEAK_MESSAGE };
      const flat = captureLogs();
      const { status, body } = await rejects(service.sendReminder(tenantId, created.id, actor()));
      expect(status).toBe(503);
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_FAILED');
      expect(flat()).toContain('Hatırlatma e-postası gönderilemedi (kesin ret): EENVELOPE');
      assertNoLeak(flat());
      expect((await requests())[0]).toMatchObject({ reminderCount: 0, reminderSentAt: null });
    });
  });

  // FINAL-R01 B15-1 (§3.1 "aynı işlemde") — bilgi talebi oluşturma, hatırlatma (`sendReminder`) ile AYNI desene
  // bağlandı: müvekkil satırı `FOR SHARE` + işlem içi 1b + aktiflik + gönderim + kayıt TEK işlemdedir.
  // Önceki kusur: denetim, gönderim ve kayıt ayrı adımlardı; tamamlanmamış pasifleştirme görülmeden e-posta
  // gidiyor, gönderim sürerken pasifleştirme beklemeden tamamlanıyordu.
  describe('FINAL-R01 B15-1 — bilgi talebi: aktiflik denetimi ve işlem atomikliği', () => {
    const gate = () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      return { held, release };
    };
    /**
     * FINAL-R01 G-4: sabit bekleme YOK — koşul ÜST SÜRELİ yoklanır. Koşul sağlanınca hemen dönülür; süre dolarsa
     * test açık bir iletiyle kırılır (sessizce ilerlenmez). Yavaş koşucuda servis ilgili adıma geç ulaşsa da yanlış
     * kırmızı oluşmaz.
     */
    const until = async (label: string, condition: () => boolean | Promise<boolean>, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!(await condition())) {
        if (Date.now() >= deadline) throw new Error(`koşul ${timeoutMs} ms içinde sağlanmadı: ${label}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    /** Bu veritabanında müvekkil satırı kilidini BEKLEYEN oturum sayısı ("bekliyor" durumu doğrudan ölçülür). */
    const clientRowLockWaiters = async () => {
      const [row] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE '%"Client"%'`;
      return row.n;
    };
    const sideRecords = async () => ({
      notifications: await prisma.clientNotification.count({ where: { tenantId } }),
      notes: await prisma.addressAuditLog.count({ where: { tenantId } }),
    });
    const withSecondConnection = async (run: (other: PrismaClient) => Promise<void>) => {
      const other = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL! } } });
      await other.$connect();
      try {
        await run(other);
      } finally {
        await other.$disconnect();
      }
    };
    /** İkinci bağlantıda pasifleştirme yazılır ama işlem `release()` çağrılana kadar TAMAMLANMAZ. */
    const pendingDeactivation = async (other: PrismaClient) => {
      const hold = gate();
      const taken = gate();
      const done = other.$transaction(async tx => {
        await tx.client.update({ where: { id: clientId }, data: { isActive: false } });
        taken.release();
        await hold.held;
      });
      await taken.held;
      return { release: hold.release, done };
    };
    const settle = <T>(promise: Promise<T>) => {
      const state = { settled: false };
      const outcome = promise.then(
        value => { state.settled = true; return { ok: true as const, value }; },
        error => { state.settled = true; return { ok: false as const, error }; },
      );
      return { state, outcome };
    };

    it('OLUMLU: aktif müvekkilde sonuç aynı (talep SENT, bağlantı ACTIVE, bildirim ve dosya notu birer adet)', async () => {
      const result: any = await service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor());
      expect(result).toMatchObject({ status: 'SENT', emailSent: true, intakeLinkId: expect.any(String), caseId, clientId, debtorId });
      expect(sent).toHaveLength(1);
      expect(await requests()).toHaveLength(1);
      expect(await links()).toEqual([{ id: result.intakeLinkId, status: 'ACTIVE' }]);
      expect(await sideRecords()).toEqual({ notifications: 1, notes: 1 });
    });

    it.each([
      ['form bağlantısız', false],
      ['form bağlantılı', true],
    ] as const)('tamamlanmamış pasifleştirme sürerken talep (%s) bekler; pasifleştirme bitince 409; bağlantı 0, e-posta 0, kayıt 0', async (_label, attachIntakeLink) => {
      await withSecondConnection(async other => {
        const deactivation = await pendingDeactivation(other);
        const { state, outcome } = settle(service.createRequest(tenantId, { ...base(), attachIntakeLink } as any, actor()));
        // Talep müvekkil satırı kilidinde BEKLİYOR olmalı; kusurlu (kilitsiz) akış beklemeden sonuçlanır.
        await until('talep müvekkil satırı kilidini bekliyor', async () => state.settled || (await clientRowLockWaiters()) >= 1);
        // Eski (işlem dışı) okuma, tamamlanmamış pasifleştirmeyi görmeden bağlantıyı üretip e-postayı gönderirdi.
        expect(state.settled).toBe(false);
        expect(sent).toHaveLength(0);
        expect(await links()).toEqual([]);
        expect(await requests()).toEqual([]);
        deactivation.release();
        await deactivation.done;
        const result = await outcome;
        expect(result.ok).toBe(false);
        expect((result as any).error.getStatus()).toBe(409);
        expect((result as any).error.getResponse()).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_CLIENT_INACTIVE' });
        expect(sent).toHaveLength(0);
        expect(await links()).toEqual([]);
        expect(await requests()).toEqual([]);
        expect(await sideRecords()).toEqual({ notifications: 0, notes: 0 });
      });
    });

    it('gönderim sürerken eşzamanlı pasifleştirme bekler; talep yazıldıktan SONRA tamamlanır', async () => {
      const hold = gate();
      providerHold = hold.held;
      const creating = service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor());
      creating.catch(() => undefined);
      await until('sağlayıcı çağrıldı', () => sent.length >= 1);
      expect(sent).toHaveLength(1); // sağlayıcı çağrıldı, yanıtı bekletiliyor
      let passivated = false;
      const passivate = prisma.client.update({ where: { id: clientId }, data: { isActive: false } }).then(() => { passivated = true; });
      await until('pasifleştirme müvekkil satırı kilidini bekliyor', async () => passivated || (await clientRowLockWaiters()) >= 1);
      // Eski (işlemsiz) akışta pasifleştirme beklemeden biter; e-posta ve kayıt pasif müvekkile yazılırdı.
      expect(passivated).toBe(false);
      hold.release();
      const result: any = await creating;
      await passivate;
      expect(passivated).toBe(true);
      expect(result).toMatchObject({ status: 'SENT', emailSent: true });
      expect(await requests()).toHaveLength(1);
      expect(await links()).toEqual([{ id: result.intakeLinkId, status: 'ACTIVE' }]);
    });

    it('pasifleştirme kuyruktayken bağlantı üretimi kilitlenmez: talep tamamlanır, pasifleştirme ardından biter', async () => {
      // Bağlantı üretimi (G-1'den beri aynı işlemde) müvekkil satırını yeniden FOR SHARE ile ister; kuyruktaki
      // pasifleştirme bunu bekletmemelidir.
      const hold = gate();
      const realCreate = intakeLink.createForClientWorkspace.bind(intakeLink);
      const createSpy = jest.spyOn(intakeLink, 'createForClientWorkspace').mockImplementationOnce(async (...args: any[]) => {
        await hold.held;
        return (realCreate as any)(...args);
      });
      const creating = service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor());
      creating.catch(() => undefined);
      await until('bağlantı üretimi çağrıldı', () => createSpy.mock.calls.length >= 1);
      let passivated = false;
      const passivate = prisma.client.update({ where: { id: clientId }, data: { isActive: false } }).then(() => { passivated = true; });
      await until('pasifleştirme müvekkil satırı kilidini bekliyor', async () => passivated || (await clientRowLockWaiters()) >= 1);
      expect(passivated).toBe(false);
      expect(sent).toHaveLength(0);
      hold.release();
      const result: any = await creating;
      await passivate;
      expect(result).toMatchObject({ status: 'SENT', emailSent: true });
      expect(sent).toHaveLength(1);
      expect(await links()).toEqual([{ id: result.intakeLinkId, status: 'ACTIVE' }]);
    });

    it('karşı örnek: sağlayıcı kabul etti ama işlem tamamlanamadı → "gönderildi ama kaydedilemedi"; kayıt 0, bağlantı İPTAL', async () => {
      const realTransaction = prisma.$transaction.bind(prisma) as any;
      // Yalnız İLK işlem (bilgi talebi işlemi) gövdesi bittikten sonra geri alınır; sonraki işlemler gerçektir.
      jest.spyOn(prisma, '$transaction').mockImplementationOnce(((run: any, options: any) =>
        realTransaction(async (tx: any) => {
          await run(tx);
          throw new Error('sentetik: işlem tamamlanamadı');
        }, options)) as any);
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(503);
      expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', intakeLinkRevoked: true });
      expect(body.message).toContain('alıcıyla teyit edin');
      expect(sent).toHaveLength(1); // e-posta gitti; otomatik tekrar yok
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'REVOKED' }]);
      expect(await sideRecords()).toEqual({ notifications: 0, notes: 0 });
    });

    it('otomatik yol: tamamlanmamış pasifleştirme sürerken bekler; pasifleştirme bitince e-posta 0, kayıt 0', async () => {
      await withSecondConnection(async other => {
        const deactivation = await pendingDeactivation(other);
        const { state, outcome } = settle(service.sendAutoRequestOnCaseCreate(tenantId, caseId));
        await until('otomatik talep müvekkil satırı kilidini bekliyor', async () => state.settled || (await clientRowLockWaiters()) >= 1);
        expect(state.settled).toBe(false);
        expect(sent).toHaveLength(0);
        deactivation.release();
        await deactivation.done;
        expect((await outcome).ok).toBe(true); // otomatik yol hatayı yutar; yan etki üretmez
        expect(sent).toHaveLength(0);
        expect(await requests()).toEqual([]);
        expect(await sideRecords()).toEqual({ notifications: 0, notes: 0 });
      });
    });
  });

  // FINAL-R01 G-1 — form bağlantılı elle talep, işlemi bir havuz bağlantısını tutarken İKİNCİ bağlantı istemez.
  // Önceki kusur: bağlantı üretimi (ve başarısız gönderimde iptal) işlem açıkken kendi işlemini açıyordu; eşzamanlı
  // talep sayısı havuz boyutuna ulaşınca hepsi P2028 ile düşüyordu. Ölçüm küçük havuzlu ayrı istemciyle yapılır.
  describe('FINAL-R01 G-1 — küçük havuzda form bağlantılı talep', () => {
    const withPool = async (
      limit: number,
      run: (pooled: { db: PrismaClient; service: ClientInfoRequestService; intakeLink: ClientIntakeLinkService }) => Promise<void>,
    ) => {
      const url = new URL(TEST_DATABASE_URL!);
      url.searchParams.set('connection_limit', String(limit));
      const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
      await db.$connect();
      try {
        const audit = new AuditService(db as unknown as PrismaService);
        const pooledLinks = new ClientIntakeLinkService(
          db as unknown as PrismaService, (intakeLink as any).dispatcher, (intakeLink as any).office, audit,
        );
        const pooledService = new ClientInfoRequestService(
          db as unknown as PrismaService, (service as any).emailProvider, audit, (service as any).officeApproval, pooledLinks,
        );
        await run({ db, service: pooledService, intakeLink: pooledLinks });
      } finally {
        await db.$disconnect();
      }
    };
    const linked = () => ({ ...base(), attachIntakeLink: true }) as any;
    const revokeAudits = () => prisma.auditLog.count({ where: { tenantId, action: 'CLIENT_INTAKE_LINK_REVOKE' } });

    it('havuz 3 + aynı anda 3 bağlantılı talep: üçü de tamamlanır (e-posta 3, kayıt 3, bağlantı 3 ACTIVE)', async () => {
      await withPool(3, async pooled => {
        // Üç işlemin ÜÇÜ DE açıkken bağlantı üretimine geçilir: havuzda boş bağlantı kalmadığı an, zamanlamaya bağlı olmadan.
        let arrived = 0;
        let openAll!: () => void;
        const allArrived = new Promise<void>(resolve => { openAll = resolve; });
        const realCreate = pooled.intakeLink.createForClientWorkspace.bind(pooled.intakeLink) as any;
        jest.spyOn(pooled.intakeLink, 'createForClientWorkspace').mockImplementation(async (...args: any[]) => {
          arrived += 1;
          if (arrived === 3) openAll();
          await allArrived;
          return realCreate(...args);
        });
        const results = await Promise.allSettled([1, 2, 3].map(() => pooled.service.createRequest(tenantId, linked(), actor())));
        expect(results.map(result => (result.status === 'rejected' ? (result.reason?.code ?? String(result.reason)) : 'ok'))).toEqual(['ok', 'ok', 'ok']);
      });
      expect(sent).toHaveLength(3);
      expect(await requests()).toHaveLength(3);
      expect((await links()).map(link => link.status)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
    });

    it('havuz 1: tek bağlantılı talep tamamlanır; e-postadaki bağlantı kayıttaki ACTIVE bağlantıdır', async () => {
      let result: any;
      await withPool(1, async pooled => { result = await pooled.service.createRequest(tenantId, linked(), actor()); });
      expect(result).toMatchObject({ status: 'SENT', emailSent: true, intakeLinkId: expect.any(String) });
      const rawToken = /\/intake\/([^\s"<]+)/.exec(sent[0].text)![1];
      expect(await prisma.clientIntakeLink.findMany({ where: { tenantId }, select: { id: true, status: true, tokenHash: true } })).toEqual([
        { id: result.intakeLinkId, status: 'ACTIVE', tokenHash: createHash('sha256').update(rawToken).digest('hex') },
      ]);
    });

    it.each([
      ['kesin ret', { success: false, deliveryOutcome: 'REJECTED' } as ProviderResult, 'CLIENT_INFO_REQUEST_EMAIL_FAILED'],
      ['belirsiz yanıt', { success: false, deliveryOutcome: 'INDETERMINATE' } as ProviderResult, 'CLIENT_INFO_REQUEST_EMAIL_INDETERMINATE'],
    ])('havuz 1, %s: 503 ve bağlantı İPTAL — iptal de işlem açıkken ikinci bağlantı istemez', async (_label, result, reasonCode) => {
      providerResult = result;
      await withPool(1, async pooled => {
        const { status, body } = await rejects(pooled.service.createRequest(tenantId, linked(), actor()));
        expect(status).toBe(503);
        expect(body).toMatchObject({ reasonCode, intakeLinkRevoked: true });
      });
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'REVOKED' }]);
      expect(await revokeAudits()).toBe(1);
    });

    it('havuz 1, e-posta gitti ama işlem tamamlanamadı: 503 "gönderildi ama kaydedilemedi"; e-postadaki bağlantı İPTAL olarak durur', async () => {
      await withPool(1, async pooled => {
        const realTransaction = pooled.db.$transaction.bind(pooled.db) as any;
        jest.spyOn(pooled.db, '$transaction').mockImplementationOnce(((run: any, options: any) =>
          realTransaction(async (tx: any) => {
            await run(tx);
            throw new Error('sentetik: işlem tamamlanamadı');
          }, options)) as any);
        const { status, body } = await rejects(pooled.service.createRequest(tenantId, linked(), actor()));
        expect(status).toBe(503);
        expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', intakeLinkRevoked: true });
      });
      expect(sent).toHaveLength(1);
      expect(await requests()).toEqual([]);
      const rawToken = /\/intake\/([^\s"<]+)/.exec(sent[0].text)![1];
      expect(await prisma.clientIntakeLink.findMany({ where: { tenantId }, select: { status: true, tokenHash: true, createdById: true } })).toEqual([
        { status: 'REVOKED', tokenHash: createHash('sha256').update(rawToken).digest('hex'), createdById: actorId },
      ]);
      expect(await revokeAudits()).toBe(1);
    });

    it('veritabanı yazım hatası (gerçek PostgreSQL hatası): kayıt 0, bağlantı İPTAL, neden kodu aynı', async () => {
      await withPool(1, async pooled => {
        const realTransaction = pooled.db.$transaction.bind(pooled.db) as any;
        jest.spyOn(pooled.db, '$transaction').mockImplementationOnce(((run: any, options: any) =>
          realTransaction((tx: any) => {
            const realCreate = tx.clientInfoRequest.create.bind(tx.clientInfoRequest);
            // Var olmayan dosya kimliği → yabancı anahtar ihlali: işlem PostgreSQL tarafında "aborted" duruma düşer.
            jest.spyOn(tx.clientInfoRequest, 'create').mockImplementationOnce(((args: any) =>
              realCreate({ ...args, data: { ...args.data, caseId: 'olmayan-dosya' } })) as any);
            return run(tx);
          }, options)) as any);
        const { status, body } = await rejects(pooled.service.createRequest(tenantId, linked(), actor()));
        expect(status).toBe(503);
        expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_SENT_BUT_NOT_RECORDED', intakeLinkRevoked: true });
      });
      expect(sent).toHaveLength(1);
      expect(await requests()).toEqual([]);
      expect(await links()).toEqual([{ id: expect.any(String), status: 'REVOKED' }]);
      expect(await revokeAudits()).toBe(1);
    });
  });

  describe('test sağlayıcısı ve kip', () => {
    it('üretim kipinde test (mock) sağlayıcısı: 503 kesin başarısız; gönderim, bağlantı ve kayıt BAŞLAMAZ', async () => {
      process.env.NODE_ENV = 'production';
      providerName = 'mock';
      const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
      expect(status).toBe(503);
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_FAILED');
      expect(body.emailProviderUnavailable).toBe(true);
      expect(sent).toHaveLength(0);
      expect(await links()).toEqual([]);
      expect(await requests()).toEqual([]);
    });

    // Sağlayıcı servisi tanımadığı her adı test sağlayıcısına düşürür; kapı izin listesidir.
    it.each(['SMTP', 'smpt', 'mailgun', 'smtp ', '', 'Mock'])(
      'üretim kipinde tanınmayan sağlayıcı adı %p: gönderim, bağlantı ve kayıt BAŞLAMAZ',
      async (name) => {
        process.env.NODE_ENV = 'production';
        providerName = name;
        const { status, body } = await rejects(service.createRequest(tenantId, { ...base(), attachIntakeLink: true } as any, actor()));
        expect(status).toBe(503);
        expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', emailProviderUnavailable: true });
        expect(sent).toHaveLength(0);
        expect(await links()).toEqual([]);
        expect(await requests()).toEqual([]);
      },
    );

    it.each(['smtp', 'sendgrid', 'ses'])('üretim kipinde gerçek sağlayıcı %s engellenmez', async (name) => {
      process.env.NODE_ENV = 'production';
      providerName = name;
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent).toHaveLength(1);
      expect(await requests()).toHaveLength(1);
    });

    it('sağlayıcı başarısızlığında (yapılandırma değil) emailProviderUnavailable alanı YOKTUR', async () => {
      providerResult = { success: false, deliveryOutcome: 'REJECTED' };
      const { body } = await rejects(service.createRequest(tenantId, base() as any, actor()));
      expect(body).not.toHaveProperty('emailProviderUnavailable');
    });

    // FINAL-R03 (K-EK-21 / K-EK-23): kullanıcı ne yapacağını iletiden öğrenir; talep ve hatırlatma aynı kuralı uygular.
    describe.each([
      ['talep', 'talep kaydı oluşturulmadı', () => service.createRequest(tenantId, base() as any, actor())],
      ['hatırlatma', 'hatırlatma kaydedilmedi', async () => {
        const row = await prisma.clientInfoRequest.create({ data: {
          tenantId, caseId, clientId, debtorId, emailTo: 'duz-alan@test.invalid', emailSubject: 'Sentetik', emailBody: 'Sentetik', status: 'SENT',
        } as any });
        return service.sendReminder(tenantId, row.id, actor());
      }],
    ] as const)('%s: kesin gönderilmeyen e-postada ileti', (_name, consequence, act) => {
      it('geçici arızada "birkaç dakika sonra tekrar deneyin" der; ayar sorunu olduğunu söylemez', async () => {
        providerResult = { success: false, deliveryOutcome: 'REJECTED', errorCode: 'ECONNREFUSED', retryable: true };
        const { status, body } = await rejects(act());
        expect([status, body.reasonCode]).toEqual([503, 'CLIENT_INFO_REQUEST_EMAIL_FAILED']);
        expect(body.message).toContain(consequence);
        expect(body.message).toContain('Lütfen birkaç dakika sonra tekrar deneyin.');
        expect(body).not.toHaveProperty('emailProviderUnavailable');
      });

      it.each(['EMAIL_PROVIDER_NOT_CONFIGURED', 'OUTBOUND_MESSAGING_DISABLED'])(
        '%s: emailProviderUnavailable döner; birkaç dakika sonra denemesi istenmez',
        async (errorCode) => {
          providerResult = { success: false, deliveryOutcome: 'REJECTED', errorCode };
          const { status, body } = await rejects(act());
          expect(status).toBe(503);
          expect(body).toMatchObject({ reasonCode: 'CLIENT_INFO_REQUEST_EMAIL_FAILED', emailProviderUnavailable: true });
          expect(body.message).toContain(consequence);
          expect(body.message).toMatch(/[Ss]istem yöneticisi/);
          expect(body.message).not.toContain('birkaç dakika');
        },
      );

      it('kalıcı rette ve belirsiz sonuçta tekrar denemeye çağırmaz', async () => {
        for (const deliveryOutcome of ['REJECTED', 'INDETERMINATE'] as const) {
          providerResult = { success: false, deliveryOutcome, errorCode: 'EENVELOPE' };
          const { body } = await rejects(act());
          expect(body.message).not.toContain('birkaç dakika');
          expect(body).not.toHaveProperty('emailProviderUnavailable');
        }
      });
    });

    it('üretim kipinde gerçek sağlayıcı ve yerel kipte test sağlayıcısı engellenmez', async () => {
      process.env.NODE_ENV = 'production';
      providerName = 'smtp';
      await service.createRequest(tenantId, base() as any, actor());
      process.env.NODE_ENV = 'test';
      providerName = 'mock';
      await service.createRequest(tenantId, base() as any, actor());
      expect(sent).toHaveLength(2);
      expect(await requests()).toHaveLength(2);
    });

    it('hatırlatma: üretim kipinde test sağlayıcısı sayaç artırmaz, gönderim başlamaz', async () => {
      const created: any = await service.createRequest(tenantId, base() as any, actor());
      process.env.NODE_ENV = 'production';
      providerName = 'mock';
      const { status, body } = await rejects(service.sendReminder(tenantId, created.id, actor()));
      expect(status).toBe(503);
      expect(body.reasonCode).toBe('CLIENT_INFO_REQUEST_EMAIL_FAILED');
      expect(sent).toHaveLength(1);
      expect((await requests())[0]).toMatchObject({ reminderCount: 0, reminderSentAt: null });
    });
  });
});
