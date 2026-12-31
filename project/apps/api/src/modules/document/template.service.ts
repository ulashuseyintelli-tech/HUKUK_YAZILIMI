import { Injectable } from "@nestjs/common";
import { TDocumentDefinitions, Content } from "pdfmake/interfaces";
import { isSpecialPaymentOrderPath, PAYMENT_ORDER_FORM_NUMBERS, paymentOrderNotice, SPECIAL_PATH_TITLES, type PaymentOrderPath } from "../template-engine/payment-order-notice";
import { BLANK_EXECUTION_NUMBER } from "../template-engine/document-party";
import { garnishmentNotice, garnishmentStatute, type GarnishmentNoticeStage } from "../template-engine/official-notice-texts";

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
  amounts: {
    principal: number;
    interest?: number;
    expenses?: number;
    total: number;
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

@Injectable()
export class TemplateService {
  // Ödeme Emri şablonu
  getPaymentOrderTemplate(data: DocumentData, path: PaymentOrderPath = 'ILAMSIZ', demand = '', pledgeLines: readonly string[] = [], heirs: ReadonlyArray<{ name: string; address: string }> = []): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR");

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
              ["Masraflar:", this.formatCurrency(data.amounts.expenses || 0, data.amounts.currency)],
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
            ...(data.executionOfficeDetails?.iban ? [
              { text: "\n" },
              { text: "İCRA DAİRESİ HESAP BİLGİLERİ:", style: "label" },
              {
                table: {
                  widths: ["30%", "70%"],
                  body: [
                    ...(data.executionOfficeDetails.bankName ? [["Banka:", `${data.executionOfficeDetails.bankName}${data.executionOfficeDetails.branchName ? ` - ${data.executionOfficeDetails.branchName}` : ''}`]] : []),
                    ["IBAN:", data.executionOfficeDetails.iban],
                    ...(data.executionOfficeDetails.taxNumber ? [["Vergi No:", data.executionOfficeDetails.taxNumber]] : []),
                  ],
                },
                layout: "noBorders",
              },
            ] : []),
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

  // Haciz Müzekkeresi şablonu
  getSeizureNoticeTemplate(
    data: DocumentData,
    targetType: string,
    targetDetails: any
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR");

    let targetText = "";
    let recipientText = "";

    switch (targetType) {
      case "BANK":
        recipientText = targetDetails.bankName;
        targetText = `Borçlu ${data.debtor.name} adına bankanızda bulunan tüm hesaplara haciz konulması`;
        break;
      case "VEHICLE":
        recipientText = "TRAFİK TESCİL ŞUBE MÜDÜRLÜĞÜ";
        targetText = `Borçlu ${data.debtor.name} adına kayıtlı ${targetDetails.plate} üzerine haciz şerhi konulması`;
        break;
      case "PROPERTY":
        recipientText = "TAPU MÜDÜRLÜĞÜ";
        targetText = `Borçlu ${data.debtor.name} adına kayıtlı taşınmaz üzerine haciz şerhi konulması`;
        break;
      case "SALARY":
        recipientText = targetDetails.employer;
        targetText = `Borçlu ${data.debtor.name} adına ödenen maaşın 1/4'üne haciz konulması`;
        break;
    }

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: "HACİZ MÜZEKKERESİ", style: "title", alignment: "center" },
        { text: "\n\n" },

        { text: `Sayın: ${recipientText}`, style: "label" },
        { text: "\n" },

        {
          text: `Dairemizin yukarıda numarası yazılı dosyasından alacaklı ${data.creditor.name} tarafından borçlu ${data.debtor.name} aleyhine başlatılan icra takibinde;`,
        },
        { text: "\n" },

        {
          text: `Borçlunun ${this.formatCurrency(data.amounts.total, data.amounts.currency)} tutarındaki borcundan dolayı ${targetText} rica olunur.`,
        },
        { text: "\n\n" },

        // Borçlu bilgileri
        { text: "BORÇLU BİLGİLERİ:", style: "label" },
        {
          table: {
            widths: ["30%", "70%"],
            body: [
              ["Ad Soyad / Unvan:", data.debtor.name],
              ["TC/Vergi No:", data.debtor.identityNo || "-"],
            ],
          },
          layout: "noBorders",
        },
        { text: "\n\n" },

        // İcra Dairesi Hesap Bilgileri
        ...(data.executionOfficeDetails?.iban ? [
          { text: "\n" },
          { text: "İCRA DAİRESİ HESAP BİLGİLERİ:", style: "label" },
          {
            table: {
              widths: ["30%", "70%"],
              body: [
                ...(data.executionOfficeDetails.bankName ? [["Banka:", `${data.executionOfficeDetails.bankName}${data.executionOfficeDetails.branchName ? ` - ${data.executionOfficeDetails.branchName}` : ''}`]] : []),
                ...(data.executionOfficeDetails.iban ? [["IBAN:", data.executionOfficeDetails.iban]] : []),
                ...(data.executionOfficeDetails.taxNumber ? [["Vergi No:", data.executionOfficeDetails.taxNumber]] : []),
              ],
            },
            layout: "noBorders",
          },
        ] : []),
        { text: "\n\n" },

        // İmza (sayfa sonunda bölünmez)
        {
          unbreakable: true,
          stack: [{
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
  getSaleRequestTemplate(data: DocumentData, assetDetails: any): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR");

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: "SATIŞ TALEBİ", style: "title", alignment: "center" },
        { text: "\n\n" },

        {
          text: `Dairenizin yukarıda numarası yazılı dosyasından alacaklı vekili olarak, borçlu ${data.debtor.name} hakkında haczedilen ve aşağıda belirtilen malların satışını talep ediyorum.`,
        },
        { text: "\n\n" },

        { text: "HACİZLİ MALLAR:", style: "label" },
        {
          ul: assetDetails.items.map((item: string) => item),
        },
        { text: "\n" },

        { text: "ALACAK MİKTARI:", style: "label" },
        { text: this.formatCurrency(data.amounts.total, data.amounts.currency) },
        { text: "\n\n" },

        { text: "Gereğini saygılarımla arz ederim.", margin: [0, 20, 0, 0] },
        { text: "\n\n" },

        // İmza (sayfa sonunda bölünmez)
        {
          unbreakable: true,
          stack: [{
          columns: [
            { text: "" },
            {
              text: [
                `${data.lawyer?.name || "Alacaklı Vekili"}\n`,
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
      { text: "\n" },
      { text: title, bold: true, fontSize: 8 },
      ...paragraphs.map((text): Content => ({ text, fontSize: 8, margin: [0, 2, 0, 0] })),
      { text: "\n" },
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
    const today = new Date().toLocaleDateString("tr-TR");

    let relationText = "";
    switch (thirdPartyDetails.type) {
      case "BANKA":
        relationText = "nezdinde bulunan mevduat, hak ve alacakları";
        break;
      case "ISVEREN":
        relationText = "nezdinde bulunan maaş ve ücret alacakları";
        break;
      case "KIRACI":
        relationText = "nezdinde bulunan kira alacakları";
        break;
      default:
        relationText = "nezdinde bulunan hak ve alacakları";
    }

    return {
      pageMargins: [40, 40, 40, 40],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n" },
        { text: "BİRİNCİ HACİZ İHBARNAMESİ (89/1)", style: "title", alignment: "center" },
        { text: "(İİK m. 89/1)", style: "subtitle", alignment: "center" },
        { text: "\n" },

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        { text: "\n" },

        {
          text: [
            `Dairemizin yukarıda numarası yazılı dosyasından alacaklı `,
            { text: data.creditor.name, bold: true },
            ` tarafından borçlu `,
            { text: data.debtor.name, bold: true },
            ` aleyhine başlatılan icra takibinde;`,
          ],
        },
        { text: "\n" },

        {
          text: [
            `Borçlunun `,
            { text: this.formatCurrency(data.amounts.total, data.amounts.currency), bold: true },
            ` tutarındaki borcundan dolayı, borçlunun tarafınız ${relationText} üzerine haciz konulmuştur.`,
          ],
        },
        { text: "\n" },

        ...this.garnishmentNoticeContent("89_1"),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
            // Borçlu bilgileri
            { text: "BORÇLU BİLGİLERİ:", style: "label" },
            {
              table: {
                widths: ["30%", "70%"],
                body: [
                  ["Ad Soyad / Unvan:", data.debtor.name],
                  ["TC/Vergi No:", data.debtor.identityNo || "-"],
                ],
              },
              layout: "noBorders",
            },

            // İcra Dairesi Hesap Bilgileri
            ...(data.executionOfficeDetails?.iban ? [
              { text: "İCRA DAİRESİ HESAP BİLGİLERİ:", style: "label" },
              {
                table: {
                  widths: ["30%", "70%"],
                  body: [
                    ...(data.executionOfficeDetails.bankName ? [["Banka:", `${data.executionOfficeDetails.bankName}${data.executionOfficeDetails.branchName ? ` - ${data.executionOfficeDetails.branchName}` : ''}`]] : []),
                    ...(data.executionOfficeDetails.iban ? [["IBAN:", data.executionOfficeDetails.iban]] : []),
                  ],
                },
                layout: "noBorders",
              },
            ] as Content[] : []),
            { text: "\n" },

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
      firstIhbarnameDate: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR");

    return {
      pageMargins: [40, 40, 40, 40],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n" },
        { text: "İKİNCİ HACİZ İHBARNAMESİ (89/2)", style: "title", alignment: "center" },
        { text: "(İİK m. 89/2)", style: "subtitle", alignment: "center" },
        { text: "\n" },

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        { text: "\n" },

        {
          text: [
            `Dairemizin yukarıda numarası yazılı dosyasından tarafınıza `,
            { text: thirdPartyDetails.firstIhbarnameDate, bold: true },
            ` tarihli Birinci Haciz İhbarnamesi (89/1) gönderilmiştir.`,
          ],
        },
        { text: "\n" },

        ...this.garnishmentNoticeContent("89_2"),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
            // Borçlu bilgileri
            { text: "BORÇLU BİLGİLERİ:", style: "label" },
            {
              table: {
                widths: ["30%", "70%"],
                body: [
                  ["Ad Soyad / Unvan:", data.debtor.name],
                  ["TC/Vergi No:", data.debtor.identityNo || "-"],
                ],
              },
              layout: "noBorders",
            },
            { text: "\n" },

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
      firstIhbarnameDate: string;
      secondIhbarnameDate: string;
    }
  ): TDocumentDefinitions {
    const today = new Date().toLocaleDateString("tr-TR");

    return {
      pageMargins: [40, 40, 40, 40],
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n" },
        { text: "ÜÇÜNCÜ HACİZ İHBARNAMESİ (89/3)", style: "title", alignment: "center" },
        { text: "(İİK m. 89/3)", style: "subtitle", alignment: "center" },
        { text: "\n" },

        { text: `Sayın: ${thirdPartyDetails.name}`, style: "label" },
        { text: thirdPartyDetails.address || "", fontSize: 9 },
        { text: "\n" },

        {
          text: [
            `Dairemizin yukarıda numarası yazılı dosyasından tarafınıza `,
            { text: thirdPartyDetails.firstIhbarnameDate, bold: true },
            ` tarihli Birinci ve `,
            { text: thirdPartyDetails.secondIhbarnameDate, bold: true },
            ` tarihli İkinci Haciz İhbarnameleri gönderilmiştir.`,
          ],
        },
        { text: "\n" },

        ...this.garnishmentNoticeContent("89_3"),

        // Kapanış bölünmez: imza sonraki sayfaya tek başına düşmez
        {
          unbreakable: true,
          stack: [
            // Borçlu bilgileri
            { text: "BORÇLU BİLGİLERİ:", style: "label" },
            {
              table: {
                widths: ["30%", "70%"],
                body: [
                  ["Ad Soyad / Unvan:", data.debtor.name],
                  ["TC/Vergi No:", data.debtor.identityNo || "-"],
                  ["Talep Edilen Tutar:", this.formatCurrency(data.amounts.total, data.amounts.currency)],
                ],
              },
              layout: "noBorders",
            },
            { text: "\n" },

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
    const today = new Date().toLocaleDateString("tr-TR");

    return {
      content: [
        { text: "T.C.", style: "header", alignment: "center" },
        { text: data.executionOffice || "İCRA DAİRESİ", style: "header", alignment: "center" },
        { text: "\n" },
        { text: `Dosya No: ${data.executionFileNumber || BLANK_EXECUTION_NUMBER}`, style: "subheader" },
        { text: `Tarih: ${today}`, alignment: "right" },
        { text: "\n\n" },
        { text: "ALACAK HACZİ TALEBİ", style: "title", alignment: "center" },
        { text: "(Dosya Haczi - İİK m. 89)", style: "subtitle", alignment: "center" },
        { text: "\n\n" },

        { text: `Sayın: ${externalCaseDetails.externalOffice}`, style: "label" },
        { text: "\n" },

        {
          text: [
            `Dairemizin yukarıda numarası yazılı dosyasından alacaklı `,
            { text: data.creditor.name, bold: true },
            ` tarafından borçlu `,
            { text: data.debtor.name, bold: true },
            ` aleyhine başlatılan icra takibinde;`,
          ],
        },
        { text: "\n\n" },

        {
          text: [
            `Borçlumuz `,
            { text: data.debtor.name, bold: true },
            ` hakkında, dairenizin `,
            { text: externalCaseDetails.externalCaseNo, bold: true },
            ` sayılı dosyasında `,
            { text: "ALACAKLI", bold: true },
            ` sıfatıyla kayıtlı olduğu ve `,
            { text: externalCaseDetails.counterpartyName, bold: true },
            ` tarafından ödenecek `,
            { text: this.formatCurrency(externalCaseDetails.claimAmount, externalCaseDetails.claimCurrency), bold: true },
            ` tutarında alacağı bulunduğu tespit edilmiştir.`,
          ],
        },
        { text: "\n\n" },

        {
          text: [
            `Borçlumuzun `,
            { text: this.formatCurrency(data.amounts.total, data.amounts.currency), bold: true },
            ` tutarındaki borcundan dolayı, yukarıda belirtilen dosyadaki alacağı üzerine `,
            { text: "HACİZ KONULMASINI", bold: true },
            ` ve tahsil edilecek paranın dairemize gönderilmesini talep ederiz.`,
          ],
        },
        { text: "\n\n" },

        // Haciz Konulacak Dosya Bilgileri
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

        // Bizim Dosya Bilgileri
        { text: "BİZİM DOSYA BİLGİLERİ:", style: "label" },
        {
          table: {
            widths: ["35%", "65%"],
            body: [
              ["Alacaklı:", data.creditor.name],
              ["Borçlu:", data.debtor.name],
              ["Takip Tutarı:", this.formatCurrency(data.amounts.total, data.amounts.currency)],
            ],
          },
        },
        { text: "\n\n" },

        // İcra Dairesi Hesap Bilgileri
        ...(data.executionOfficeDetails?.iban ? [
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
        ] as Content[] : []),
        { text: "\n\n" },

        // Son cümle ve imza aynı sayfadadır
        {
          unbreakable: true,
          stack: [
          { text: "Gereğini saygılarımla arz ederim.", margin: [0, 10, 0, 0] },
          { text: "\n\n" },
          {
          columns: [
            { text: "" },
            {
              text: [
                `${data.lawyer?.name || "Alacaklı Vekili"}\n`,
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

  private formatCurrency(amount: number, currency = "TRY"): string {
    return new Intl.NumberFormat("tr-TR", {
      style: "currency",
      currency,
    }).format(amount);
  }
}
