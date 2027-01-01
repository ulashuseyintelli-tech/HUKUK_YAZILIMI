import { Injectable } from "@nestjs/common";
import { TDocumentDefinitions, Content } from "pdfmake/interfaces";
import { isSpecialPaymentOrderPath, PAYMENT_ORDER_FORM_NUMBERS, paymentOrderNotice, SPECIAL_PATH_TITLES, type PaymentOrderPath } from "../template-engine/payment-order-notice";
import { BLANK_EXECUTION_NUMBER, executionOfficeAccount, hasVisibleText } from "../template-engine/document-party";
import { formatLawyerTitled } from "../template-engine/template-case-classification";
import { letterParts, letterText, RECEIVABLE_SEIZURE_LETTER, SALE_REQUEST_LETTER, SEIZURE_LETTERS, type FeeParts, type SaleAssetKind, type SeizureTarget } from "../template-engine/enforcement-letter-texts";
import { garnishedRights, GARNISHMENT_LETTERS, garnishmentNotice, garnishmentStatute, salarySeizureNoticeText, type GarnishmentNoticeStage } from "../template-engine/official-notice-texts";

export interface DocumentParty {
  name: string;
  identityNo?: string;
  address?: string;
}

export interface DocumentData {
  /** Büro dosya numarası; belgeye basılmaz. */
  fileNumber: string;
  /** İcra dosya numarası; yoksa belgede boş yer bırakılır. */
  executionFileNumber?: string;
  executionOffice?: string;
  // İcra Dairesi Detay Bilgileri
  executionOfficeDetails?: {
    name: string;
    uyapCode?: string;
    taxNumber?: string;
    bankName?: string;
    branchName?: string;
    iban?: string;
  };
  creditor: {
    name: string;
    identityNo?: string;
    address?: string;
  };
  /** Y-60: alacaklı numarası maskeli yazıldıysa nedeni. */
  identityNotice?: string;
  /** Tek borçluya ilişkin belgenin borçlusu. */
  debtor: DocumentParty;
  /** Ödeme emrinde bütün alacaklılar ve borçlular; verilmezse yukarıdakiler basılır. */
  creditors?: DocumentParty[];
  debtors?: DocumentParty[];
  lawyer?: {
    name: string;
    barNumber?: string;
  };
  /** 89 ihbarnamelerinde adresleriyle yazılan alacaklı vekilleri ve (kayıtlıysa) borçlu vekili (Yönetmelik m. 42/2). */
  lawyers?: DocumentParty[];
  debtorLawyer?: DocumentParty;
  amounts: {
    principal: number;
    interest?: number;
    expenses?: number;
    /** `expenses` içindeki gider ve öteki alacak (çek tazminatı, cezai şart, vergi). */
    feeParts?: FeeParts;
    total: number;
    /** Tutarın kapsamı ("faiz ve giderler dahil"); yalnız belge üretilirken dolar. */
    scope?: string;
    /** Dosya para birimi; tutarlar bu para birimiyle basılır. */
    currency: string;
    /** Dövizli talepte Türk Lirası karşılığı, kur ve talep biçimi satırları. */
    fxLines?: string[];
  };
  /** Önizlemede: bu tutarlarla belge üretilmez, nedeni (kayıtlı bir alacak tutara girmiyor). */
  amountsWarning?: string;
  dates: {
    created: Date;
    dueDate?: Date;
  };
  formType?: string;
  notes?: string;
}

/** 89 ihbarnamelerinde bölüm arası: taraf adresleriyle de tek sayfaya sığsın diye dar tutulur. */
const NOTICE_GAP: Content = { text: "\n", fontSize: 5 };

