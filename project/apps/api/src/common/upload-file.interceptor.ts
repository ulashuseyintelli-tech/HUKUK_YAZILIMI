import { BadRequestException, type CallHandler, type ExecutionContext, mixin, type NestInterceptor, type Type } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { MulterError } from 'multer';

/**
 * Yükleme formlarında yalnız düz alan adı kabul edilir (`type`, `title` …). `a[4294967294]` gibi köşeli parantezli adı
 * multer iç içe diziye açar ve tek küçük istek olay döngüsünü kilitler (GHSA-535w-7cp7-47q4, GHSA-72gw-mp4g-v24j).
 * multer bu iki sınırı VARSAYILAN olarak sonsuz tutar; paket yükseltmek tek başına yetmez.
 */
const FLAT_FIELD_NAMES = { fieldNestingDepth: 0, fieldArrayIndexLimit: 0 };

/** multer 2.5 dosya adındaki %0A / %0D / %22 dizilerini çözer; ad saklandığı ve ekranda gösterildiği için eski yazımı korunur. */
const ENCODED_NAME_CHARACTERS: Record<string, string> = { '\n': '%0A', '\r': '%0D', '"': '%22' };
const keepNameEncoded = (name: string) => name.replace(/[\n\r"]/g, (character) => ENCODED_NAME_CHARACTERS[character]);

/**
 * Bütün dosya yükleme uçlarının TEK arayüzü; `FileInterceptor` doğrudan kullanılmaz.
 *
 * multer 2.5 ile Nest 10 arasındaki iki fark burada kapanır, istemci eskisiyle aynı yanıtı alır:
 * - `fileSize` ve alan değeri sınırı (1 MB) multer'da artık "en çok" demektir; tam sınırdaki yükleme eskisi gibi reddedilsin diye bir bayt düşülür.
 * - Nest hatayı multer'ın eski iletisinden tanır; tanımadığı form hatası 500 yerine 400 döner.
 *
 * Çağrıldığı yerler: OcrController (4), PortalController, PoaController (2), CaseReceiptController, ClientController, ExportImportController,
 * RateProposalController.
 */
export function UploadFileInterceptor(fieldName: string, options: MulterOptions = {}): Type<NestInterceptor> {
  const { fileSize, ...limits } = options.limits ?? {};
  const Base = FileInterceptor(fieldName, {
    ...options,
    // Süzgeç, ad saklamaya ve uca verilmeden önce çalışan ilk adımdır.
    fileFilter: (req, file, callback) => {
      file.originalname = keepNameEncoded(file.originalname);
      if (options.fileFilter) options.fileFilter(req, file, callback);
      else callback(null, true);
    },
    limits: { fieldSize: 1024 * 1024 - 1, ...limits, ...(fileSize ? { fileSize: fileSize - 1 } : {}), ...FLAT_FIELD_NAMES } as MulterOptions['limits'],
  });

  class UploadInterceptor extends Base {
    override async intercept(context: ExecutionContext, next: CallHandler) {
      try {
        return await super.intercept(context, next);
      } catch (error) {
        if (!(error instanceof MulterError)) throw error;
        throw new BadRequestException(error.code === 'LIMIT_UNEXPECTED_FILE' ? 'Unexpected field' : error.message);
      }
    }
  }
  return mixin(UploadInterceptor);
}
