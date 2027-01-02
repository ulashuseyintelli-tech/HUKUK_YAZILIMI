import { readExcelFile } from './lib/excel-reader';

const EXCEL_FILE_PATH = 'C:\\Users\\ulas.htelli\\Desktop\\Ek-5_Birim_Kodlari_Tablosu.xlsx';

async function main() {
  const workbook = await readExcelFile(EXCEL_FILE_PATH);

  console.log('Sheet isimleri:', workbook.sheetNames);
  console.log('Sheet sayısı:', workbook.sheetNames.length);

  // Her sheet için bilgi
  workbook.sheets.slice(0, 5).forEach(sheet => {
    console.log(`\n=== Sheet: ${sheet.name} ===`);
    console.log(`Range: ${sheet.range}`);
    
    // İlk 5 satırı göster
    const data = sheet.rows({ emptyValue: '' });
    console.log('İlk 3 satır:');
    for (let i = 0; i < Math.min(3, data.length); i++) {
      const row = data[i];
      console.log(`  ${i}: ${row.slice(0, 5).join(' | ')}`);
    }
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
