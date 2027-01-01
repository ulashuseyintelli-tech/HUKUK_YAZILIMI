import { ConflictException, Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "@/prisma/prisma.service";
// RFA-017: Excel client import guard'lı ClientService.create'e devredilir (duplicate bypass kapatma).
import { ClientService, type ClientMutationActorContext } from "../client/client.service";
import { resolveClientAddress, type ClientAddressResolverRow } from "../client/client-address-resolver";
import * as ExcelJS from "exceljs";
import * as PDFDocument from "pdfkit";
import { addressRows, limited } from "@/common/f03-read-fields";
import { refuseClosedSection } from "@/common/f03-read.guard";
import { computeDebtorMissingFields } from "../debtor/debtor.service"; // PR-D5-e: eksik bilgi sayısı
import { defaultDebtorAddress } from "../debtor/address-verification-basis";
import { debtorScopeWhere } from "../debtor/debtor-case-view-scope.guard";
import { CaseViewScopeService, requireCaseViewScope } from "../case/case-view-scope.service";
import { AuditService } from "../audit/audit.service";
import { genericExportCaseScope, genericExportClientNames } from './generic-export-access';
import { generalClientExportFilterSubtitle, presentGeneralClientExport } from './client-export.presenter';
import { dayInput } from "../../common/calendar-day.validator";

// PR-D5-e borçlu export etiketleri.
const DEBTOR_TYPE_LABELS: Record<string, string> = {
  INDIVIDUAL: "Sahis",
  COMPANY: "Kurum",
  PUBLIC_INSTITUTION: "Kamu",
  ESTATE: "Tereke",
};
const DEBTOR_RISK_LABELS: Record<string, string> = {
  DUSUK: "Dusuk",
  ORTA: "Orta",
  YUKSEK: "Yuksek",
  COK_YUKSEK: "Kritik",
};
/** Belge ve UYAP çıktısının varsayılan adresi: başkasına ait ya da elverişsiz adresin şehri borçlunun şehri diye yazılmaz (FINAL R04 ADR-3). */
const debtorCity = (d: any): string => limited ? "Kapalı" : defaultDebtorAddress<any>(d.debtorAddresses)?.city || "-";

export interface DebtorExportFilters {
  search?: string;
  type?: string;
  riskLevel?: string;
  city?: string;
  sortBy?: string;
  sortOrder?: string;
}

// ── Müvekkil PDF export yardımcıları (saf/test-edilebilir) ──
// NOT: PDFKit varsayılan fontu (Helvetica/WinAnsi) Türkçe ş/ğ/İ/ı gibi karakterleri
// tam render etmeyebilir; etiketler bu yüzden ASCII-güvenli tutulur (mevcut Excel/PDF deseniyle aynı).

export function formatClientTypeLabel(type?: string | null): string {
  switch (type) {
    case "PERSON":
      return "Sahis";
    case "COMPANY":
      return "Kurum";
    case "PUBLIC":
      return "Kamu";
    default:
      return type || "-";
  }
}

export function formatDateTR(value?: Date | string | null): string {
  if (!value) return "-";
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "-";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}.${mm}.${d.getFullYear()}`;
}

export function buildShortAddress(
  client: {
    address?: string | null;
    district?: string | null;
    city?: string | null;
    // C2-I08 E2: yapısal satırlar verilirse KANONİK resolver seçer (isCurrent=true
    // filtreli + sıralı gelmelidir — I01/I03 sözleşmesi); yoksa legacy flat fallback.
    addresses?: ClientAddressResolverRow[] | null;
  },
  maxLen = 70
): string {
  const resolved = resolveClientAddress({
    address: client.address,
    city: client.city,
    district: client.district,
    addresses: client.addresses,
  });
  const parts = [resolved.street, resolved.district, resolved.city]
    .map((p) => (p || "").trim())
    .filter(Boolean);
  let s = parts.join(" / ");
  if (s.length > maxLen) s = s.slice(0, maxLen - 3).trimEnd() + "...";
  return s;
}

/** Başlıkta gösterilecek filtre alt-başlığı; filtre yoksa boş string. */
export function buildPdfFilterSubtitle(filters?: { type?: string; search?: string }): string {
  const parts: string[] = [];
  if (filters?.type && filters.type !== "ALL") parts.push(`Tur: ${formatClientTypeLabel(filters.type)}`);
  if (filters?.search && filters.search.trim()) parts.push(`Arama: "${filters.search.trim()}"`);
  return parts.length ? `Filtre - ${parts.join("  |  ")}` : "";
}

/** Müvekkil görünen adını türetir (displayName → companyName → ad soyad → "-"). */
export function clientDisplayName(client: {
  displayName?: string | null;
  companyName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): string {
  return (
    client.displayName ||
    client.companyName ||
    `${client.firstName || ""} ${client.lastName || ""}`.trim() ||
    "-"
  );
}

@Injectable()
export class ExportImportService {
  constructor(
    private prisma: PrismaService,
    // RFA-017: import create yolu guard'lı servise devredilir (tek-kaynak; tckn/vkn dedup + reactivate).
    private clientService: ClientService,
    // FINAL R04 8-A: borçlu dışa aktarması (bayrak açıkken kapsam servisi zorunlu; yoksa 403)
    @Optional() private readonly caseViewScope?: CaseViewScopeService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** Called by ExportImportController.exportClientsExcel; actor comes from verified auth context. */
  async exportClientsToExcel(tenantId: string, filters?: { type?: string; search?: string }, actorUserId?: string): Promise<Buffer> {
    const clients = (await this.getClients(tenantId, filters, actorUserId)).map(presentGeneralClientExport);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Muvekkilller");
    sheet.columns = [
      { header: "Tur", key: "type", width: 12 },
      { header: "Ad", key: "name", width: 30 },
      { header: "TCKN", key: "identityNo", width: 15 },
      { header: "Telefon", key: "phone", width: 15 },
      { header: "Email", key: "email", width: 25 },
    ];
    sheet.getRow(1).font = { bold: true };
    const typeLabels: Record<string, string> = { PERSON: "Sahis", COMPANY: "Kurum", PUBLIC: "Kamu" };
    for (const client of clients) {
      sheet.addRow({
        type: typeLabels[client.type] || client.type,
        name: client.displayName || client.name || "",
        identityNo: client.effectiveIdentityNo || "",
        phone: client.phone || "",
        email: client.email || "",
      });
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /** Called by ExportImportController.exportClientsPdf; actor comes from verified auth context. */
  async exportClientsToPdf(tenantId: string, filters?: { type?: string; search?: string }, actorUserId?: string): Promise<Buffer> {
    const clients = (await this.getClients(tenantId, filters, actorUserId)).map(presentGeneralClientExport);
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const doc = new PDFDocument({ size: "A4", margin: 40 });
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // Başlık
      doc.fontSize(16).fillColor("#000").text("Muvekkil Listesi", { align: "center" });
      doc.moveDown(0.3);

      // Filtre + meta (oluşturulma tarihi, toplam)
      const subtitle = generalClientExportFilterSubtitle(filters);
      doc.fontSize(9).fillColor("#666");
      if (subtitle) doc.text(subtitle, { align: "center" });
      doc.text(
        `Olusturulma: ${formatDateTR(new Date())}  |  Toplam: ${clients.length} muvekkil`,
        { align: "center" }
      );
      doc.fillColor("#000").moveDown(0.8);

      if (clients.length === 0) {
        doc.fontSize(11).text("Kayit bulunamadi.", { align: "center" });
        doc.end();
        return;
      }

      // Her müvekkil için zengin blok
      clients.forEach((client: any, idx: number) => {
        const name = clientDisplayName(client);
        const typeLabel = formatClientTypeLabel(client.type);
        const identityNo = client.effectiveIdentityNo || "-";
        const phone = client.phone || "-";
        const email = client.email || "-";
        const address = buildShortAddress(client);
        const created = formatDateTR(client.createdAt);

        doc.fontSize(11).fillColor("#000").text(`${idx + 1}. ${name}  [${typeLabel}]`);
        doc.fontSize(9).fillColor("#333");
        doc.text(`TCKN/VKN: ${identityNo}     Tel: ${phone}     E-posta: ${email}`);
        if (address) doc.text(`Adres: ${address}`);
        doc.text(`Kayit: ${created}`);
        doc.fillColor("#000").moveDown(0.5);
      });

      doc.end();
    });
  }

  /** Called by ExportImportController.exportCasesExcel; actor comes from verified auth context. */
  async exportCasesToExcel(tenantId: string, filters?: { status?: string; clientId?: string; ids?: string[] }, actorUserId?: string): Promise<Buffer> {
    const cases = await this.getCases(tenantId, filters, actorUserId);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Takipler");
    sheet.columns = [
      { header: "Dosya No", key: "fileNumber", width: 15 },
      { header: "Muvekkil", key: "client", width: 25 },
      { header: "Durum", key: "status", width: 12 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const c of cases) {
      sheet.addRow({
        fileNumber: c.fileNumber,
        client: c.client?.name || "",
        status: c.caseStatus,
      });
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /** Called by ExportImportController.exportCasesPdf; actor comes from verified auth context. */
  async exportCasesToPdf(tenantId: string, filters?: { status?: string; clientId?: string; ids?: string[] }, actorUserId?: string): Promise<Buffer> {
    const cases = await this.getCases(tenantId, filters, actorUserId);
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const doc = new PDFDocument({ size: "A4", margin: 40 });
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      doc.fontSize(16).text("Takip Listesi", { align: "center" });
      doc.moveDown();
      doc.fontSize(10);
      for (const c of cases) {
        doc.text(c.fileNumber + " - " + (c.client?.name || "-"));
      }
      doc.end();
    });
  }

  async getClientImportTemplate(): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Muvekkilller");
    
    // Tüm müvekkil alanları
    sheet.columns = [
      // Temel
      { header: "Tur*", key: "type", width: 10 },
      // Şahıs bilgileri
      { header: "Ad", key: "firstName", width: 15 },
      { header: "Soyad", key: "lastName", width: 15 },
      { header: "TCKN", key: "tckn", width: 14 },
      { header: "Cinsiyet", key: "gender", width: 10 },
      { header: "Dogum Tarihi", key: "birthDate", width: 14 },
      { header: "Yabanci", key: "isForeigner", width: 10 },
      { header: "Uyruk", key: "nationality", width: 12 },
      // Kurum bilgileri
      { header: "Kurum Adi", key: "companyName", width: 25 },
      { header: "VKN", key: "vkn", width: 12 },
      { header: "Vergi Dairesi", key: "taxOffice", width: 18 },
      { header: "Kurum Turu", key: "companyType", width: 12 },
      { header: "MERSIS No", key: "mersisNo", width: 18 },
      { header: "Ticaret Sicil No", key: "ticaretSicilNo", width: 16 },
      { header: "Kurulus Tarihi", key: "foundingDate", width: 14 },
      // İletişim
      { header: "Telefon", key: "phone", width: 15 },
      { header: "E-posta", key: "email", width: 25 },
      // Adres
      { header: "Adres", key: "address", width: 35 },
      { header: "Il", key: "city", width: 15 },
      { header: "Ilce", key: "district", width: 15 },
      { header: "Posta Kodu", key: "postalCode", width: 12 },
      // Yetkiler
      { header: "Ahzu Kabza", key: "canCollect", width: 12 },
      { header: "Feragat", key: "canWaive", width: 10 },
      { header: "Sulh", key: "canSettle", width: 10 },
      { header: "Ibra", key: "canRelease", width: 10 },
      // Notlar
      { header: "Notlar", key: "notes", width: 30 },
    ];
    
    // Başlık satırı stili
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true };
    headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE0E0E0" } };
    
    // Örnek veriler
    sheet.addRow({
      type: "PERSON",
      firstName: "Ahmet",
      lastName: "Yilmaz",
      tckn: "12345678901",
      gender: "E",
      birthDate: "1985-05-15",
      phone: "05321234567",
      email: "ahmet@email.com",
      address: "Ataturk Cad. No:10",
      city: "Istanbul",
      district: "Kadikoy",
      canCollect: "EVET",
      canWaive: "HAYIR",
      canSettle: "HAYIR",
      canRelease: "HAYIR",
    });
    
    sheet.addRow({
      type: "COMPANY",
      companyName: "ABC Ticaret Ltd. Sti.",
      vkn: "1234567890",
      taxOffice: "Kadikoy",
      companyType: "Limited",
      phone: "02161234567",
      email: "info@abc.com",
      address: "Sanayi Mah. 123 Sok. No:5",
      city: "Istanbul",
      district: "Atasehir",
      canCollect: "EVET",
    });
    
    sheet.addRow({
      type: "PUBLIC",
      companyName: "Belediye Baskanligi",
      vkn: "9876543210",
      taxOffice: "Merkez",
      phone: "03121234567",
      city: "Ankara",
    });
    
    // Açıklama satırı ekle
    const infoSheet = workbook.addWorksheet("Aciklama");
    infoSheet.columns = [{ header: "Alan", width: 20 }, { header: "Aciklama", width: 50 }];
    infoSheet.getRow(1).font = { bold: true };
    infoSheet.addRow(["Tur*", "PERSON (Sahis), COMPANY (Kurum), PUBLIC (Kamu) - Zorunlu"]);
    infoSheet.addRow(["Ad/Soyad", "Sahis icin zorunlu"]);
    infoSheet.addRow(["TCKN", "11 haneli TC Kimlik No (Sahis icin)"]);
    infoSheet.addRow(["Kurum Adi", "Kurum/Kamu icin zorunlu"]);
    infoSheet.addRow(["VKN", "10 haneli Vergi Kimlik No (Kurum/Kamu icin)"]);
    infoSheet.addRow(["Cinsiyet", "E (Erkek) veya K (Kadin)"]);
    infoSheet.addRow(["Tarihler", "YYYY-AA-GG formatinda (ornek: 1985-05-15)"]);
    infoSheet.addRow(["Yetkiler", "EVET veya HAYIR (bos = HAYIR, Ahzu Kabza icin bos = EVET)"]);
    infoSheet.addRow(["Yabanci", "EVET veya HAYIR"]);
    
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /**
   * OWN-13 I02-R1: `actor` ZORUNLU. Excel içe aktarımı kullanıcı tetiklemeli bir CLIENT
   * mutasyonudur; D01 yetkisi (VIEWER DENY) satır bazında `ClientService.create` içinde
   * uygulanır. Yetkisiz aktörde her satır hata olarak raporlanır, hiçbir kayıt yazılmaz.
   */
  async importClientsFromExcel(
    tenantId: string,
    fileBuffer: Buffer,
    actor: ClientMutationActorContext,
  ): Promise<{ success: number; errors: { row: number; message: string }[]; skipped: { row: number; message: string }[] }> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(fileBuffer as unknown as ArrayBuffer);
    const sheet = workbook.worksheets[0];
    if (!sheet) throw new Error("Sayfa bulunamadi");
    const errors: { row: number; message: string }[] = [];
    let success = 0;
    // CL-R04: mükerrer kimlik satırları (yazılmadı; hata değil) — yeniden içe aktarma başarı sayısını şişirmez.
    const skipped: { row: number; message: string }[] = [];

    // Yardımcı fonksiyonlar
    const getCellValue = (row: ExcelJS.Row, col: number): string | null => {
      const val = row.getCell(col).value;
      if (val === null || val === undefined) return null;
      return String(val).trim() || null;
    };
    
    // Tarih hücresi Date gelir; metin YYYY-AA-GG olmalıdır (bilgi sayfasında yazar), değilse satır hata olarak bildirilir.
    const parseDate = (row: ExcelJS.Row, col: number, label: string): Date | null => {
      const val = row.getCell(col).value;
      return dayInput(val instanceof Date ? val : getCellValue(row, col), label) ?? null;
    };
    
    const parseBoolean = (val: string | null, defaultVal: boolean = false): boolean => {
      if (!val) return defaultVal;
      const upper = val.toUpperCase();
      return upper === "EVET" || upper === "TRUE" || upper === "1" || upper === "E";
    };
    
    for (let i = 2; i <= sheet.rowCount; i++) {
      const row = sheet.getRow(i);
      const type = getCellValue(row, 1)?.toUpperCase();
      if (!type || !["PERSON", "COMPANY", "PUBLIC"].includes(type)) continue;
      
      try {
        const data: any = {
          tenantId,
          type,
          // Şahıs bilgileri
          firstName: getCellValue(row, 2),
          lastName: getCellValue(row, 3),
          tckn: getCellValue(row, 4),
          gender: getCellValue(row, 5),
          birthDate: parseDate(row, 6, "Doğum tarihi"),
          isForeigner: parseBoolean(getCellValue(row, 7)),
          nationality: getCellValue(row, 8),
          // Kurum bilgileri
          companyName: getCellValue(row, 9),
          vkn: getCellValue(row, 10),
          taxOffice: getCellValue(row, 11),
          companyType: getCellValue(row, 12),
          mersisNo: getCellValue(row, 13),
          ticaretSicilNo: getCellValue(row, 14),
          foundingDate: parseDate(row, 15, "Kuruluş tarihi"),
          // İletişim
          phone: getCellValue(row, 16),
          email: getCellValue(row, 17),
          // Adres
          address: getCellValue(row, 18),
          city: getCellValue(row, 19),
          district: getCellValue(row, 20),
          postalCode: getCellValue(row, 21),
          // Yetkiler
          canCollect: parseBoolean(getCellValue(row, 22), true), // Varsayılan: true
          canWaive: parseBoolean(getCellValue(row, 23)),
          canSettle: parseBoolean(getCellValue(row, 24)),
          canRelease: parseBoolean(getCellValue(row, 25)),
          // Notlar
          notes: getCellValue(row, 26),
        };
        
        // Validasyon ve displayName
        if (type === "PERSON") {
          if (!data.firstName || !data.lastName) {
            errors.push({ row: i, message: "Ad ve Soyad zorunlu" });
            continue;
          }
          data.displayName = `${data.firstName} ${data.lastName}`;
          data.name = data.displayName;
          data.identityNo = data.tckn;
        } else {
          if (!data.companyName) {
            errors.push({ row: i, message: "Kurum Adi zorunlu" });
            continue;
          }
          data.displayName = data.companyName;
          data.name = data.companyName;
          data.identityNo = data.vkn;
        }
        
        // RFA-017: düz prisma.client.create YERİNE guard'lı ClientService.create.
        // tckn/vkn eşleşmesi → re-import duplicate üretmez. CL-R04 (owner 2026-10-29/30): kapsam dışı ya da pasif
        // mükerrer kayıt 409 döner → satır "atlandı" (skipped) sayılır, hata DEĞİL; kapsam içi aktif eşleşme
        // `_existingReturned` ile döner (maskeli). Create üzerinden reaktivasyon YOK.
        // displayName/name/identityNo'yu ClientService kendi hesaplar; tenant izolasyonu korunur.
        // P0.6: import actor — audit attribution (AuditLog.userId null kalmasın).
        // OWN-13 I02-R1: toplu içe aktarım da bir CLIENT mutasyonudur ve kullanıcı tarafından
        // tetiklenir → D01 yetkisi zorunlu. Eskiden `actorUserId` yoksa `undefined` geçilip
        // kapı atlanıyordu; artık actor bağlamı ZORUNLU ve eksik/rolsüz aktör fail-closed
        // reddedilir (satır bazında hata olarak raporlanır, sessizce yazılmaz).
        const created: any = await this.clientService.create(tenantId, data, actor);
        if (created?._existingReturned) skipped.push({ row: i, message: "Zaten kayıtlı (kapsam içi mevcut kart) — yazılmadı" });
        else success++;
      } catch (e: any) {
        const code = e instanceof ConflictException ? (e.getResponse() as any)?.code : undefined;
        if (code === "DUPLICATE_IDENTITY" || code === "DUPLICATE_IDENTITY_INACTIVE") {
          skipped.push({ row: i, message: "Zaten kayıtlı — yazılmadı" });
          continue;
        }
        errors.push({ row: i, message: e.message || "Hata" });
      }
    }
    return { success, errors, skipped };
  }

  // ==================== BORÇLU EXPORT (PR-D5-e) ====================

  async exportDebtorsToExcel(tenantId: string, filters?: DebtorExportFilters, actorUserId?: string): Promise<Buffer> {
    const debtors = await this.getDebtorsForExport(tenantId, filters, actorUserId, "XLSX");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Borclular");
    sheet.columns = [
      { header: "Ad / Unvan", key: "name", width: 30 },
      { header: "Tur", key: "type", width: 12 },
      { header: "Kimlik / VKN / DETSIS", key: "identityNo", width: 20 },
      { header: "Telefon", key: "phone", width: 15 },
      { header: "E-posta", key: "email", width: 25 },
      { header: "Risk", key: "risk", width: 10 },
      { header: "Sehir", key: "city", width: 15 },
      { header: "Adres Sayisi", key: "addressCount", width: 12 },
      { header: "Eksik Bilgi", key: "missingCount", width: 12 },
      { header: "Olusturma", key: "createdAt", width: 18 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const d of debtors) {
      sheet.addRow({
        name: d.name || "",
        type: DEBTOR_TYPE_LABELS[d.type] || d.type,
        identityNo: d.identityNo || "",
        phone: d.phone || "",
        email: d.email || "",
        risk: d.riskLevel ? DEBTOR_RISK_LABELS[d.riskLevel] || d.riskLevel : "",
        city: debtorCity(d),
        addressCount: d.debtorAddresses?.length || 0,
        missingCount: computeDebtorMissingFields(d).length,
        createdAt: formatDateTR(d.createdAt),
      });
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async exportDebtorsToPdf(tenantId: string, filters?: DebtorExportFilters, actorUserId?: string): Promise<Buffer> {
    const debtors = await this.getDebtorsForExport(tenantId, filters, actorUserId, "PDF");
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const doc = new PDFDocument({ size: "A4", margin: 40 });
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      doc.fontSize(16).fillColor("#000").text("Borclu Listesi", { align: "center" });
      doc.moveDown(0.3);
      doc.fontSize(9).fillColor("#666");
      doc.text(`Olusturulma: ${formatDateTR(new Date())}  |  Toplam: ${debtors.length} borclu`, { align: "center" });
      doc.fillColor("#000").moveDown(0.8);

      if (debtors.length === 0) {
        doc.fontSize(11).text("Kayit bulunamadi.", { align: "center" });
        doc.end();
        return;
      }

      debtors.forEach((d: any, idx: number) => {
        const typeLabel = DEBTOR_TYPE_LABELS[d.type] || d.type;
        const risk = d.riskLevel ? DEBTOR_RISK_LABELS[d.riskLevel] || d.riskLevel : "-";
        const missing = computeDebtorMissingFields(d).length;
        doc.fontSize(11).fillColor("#000").text(`${idx + 1}. ${d.name || "-"}  [${typeLabel}]`);
        doc.fontSize(9).fillColor("#333");
        doc.text(`Kimlik: ${d.identityNo || "-"}     Tel: ${d.phone || "-"}     E-posta: ${d.email || "-"}`);
        doc.text(`Risk: ${risk}     Sehir: ${debtorCity(d)}     Adres: ${d.debtorAddresses?.length || 0}     Eksik Bilgi: ${missing}`);
        doc.text(`Kayit: ${formatDateTR(d.createdAt)}`);
        doc.fillColor("#000").moveDown(0.5);
      });

      doc.end();
    });
  }

  /**
   * Borçlu export verisi: liste filtreleriyle (search/type/riskLevel/city/sort) UYUMLU, SAYFALAMA YOK. FINAL R04 8-A: satırlar listeyle aynı
   * dosya görünümü kapsamındadır; her aktarma denetim izine yazılır (süzgecin türü yazılır, aranan metin yazılmaz). İz yazılamazsa dosya verilmez.
   */
  private async getDebtorsForExport(tenantId: string, filters: DebtorExportFilters | undefined, actorUserId: string | undefined, format: "XLSX" | "PDF") {
    const visibleCase = await requireCaseViewScope(this.caseViewScope)?.caseRowFilter(tenantId, actorUserId);
    const where: any = { tenantId, ...(visibleCase ? { AND: [await debtorScopeWhere(this.prisma, tenantId, actorUserId, visibleCase)] } : {}) };
    const search = filters?.search?.trim();
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { identityNo: { contains: search } },
        { tckn: { contains: search } },
        { vkn: { contains: search } },
        { detsisNo: { contains: search } },
        { email: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
      ];
    }
    if (filters?.type && filters.type !== "ALL") where.type = filters.type;
    if (filters?.riskLevel && filters.riskLevel !== "ALL") where.riskLevel = filters.riskLevel;
    const city = filters?.city?.trim();
    if (city) refuseClosedSection(); // R06b S26
    if (city) where.debtorAddresses = { some: { city: { contains: city, mode: "insensitive" } } };

    const SORT_ALLOWLIST = ["name", "identityNo", "type", "createdAt", "updatedAt"];
    const validSort = SORT_ALLOWLIST.includes(filters?.sortBy || "");
    const sortField = validSort ? (filters!.sortBy as string) : "createdAt";
    const direction = validSort && filters?.sortOrder === "asc" ? "asc" : "desc";

    const rows = await this.prisma.debtor.findMany({
      where,
      include: { debtorAddresses: limited ? { select: { id: true } } : addressRows(true), estateHeirs: true }, // R06b S26: kısıtlı profilde yalnız adres sayısı
      orderBy: { [sortField]: direction },
    });
    await this.audit?.logInTransaction(this.prisma, {
      tenantId, action: "DEBTOR_EXPORT", entityType: "DEBTOR", userId: actorUserId,
      metadata: {
        format,
        rowCount: rows.length,
        filters: (["search", "type", "riskLevel", "city"] as const).filter((key) => filters?.[key]?.trim() && filters[key] !== "ALL"),
        caseViewScoped: !!visibleCase,
      },
    });
    return rows;
  }

  /** Callers: generic client XLSX/PDF exports only, never legal document readers. */
  private async getClients(tenantId: string, filters: { type?: string; search?: string } | undefined, actorUserId: string | undefined) {
    const scope = await genericExportCaseScope(this.prisma, tenantId, actorUserId);
    const where: any = { tenantId, isActive: true, caseClients: { some: { case: scope } } };
    if (filters?.type && filters.type !== "ALL") where.type = filters.type;
    // Arama: frontend export'ta search gönderiyordu ama uygulanmıyordu → çıktı arama kutusunu
    // yok sayıyordu. Artık hem Excel hem PDF export arama terimini dikkate alır.
    const search = filters?.search?.trim();
    if (search) {
      where.OR = [
        { displayName: { contains: search, mode: "insensitive" } },
        { firstName: { contains: search, mode: "insensitive" } },
        { lastName: { contains: search, mode: "insensitive" } },
        { companyName: { contains: search, mode: "insensitive" } },
        { tckn: { contains: search } },
        { vkn: { contains: search } },
        { phone: { contains: search } },
        { email: { contains: search, mode: "insensitive" } },
      ];
    }
    // C2-I08 E2: adres artık kanonik resolver'dan — I01/I03 sözleşmesiyle yüklenir.
    return this.prisma.client.findMany({
      where,
      select: {
        type: true, name: true, displayName: true, companyName: true, firstName: true, lastName: true,
        tckn: true, vkn: true, identityNo: true, phone: true, email: true,
        city: true, district: true, createdAt: true,
        addresses: { where: { isCurrent: true }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], select: { city: true, district: true, isPrimary: true } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /** Callers: generic case XLSX/PDF exports only. Canonical party names, no raw party records. */
  private async getCases(tenantId: string, filters: { status?: string; clientId?: string; ids?: string[] } | undefined, actorUserId: string | undefined) {
    const scope = await genericExportCaseScope(this.prisma, tenantId, actorUserId);
    const where: any = { tenantId, AND: [scope] };
    if (filters?.status) where.caseStatus = filters.status;
    if (filters?.clientId) where.caseClients = { some: { clientId: filters.clientId, client: { tenantId, isActive: true } } };
    if (filters?.ids && filters.ids.length > 0) where.id = { in: filters.ids };
    const cases = await this.prisma.case.findMany({
      where,
      select: {
        fileNumber: true, caseStatus: true,
        caseClients: { where: { client: { tenantId, isActive: true } }, select: { client: { select: { name: true } } }, orderBy: { id: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return cases.map(row => ({ ...row, client: { name: genericExportClientNames(row.caseClients) } }));
  }
}