@Injectable()
export class TemplateService {
  // Ödeme Emri şablonu
  getPaymentOrderTemplate(data: DocumentData, path: PaymentOrderPath = 'ILAMSIZ', demand = '', pledgeLines: readonly string[] = [], heirs: ReadonlyArray<{ name: string; address: string }> = []): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: "ÖDEME EMRİ", style: "title", alignment: "center" },
        ...(isSpecialPaymentOrderPath(path) ? [{ text: `${SPECIAL_PATH_TITLES[path]} (Örnek No: ${PAYMENT_ORDER_FORM_NUMBERS[path]})`, alignment: "center" as const }] : []),
        { text: "\n\n" },

        // Alacaklı bilgileri
        { text: "ALACAKLI:", style: "label" },
        {
          table: {
            widths: ["30%", "70%"],
            body: [
              ...(data.creditors ?? [data.creditor]).flatMap((party) => [
                ["Ad Soyad / Unvan:", party.name],
                ["TC/Vergi No:", party.identityNo || "-"],
                ["Adres:", party.address || "-"],
              ]),
            ],
          },
          layout: "noBorders",
        },
        ...(data.identityNotice ? [{ text: data.identityNotice, color: "#C00000" }] : []),
        { text: "\n" },

        // Borçlu bilgileri
        { text: "BORÇLU:", style: "label" },
        {
          table: {
            widths: ["30%", "70%"],
            body: [
              ...(data.debtors ?? [data.debtor]).flatMap((party) => [
                ["Ad Soyad / Unvan:", party.name],
                ["TC/Vergi No:", party.identityNo || "-"],
                ["Adres:", party.address || "-"],
              ]),
            ],
          },
          layout: "noBorders",
        },
        ...(heirs.length > 0 ? [
          { text: "\n" },
          { text: "MİRASÇILAR:", style: "label" }, // takip terekeye karşı (İİK m. 60/1, m. 58/2-2)
          { table: { widths: ["30%", "70%"], body: heirs.flatMap(({ name, address }) => [["Ad Soyad:", name], ["Adres:", address]]) }, layout: "noBorders" },
        ] : []),
        { text: "\n" },

        // Alacak bilgileri
        { text: "ALACAK BİLGİLERİ:", style: "label" },
        {
          table: {
            widths: ["50%", "50%"],
            body: [
              ["Asıl Alacak:", this.formatCurrency(data.amounts.principal, data.amounts.currency)],
              ["İşlemiş Faiz:", this.formatCurrency(data.amounts.interest || 0, data.amounts.currency)],
              ...this.expenseRows(data.amounts),
              [
                { text: "TOPLAM:", bold: true },
                { text: this.formatCurrency(data.amounts.total, data.amounts.currency), bold: true },
              ],
            ],
          },
        },
        ...(data.amounts.fxLines ?? []).map((text) => ({ text })),
        ...(demand ? [{ text: "\n" }, { text: demand }] : []),
        ...(pledgeLines.length > 0 ? [{ text: "REHİN BİLGİSİ:", style: "label" }, ...pledgeLines.map((text) => ({ text }))] : []),
        { text: "\n\n" },

        // İhtar, daire hesabı ve imza tek parçadır: imza yeri son sayfaya metinsiz düşmez
        {
          unbreakable: true,
          stack: [
            { text: paymentOrderNotice(path).map((part) => ({ ...part })), style: "warning" },
            { text: "\n\n" },
            { text: "\n" },
            ...this.officeAccountContent(data),
            { text: "\n\n" },
            { columns: [{ text: "" }, { text: ["İcra Müdürü\n\n\n", "İmza - Mühür"], alignment: "center" }] },
          ],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
        warning: { fontSize: 10, italics: true, margin: [0, 10, 0, 10] },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  /** Gider olmayan yan alacak masraf diye yazılmaz; ayrım bilinmiyor ya da toplamı tutmuyorsa tutar "Masraf ve yan alacaklar" adıyla bir satırdır. */
  /// <remarks>Çağrıldığı yerler: getPaymentOrderTemplate().</remarks>
  private expenseRows({ expenses = 0, feeParts, currency }: DocumentData["amounts"]): string[][] {
    if (feeParts && Math.abs(feeParts.costs + feeParts.others - expenses) >= 0.01) return [["Masraf ve yan alacaklar:", this.formatCurrency(expenses, currency)]];
    if (!feeParts || feeParts.others < 0.01) return [["Masraflar:", this.formatCurrency(expenses, currency)]];
    return [...(feeParts.costs >= 0.01 ? [["Masraflar:", this.formatCurrency(feeParts.costs, currency)]] : []), ["Diğer alacaklar:", this.formatCurrency(feeParts.others, currency)]];
  }

  /** Paranın yatırılacağı icra dairesi hesabı; kayıtta yoksa yeri görünür biçimde boş kalır. */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - getPaymentOrderTemplate(), getSeizureNoticeTemplate(), getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template()
  /// </remarks>
  private officeAccountContent(data: DocumentData): Content[] {
    const { bank, iban } = executionOfficeAccount(data.executionOfficeDetails);
    const taxNumber = data.executionOfficeDetails?.taxNumber;
    return [
      { text: "İCRA DAİRESİ HESAP BİLGİLERİ:", style: "label" },
      { table: { widths: ["30%", "70%"], body: [["Banka:", bank], ["IBAN:", iban], ...(taxNumber ? [["Vergi No:", taxNumber]] : [])] }, layout: "noBorders" },
    ];
  }

  // Haciz Müzekkeresi şablonu
  getSeizureNoticeTemplate(
    data: DocumentData,
    targetType: string,
    targetDetails: any
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    let recipientText = "";
    switch (targetType) {
      case "BANK":
        recipientText = targetDetails.bankName;
        break;
      case "VEHICLE":
        recipientText = "TRAFİK TESCİL ŞUBE MÜDÜRLÜĞÜ";
        break;
      case "PROPERTY":
        recipientText = "TAPU MÜDÜRLÜĞÜ";
        break;
      case "SALARY":
        recipientText = targetDetails.employer;
        break;
    }
    const letter = SEIZURE_LETTERS[targetType as SeizureTarget]; // hedef türü DocumentService'te doğrulanır
    const values = {
      alacaklı: data.creditor.name,
      borçlu: data.debtor.name,
      ...this.amountValues(data),
      "alacaklı adresi": this.creditorAddresses(data),
      araç: String(targetDetails.plate),
      taşınmaz: hasVisibleText(targetDetails.description) ? `${targetDetails.description.trim()} taşınmaz` : "taşınmaz",
    };

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: letter.title, style: "title", alignment: "center" },
        { text: "\n\n" },

        { text: `Sayın: ${recipientText}`, style: "label" },
        { text: "\n" },

        { text: letterText(letter.intro, values) },
        { text: "\n" },

        { text: letterText(letter.request, values) },
        ...("address" in letter ? [{ text: "\n" }, { text: letterText(letter.address, values) }] : []),
        ...(targetType === "SALARY" ? [{ text: "\n" }, { text: salarySeizureNoticeText() }] : []),
        { text: "\n\n" },

        // Borçlu bilgileri
        { text: "BORÇLU BİLGİLERİ:", style: "label" },
        {
          table: {
            widths: ["30%", "70%"],
            body: [
              ["Ad Soyad / Unvan:", data.debtor.name],
              ...(data.debtor.identityNo ? [["TC/Vergi No:", data.debtor.identityNo]] : []),
            ],
          },
          layout: "noBorders",
        },
        { text: "\n\n" },

        // Daire hesabı ve imza tek parçadır: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
          ...this.officeAccountContent(data),
          { text: "\n\n" },
          {
          columns: [
            { text: "" },
            {
              text: ["İcra Müdürü\n\n\n", "İmza - Mühür"],
              alignment: "center",
            },
          ],
          }],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // Satış Talebi şablonu
  getSaleRequestTemplate(data: DocumentData, assetDetails: { items: string[]; assetKind: SaleAssetKind; expensesPaid?: boolean }): TDocumentDefinitions {
    const vehicle = assetDetails.assetKind === "ARAC";
    const expenses = vehicle ? SALE_REQUEST_LETTER.vehicleExpenses : SALE_REQUEST_LETTER.expenses;
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: SALE_REQUEST_LETTER.title, style: "title", alignment: "center" },
        { text: "\n\n" },

        { text: letterText(vehicle ? SALE_REQUEST_LETTER.vehicleRequest : SALE_REQUEST_LETTER.request, { alacaklı: data.creditor.name, borçlu: data.debtor.name }) },
        ...(assetDetails.expensesPaid === true ? [{ text: "\n" }, { text: expenses }] : []),
        { text: "\n\n" },

        { text: "HACİZLİ MALLAR:", style: "label" },
        {
          ul: assetDetails.items.map((item: string) => item),
        },
        { text: "\n" },

        // Alacak miktarı, son cümle ve imza tek parçadır: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
          { text: "ALACAK MİKTARI:", style: "label" },
          { text: this.formatCurrency(data.amounts.total, data.amounts.currency) },
          { text: "\n\n" },
          { text: SALE_REQUEST_LETTER.closing, margin: [0, 20, 0, 0] },
          { text: "\n\n" },
          {
          columns: [
            { text: "" },
            {
              text: [
                `${formatLawyerTitled(data.lawyer?.name, " ") || "Alacaklı Vekili"}\n`,
                data.lawyer?.barNumber ? `Baro Sicil No: ${data.lawyer.barNumber}` : "",
              ],
              alignment: "center",
            },
          ],
          }],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  /** İhbarnamenin ihtarı ve muhataba bildirilen kanun fıkraları (tek kaynak: official-notice-texts). */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - TemplateService.getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template()
  /// </remarks>
  private garnishmentNoticeContent(stage: GarnishmentNoticeStage): Content[] {
    const { title, paragraphs } = garnishmentStatute(stage);
    return [
      { text: garnishmentNotice(stage).map((part) => ({ ...part })) },
      NOTICE_GAP,
      { text: title, bold: true, fontSize: 8 },
      ...paragraphs.map((text): Content => ({ text, fontSize: 8, margin: [0, 2, 0, 0] })),
      NOTICE_GAP,
    ];
  }

  // 89/1 Haciz İhbarnamesi (Birinci Haciz İhbarnamesi)
  getIhbarname89_1Template(
    data: DocumentData,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    const letter = GARNISHMENT_LETTERS["89_1"];
    const values = { alacaklı: data.creditor.name, borçlu: data.debtor.name, ...this.amountValues(data), "hak ve alacak": garnishedRights(thirdPartyDetails.type) };

    return {
      pageMargins: [40, 28, 40, 28],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        NOTICE_GAP,
        { text: letter.title, style: "title", alignment: "center" },
        { text: letter.subtitle, style: "subtitle", alignment: "center" },
        NOTICE_GAP,

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        NOTICE_GAP,

        { text: letterParts(letter.intro, values) },
        NOTICE_GAP,

        { text: letterParts(letter.finding, values) },
        NOTICE_GAP,

        ...this.garnishmentNoticeContent("89_1"),

        // Taraf sayısı sınırsızdır: bölünmeyen bloğa girerse bir sayfayı aşan blok PDF'ten bütünüyle düşer
        ...this.noticePartiesContent(data),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [

            // İcra Dairesi Hesap Bilgileri
            ...this.officeAccountContent(data),
            NOTICE_GAP,

            // İmza
            {
              columns: [
                { text: "" },
                {
                  text: ["İcra Müdürü\n\n\n", "İmza - Mühür"],
                  alignment: "center",
                },
              ],
            },
          ],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        subtitle: { fontSize: 10, italics: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
        warning: { fontSize: 10, italics: true, color: "#8B0000" },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // 89/2 Haciz İhbarnamesi (İkinci Haciz İhbarnamesi)
  getIhbarname89_2Template(
    data: DocumentData,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      /** Birinci ihbarnamenin tebliğ günü (üçüncü kişi kaydından). */
      firstServedOn: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    const letter = GARNISHMENT_LETTERS["89_2"];
    const values = { alacaklı: data.creditor.name, borçlu: data.debtor.name, ...this.amountValues(data), gün: today, "hak ve alacak": garnishedRights(thirdPartyDetails.type), "birinci ihbarnamenin tebliğ tarihi": thirdPartyDetails.firstServedOn };

    return {
      pageMargins: [40, 28, 40, 28],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        NOTICE_GAP,
        { text: letter.title, style: "title", alignment: "center" },
        { text: letter.subtitle, style: "subtitle", alignment: "center" },
        NOTICE_GAP,

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        NOTICE_GAP,

        { text: letterParts(letter.intro, values) },
        NOTICE_GAP,

        ...this.garnishmentNoticeContent("89_2"),

        // Taraf sayısı sınırsızdır: bölünmeyen bloğa girerse bir sayfayı aşan blok PDF'ten bütünüyle düşer
        ...this.noticePartiesContent(data),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
            ...this.officeAccountContent(data),
            NOTICE_GAP,

            // İmza
            {
              columns: [
                { text: "" },
                {
                  text: ["İcra Müdürü\n\n\n", "İmza - Mühür"],
                  alignment: "center",
                },
              ],
            },
          ],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        subtitle: { fontSize: 10, italics: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
        warning: { fontSize: 10, italics: true },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // 89/3 Haciz İhbarnamesi (Üçüncü Haciz İhbarnamesi)
  getIhbarname89_3Template(
    data: DocumentData,
    thirdPartyDetails: {
      name: string;
      type: "BANKA" | "ISVEREN" | "KIRACI" | "DIGER";
      identityNo?: string;
      address?: string;
      /** İkinci ihbarnamenin tebliğ günü (üçüncü kişi kaydından). */
      secondServedOn: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    const letter = GARNISHMENT_LETTERS["89_3"];
    const values = { alacaklı: data.creditor.name, borçlu: data.debtor.name, ...this.amountValues(data), gün: today, "hak ve alacak": garnishedRights(thirdPartyDetails.type), "ikinci ihbarnamenin tebliğ tarihi": thirdPartyDetails.secondServedOn };

    return {
      pageMargins: [40, 28, 40, 28],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        NOTICE_GAP,
        { text: letter.title, style: "title", alignment: "center" },
        { text: letter.subtitle, style: "subtitle", alignment: "center" },
        NOTICE_GAP,

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        NOTICE_GAP,

        { text: letterParts(letter.intro, values) },
        NOTICE_GAP,

        ...this.garnishmentNoticeContent("89_3"),

        // Taraf sayısı sınırsızdır: bölünmeyen bloğa girerse bir sayfayı aşan blok PDF'ten bütünüyle düşer
        ...this.noticePartiesContent(data),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
            ...this.officeAccountContent(data),
            NOTICE_GAP,

            // İmza
            {
              columns: [
                { text: "" },
                {
                  text: ["İcra Müdürü\n\n\n", "İmza - Mühür"],
                  alignment: "center",
                },
              ],
            },
          ],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        subtitle: { fontSize: 10, italics: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
        warning: { fontSize: 10, italics: true },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // Alacak Haczi Talebi (Dosya Haczi)
  getAlacakHacziTalebiTemplate(
    data: DocumentData,
    externalCaseDetails: {
      externalOffice: string;
      externalCaseNo: string;
      counterpartyName: string;
      claimAmount: number;
      claimCurrency?: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR", { timeZone: 'Europe/Istanbul' });

    const values = {
      alacaklı: data.creditor.name,
      borçlu: data.debtor.name,
      ...this.amountValues(data),
      "öteki icra dairesi": externalCaseDetails.externalOffice,
      "öteki dosya no": externalCaseDetails.externalCaseNo,
      "karşı borçlu": externalCaseDetails.counterpartyName,
      "öteki dosyadaki alacak": this.formatCurrency(externalCaseDetails.claimAmount, externalCaseDetails.claimCurrency),
    };

    // Alacaklı satırı uzun olabilir (çok alacaklı): bölünmeyen kapanışa girmesin diye ayrı tablodadır
    const ownCreditors: Content[] = [
      { text: "BİZİM DOSYA BİLGİLERİ:", style: "label" },
      { table: { widths: ["35%", "65%"], body: [["Alacaklı:", data.creditor.name]] } },
    ];
    const ownDebt: Content[] = [
      {
        table: {
          widths: ["35%", "65%"],
          body: [
            ["Borçlu:", data.debtor.name],
            ["Takip Tutarı:", this.formatCurrency(data.amounts.total, data.amounts.currency)],
          ],
        },
      },
      { text: "\n\n" },
    ];
    // İcra dairesinin hesabı kayıtlıysa belgenin son bilgi bölümüdür
    const officeAccount: Content[] = data.executionOfficeDetails?.iban ? [
      { text: "PARANIN GÖNDERİLECEĞİ HESAP:", style: "label" },
      {
        table: {
          widths: ["30%", "70%"],
          body: [
            ["İcra Dairesi:", data.executionOffice || "-"],
            ["Dosya No:", data.executionFileNumber || BLANK_EXECUTION_NUMBER],
            ...(data.executionOfficeDetails.bankName ? [["Banka:", `${data.executionOfficeDetails.bankName}${data.executionOfficeDetails.branchName ? ` - ${data.executionOfficeDetails.branchName}` : ''}`]] : []),
            ...(data.executionOfficeDetails.iban ? [["IBAN:", data.executionOfficeDetails.iban]] : []),
          ],
        },
        layout: "noBorders",
      },
    ] : [];

    return {
      // Bölüm başlığı sayfanın son satırı olmaz. Başlık ile tablo bölünmez blok yapılmaz: bir sayfayı aşan blok PDF'ten düşer
      pageBreakBefore: (node, followingNodesOnPage) => node.style === "label" && followingNodesOnPage.length === 0,
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: RECEIVABLE_SEIZURE_LETTER.title, style: "title", alignment: "center" },
        { text: RECEIVABLE_SEIZURE_LETTER.subtitle, style: "subtitle", alignment: "center" },
        { text: "\n\n" },

        { text: letterParts(RECEIVABLE_SEIZURE_LETTER.finding, values) },
        { text: "\n\n" },

        { text: letterParts(RECEIVABLE_SEIZURE_LETTER.request, values) },
        { text: "\n\n" },

        // Haciz Konulacak Dosya Bilgileri; başlık ayrı kalırsa pageBreakBefore onu tablosunun sayfasına taşır
        { text: "HACİZ KONULACAK DOSYA BİLGİLERİ:", style: "label" },
        {
          table: {
            widths: ["35%", "65%"],
            body: [
              ["İcra Dairesi:", externalCaseDetails.externalOffice],
              ["Dosya No:", externalCaseDetails.externalCaseNo],
              ["Borçlumuzun Sıfatı:", "ALACAKLI"],
              ["Karşı Borçlu:", externalCaseDetails.counterpartyName],
              ["Alacak Tutarı:", this.formatCurrency(externalCaseDetails.claimAmount, externalCaseDetails.claimCurrency)],
            ],
          },
        },
        { text: "\n" },

        ...ownCreditors,
        ...(officeAccount.length > 0 ? ownDebt : []),

        // Son bilgi bölümü, son cümle ve imza tek parçadır: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
          ...(officeAccount.length > 0 ? officeAccount : ownDebt),
          { text: "\n\n" },
          { text: RECEIVABLE_SEIZURE_LETTER.closing, margin: [0, 10, 0, 0] },
          { text: "\n\n" },
          {
          columns: [
            { text: "" },
            {
              text: [
                `${formatLawyerTitled(data.lawyer?.name, " ") || "Alacaklı Vekili"}\n`,
                data.lawyer?.barNumber ? `Baro Sicil No: ${data.lawyer.barNumber}` : "",
              ],
              alignment: "center",
            },
          ],
          }],
        },
      ],
      styles: {
        header: { fontSize: 14, bold: true, margin: [0, 0, 0, 5] },
        subheader: { fontSize: 12, bold: true },
        title: { fontSize: 16, bold: true },
        subtitle: { fontSize: 10, italics: true },
        label: { fontSize: 11, bold: true, margin: [0, 10, 0, 5] },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  /** Metne yazılan borç tutarı ve kapsamı. */
  /// <remarks>Çağrıldığı yerler: getSeizureNoticeTemplate(), getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template(), getAlacakHacziTalebiTemplate().</remarks>
  private amountValues({ amounts }: DocumentData): Record<string, string> {
    return { tutar: this.formatCurrency(amounts.total, amounts.currency), ...(amounts.scope ? { kapsam: amounts.scope } : {}) };
  }

  /** Alacaklının tebliğe yarar adresi; birden çok alacaklıda her adres kendi adıyla. */
  /// <remarks>Çağrıldığı yerler: getSeizureNoticeTemplate() (taşınmaz haczi, İİK m. 91/1).</remarks>
  private creditorAddresses(data: DocumentData): string {
    const creditors = data.creditors ?? [data.creditor];
    return creditors.length === 1 ? creditors[0].address ?? "" : creditors.map(({ name, address }) => `${name}: ${address}`).join("; ");
  }

  /** İhbarnamede alacaklının, borçlunun ve vekillerinin adı ile adresi (Yönetmelik m. 42/2, 43, 44). */
  /// <remarks>Çağrıldığı yerler: getIhbarname89_1Template(), getIhbarname89_2Template(), getIhbarname89_3Template().</remarks>
  private noticePartiesContent(data: DocumentData): Content[] {
    const line = ({ name, identityNo, address }: DocumentParty) => [name, identityNo ? `TC/Vergi No: ${identityNo}` : "", address ? `Adres: ${address}` : ""].filter(Boolean).join(", ");
    const rows = [
      ...(data.creditors ?? [data.creditor]).map(({ name, address }) => ["Alacaklı:", line({ name, address })]), // alacaklının numarası bu belgede yazılmaz
      ...(data.lawyers ?? []).map((lawyer) => ["Alacaklı vekili:", line(lawyer)]),
      ["Borçlu:", line(data.debtor)],
      ...(data.debtorLawyer ? [["Borçlu vekili:", line(data.debtorLawyer)]] : []),
    ];
    return [{ text: "TARAF BİLGİLERİ:", style: "label" }, { table: { widths: ["18%", "82%"], body: rows.map((cells) => cells.map((text) => ({ text, fontSize: 8 }))) }, layout: "noBorders" }]; // tek sayfaya sığsın diye küçük punto
  }

  private formatCurrency(amount: number, currency = "TRY"): string {
    return new Intl.NumberFormat("tr-TR", {
      style: "currency",
      currency,
    }).format(amount);
  }
}
