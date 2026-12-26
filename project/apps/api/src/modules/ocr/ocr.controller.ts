import {
  Controller,
  Post,
  Body,
  Req,
  UseGuards,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from "@nestjs/common";
import { UploadFileInterceptor } from "../../common/upload-file.interceptor";
import { readableUploadedFileName } from "../../common/uploaded-file-name";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { AllowViewerReadOnlyPost, ViewerWriteDenyGuard } from "../auth/guards/viewer-write-deny.guard";
import { OcrService, ClassificationResult } from "./ocr.service";
import { OcrFeedbackService } from "./ocr-feedback.service";
import { OcrExtractionFeedbackDto } from "./dto/extraction-feedback.dto";

/**
 * Metin sınıflandırma DTO
 */
class ClassifyTextDto {
  text: string;
}

/**
 * Sınıflandırma yanıtı
 */
interface ClassifyResponse {
  success: boolean;
  result: ClassificationResult;
  extractedText?: string;
  extractionMethod?: string;
}

// PR-4: OCR yükleme dosya limiti — TEK KAYNAK (4 UploadFileInterceptor + supported-formats).
const MAX_OCR_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB
const MAX_OCR_UPLOAD_LABEL = `${MAX_OCR_UPLOAD_BYTES / (1024 * 1024)}MB`; // "50MB"

// F02-D-2 dilim 3 (owner "Burada başla" + ek talimat 30.10.2026): VIEWER çıkarım geri bildirimi YAZAMAZ (denetim izi) ve dosya tarama / AI sınıflandırma TETİKLEYEMEZ
// (OpenAI dış çağrısı + geçici dosya yazma = yan etki). Metin sınıflandırma (kural tabanlı) ve desteklenen biçim listesi saf → açık.
// Ölçülen boşluk: yalnız JWT; OcrService / OcrFeedbackService rol sormuyor. Kapalı kural OWN-13 §51 / AK-1a / B4-B6 `ViewerWriteDenyGuard`.
@Controller("ocr")
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class OcrController {
  constructor(
    private readonly ocrService: OcrService,
    private readonly ocrFeedbackService: OcrFeedbackService,
  ) {}

  /**
   * A2-min / A3 — OCR extraction feedback (PII'SİZ telemetri).
   * POST /ocr/extraction-feedback
   * Kullanıcının OCR ön-doldurmasını alan-bazlı düzeltme-oranını toplar (yalnız metrik; ham değer YOK).
   * Bu PR yalnız backend altyapısı; frontend ACCEPT diff bağlama PR-2'de.
   */
  @Post("extraction-feedback")
  async recordExtractionFeedback(@Req() req: any, @Body() dto: OcrExtractionFeedbackDto) {
    const result = await this.ocrFeedbackService.recordExtractionFeedback(
      { tenantId: req.user.tenantId, userId: req.user.id, userName: req.user.name },
      dto,
    );
    return { success: true, recorded: result.recorded };
  }

  /**
   * Metin içeriğini sınıflandır
   * POST /ocr/classify-text
   */
  @AllowViewerReadOnlyPost() // saf: kural tabanlı metin sınıflandırma (OcrService.classifyDocument) — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post("classify-text")
  classifyText(@Body() dto: ClassifyTextDto): ClassifyResponse {
    if (!dto.text || dto.text.trim().length === 0) {
      throw new BadRequestException("Metin içeriği boş olamaz");
    }

    const result = this.ocrService.classifyDocument(dto.text);

    return {
      success: true,
      result,
    };
  }

  /**
   * Dosya yükle ve sınıflandır
   * POST /ocr/classify-file
   * Query param: useAI=true için OpenAI ile sınıflandırma
   */
  @Post("classify-file")
  @UseInterceptors(
    UploadFileInterceptor("file", {
      limits: { fileSize: MAX_OCR_UPLOAD_BYTES }, // 50MB (PR-4)
      fileFilter: (req, file, cb) => {
        const allowedMimes = [
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/tiff",
          "image/bmp",
          "text/plain",
          "text/rtf",
          "application/rtf",
          "application/octet-stream", // UDF dosyaları için
          "application/msword", // .doc (eski Word)
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
        ];
        // Uzantı bazlı kontrol (MIME type güvenilir değil)
        const lowerName = file.originalname?.toLowerCase() || "";
        const allowedExtensions = [".udf", ".doc", ".docx", ".rtf", ".tiff", ".tif", ".bmp"];
        const hasAllowedExtension = allowedExtensions.some(ext => lowerName.endsWith(ext));
        
        if (allowedMimes.includes(file.mimetype) || hasAllowedExtension) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException(
              "Desteklenmeyen dosya formatı. PDF, Word (DOC/DOCX), RTF, UDF, JPG, PNG, TIFF veya TXT yükleyin."
            ),
            false
          );
        }
      },
    })
  )
  async classifyFile(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { useAI?: string }
  ): Promise<ClassifyResponse> {
    if (!file) {
      throw new BadRequestException("Dosya yüklenmedi");
    }

    const useAI = body?.useAI === "true";

    // Metin çıkar (UDF dosyaları için filename gerekli)
    const { text, method } = await this.ocrService.extractText(
      file.buffer,
      file.mimetype,
      file.originalname
    );

    if (!text || text.trim().length === 0) {
      // Metin çıkarılamadıysa, dosya adından ipucu almaya çalış
      const fileName = readableUploadedFileName(file.originalname);
      const filenameHints = this.extractHintsFromFilename(fileName);
      if (filenameHints) {
        const result = useAI 
          ? await this.ocrService.classifyDocumentWithAI(filenameHints)
          : this.ocrService.classifyDocument(filenameHints);
        
        // Dosya adından tahmin yapıldığında güven skoru
        const adjustedConfidence = Math.min(result.confidence, 70);
        
        return {
          success: true,
          result: {
            ...result,
            confidence: adjustedConfidence,
            explanation:
              `📁 Dosya içeriği okunamadı (taranmış PDF veya özel format olabilir). Dosya adı "${fileName}" üzerinden tahmin yapıldı. ` +
              result.explanation,
          },
          extractedText: "",
          extractionMethod: "filename-hint",
        };
      }

      throw new BadRequestException(
        "Dosyadan metin çıkarılamadı. Lütfen metin içeren bir belge yükleyin veya manuel olarak takip türünü seçin."
      );
    }

    // Sınıflandır - AI veya Rule-based
    const result = useAI 
      ? await this.ocrService.classifyDocumentWithAI(text)
      : this.ocrService.classifyDocument(text);

    return {
      success: true,
      result,
      extractedText: text.substring(0, 1000), // İlk 1000 karakter
      extractionMethod: useAI ? `${method}+ai` : method,
    };
  }

  /**
   * Dosya adından ipuçları çıkar
   */
  private extractHintsFromFilename(filename: string): string | null {
    // Türkçe karakterleri normalize et
    const lower = filename
      .toLowerCase()
      .replace(/İ/g, "i")
      .replace(/I/g, "ı")
      .replace(/Ğ/g, "ğ")
      .replace(/Ü/g, "ü")
      .replace(/Ş/g, "ş")
      .replace(/Ö/g, "ö")
      .replace(/Ç/g, "ç");
    
    const hints: string[] = [];

    // İlamlı takip
    if (lower.includes("ilam") || lower.includes("karar") || lower.includes("mahkeme")) {
      hints.push("mahkemesi", "karar", "ilam", "hüküm");
    }
    
    // Nafaka
    if (lower.includes("nafaka")) {
      hints.push("nafaka", "aylık", "iştirak nafakası", "yoksulluk nafakası");
    }
    
    // Kambiyo - Senet/Bono
    if (lower.includes("senet") || lower.includes("bono")) {
      hints.push("bono", "senet", "emre muharrer", "vade");
    }
    
    // Kambiyo - Çek
    if (lower.includes("cek") || lower.includes("çek")) {
      hints.push("çek", "banka", "keşideci", "hamiline");
    }
    
    // Kira
    if (lower.includes("kira") || lower.includes("kiralama") || lower.includes("sozlesme") || lower.includes("sözleşme")) {
      hints.push("kira", "tahliye", "kiracı", "kiraya veren", "kira bedeli");
    }
    
    // İpotek
    if (lower.includes("ipotek") || lower.includes("tapu") || lower.includes("gayrimenkul")) {
      hints.push("ipotek", "tapu", "gayrimenkul", "taşınmaz", "ada", "parsel", "tapu sicil");
    }
    
    // Rehin
    if (lower.includes("rehin") || lower.includes("teminat")) {
      hints.push("rehin", "teminat", "taşınır rehni");
    }
    
    // Fatura / Alacak
    if (lower.includes("fatura") || lower.includes("alacak") || lower.includes("borc") || lower.includes("borç")) {
      hints.push("fatura", "alacak", "borç", "ödeme");
    }

    return hints.length > 0 ? hints.join(" ") : null;
  }

  /**
   * Desteklenen dosya formatlarını listele
   * POST /ocr/supported-formats
   */
  @AllowViewerReadOnlyPost() // saf: sabit biçim listesi — DB yazma / denetim izi / dış çağrı yok (servis kaynağı yan etki haritası)
  @Post("supported-formats")
  getSupportedFormats() {
    return {
      formats: [
        { mime: "application/pdf", extension: ".pdf", description: "PDF Belgesi" },
        { mime: "image/jpeg", extension: ".jpg", description: "JPEG Görüntü" },
        { mime: "image/png", extension: ".png", description: "PNG Görüntü" },
        { mime: "text/plain", extension: ".txt", description: "Metin Dosyası" },
      ],
      maxFileSize: MAX_OCR_UPLOAD_LABEL,
      ocrSupport: {
        pdf: true,
        image: false, // Henüz aktif değil
        text: true,
      },
    };
  }

  /**
   * Borç evrakı tara ve bilgileri çıkar (Borçlu Sihirbazı için)
   * POST /ocr/scan-debt-document
   * Fatura, senet, çek, kira sözleşmesi, cari hesap ekstresi vb.
   */
  @Post("scan-debt-document")
  @UseInterceptors(
    UploadFileInterceptor("file", {
      limits: { fileSize: MAX_OCR_UPLOAD_BYTES }, // 50MB (PR-4)
      fileFilter: (req, file, cb) => {
        const allowedMimes = [
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/tiff",
          "image/bmp",
          "text/plain",
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ];
        const lowerName = file.originalname?.toLowerCase() || "";
        const allowedExtensions = [".udf", ".doc", ".docx", ".tiff", ".tif"];
        const hasAllowedExtension = allowedExtensions.some(ext => lowerName.endsWith(ext));
        
        if (allowedMimes.includes(file.mimetype) || hasAllowedExtension) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException(
              "Desteklenmeyen dosya formatı. PDF, Word, JPG, PNG veya TIFF yükleyin."
            ),
            false
          );
        }
      },
    })
  )
  async scanDebtDocument(
    @UploadedFile() file: Express.Multer.File
  ) {
    if (!file) {
      throw new BadRequestException("Dosya yüklenmedi");
    }

    const result = await this.ocrService.scanDebtDocument(
      file.buffer,
      file.mimetype,
      file.originalname
    );

    return {
      success: true,
      data: result,
    };
  }

  /**
   * Dış dosya belgesi tara (Alacak Haczi için)
   * POST /ocr/scan-external-case
   * Haciz yazısı, dosya çıktısı, ihbarname cevabı vb.
   */
  @Post("scan-external-case")
  @UseInterceptors(
    UploadFileInterceptor("file", {
      limits: { fileSize: MAX_OCR_UPLOAD_BYTES }, // 50MB (PR-4)
      fileFilter: (req, file, cb) => {
        const allowedMimes = [
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/tiff",
          "image/bmp",
          "text/plain",
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ];
        const lowerName = file.originalname?.toLowerCase() || "";
        const allowedExtensions = [".udf", ".doc", ".docx", ".tiff", ".tif"];
        const hasAllowedExtension = allowedExtensions.some(ext => lowerName.endsWith(ext));
        
        if (allowedMimes.includes(file.mimetype) || hasAllowedExtension) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException(
              "Desteklenmeyen dosya formatı. PDF, Word, JPG, PNG veya TIFF yükleyin."
            ),
            false
          );
        }
      },
    })
  )
  async scanExternalCaseDocument(
    @UploadedFile() file: Express.Multer.File
  ) {
    if (!file) {
      throw new BadRequestException("Dosya yüklenmedi");
    }

    const result = await this.ocrService.scanExternalCaseDocument(
      file.buffer,
      file.mimetype,
      file.originalname
    );

    return {
      success: true,
      data: result,
    };
  }

  /**
   * Vekaletname belgesi tara ve bilgileri çıkar
   * POST /ocr/scan-poa (Power of Attorney)
   */
  @Post("scan-poa")
  @UseInterceptors(
    UploadFileInterceptor("file", {
      limits: { fileSize: MAX_OCR_UPLOAD_BYTES }, // 50MB (PR-4)
      fileFilter: (req, file, cb) => {
        const allowedMimes = [
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/tiff",
          "image/bmp",
          "text/plain",
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ];
        const lowerName = file.originalname?.toLowerCase() || "";
        const allowedExtensions = [".udf", ".doc", ".docx", ".tiff", ".tif"];
        const hasAllowedExtension = allowedExtensions.some(ext => lowerName.endsWith(ext));
        
        if (allowedMimes.includes(file.mimetype) || hasAllowedExtension) {
          cb(null, true);
        } else {
          cb(
            new BadRequestException(
              "Desteklenmeyen dosya formatı. PDF, Word, JPG, PNG veya TIFF yükleyin."
            ),
            false
          );
        }
      },
    })
  )
  async scanPowerOfAttorney(
    @UploadedFile() file: Express.Multer.File
  ) {
    if (!file) {
      throw new BadRequestException("Dosya yüklenmedi");
    }

    const result = await this.ocrService.scanPowerOfAttorney(
      file.buffer,
      file.mimetype,
      file.originalname
    );

    return {
      success: true,
      data: result,
    };
  }
}
