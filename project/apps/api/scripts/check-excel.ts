import { readExcelFile, requireSheet } from './lib/excel-reader';

const excelPath = 'C:\\Users\\ulas.htelli\\Desktop\\Ek-5_Birim_Kodlari_Tablosu.xlsx';
async function main() {
  const workbook = await readExcelFile(excelPath);

  // İstanbul sayfasından icra içeren birimleri ara
  const data = requireSheet(workbook, 'istanbul').rows();

  console.log('İstanbul - İCRA içeren birimler:');
  data.forEach((row, i) => {
    if (row[1]) {
      const birimAdi = String(row[1]);
      // Türkçe karakterleri de dikkate al
      if (birimAdi.toLocaleLowerCase('tr-TR').includes('icra') || 
          birimAdi.includes('İCRA') || birimAdi.includes('İcra')) {
        console.log(`${row[0]}: ${birimAdi}`);
      }
    }
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
