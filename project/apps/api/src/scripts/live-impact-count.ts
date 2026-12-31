/**
 * Canlı etki sayımının psql dosyasını yazdırır (S4, S14, S51; karar 70 dahil). Veritabanına BAĞLANMAZ.
 *
 *   node dist/apps/api/src/scripts/live-impact-count.js > sayim.sql
 *
 * Oran karşılaştırması derlemedeki doğrulanmış oran kataloğundan gelir; dosya yayımlanacak sürümden üretilmelidir.
 */
import { renderPsqlFile } from './live-impact-count.core';

process.stdout.write(renderPsqlFile());
