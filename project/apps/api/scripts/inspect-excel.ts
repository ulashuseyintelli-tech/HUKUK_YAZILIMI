/**
 * Excel dosyasını incele
 */

import { readExcelFile } from './lib/excel-reader';

const EXCEL_FILE_PATH = 'C:\\Users\\ulas.htelli\\Desktop\\excel icra müd\\icra daireleri vergi no ve ıban bilgileri.xlsx';

async function main() {
  const workbook = await readExcelFile(EXCEL_FILE_PATH);

  console.log('Sheet isimleri:', workbook.sheetNames);

  workbook.sheets.forEach(sheet => {
    console.log(`\n=== Sheet: ${sheet.name} ===`);
    
    // Range bilgisi
    console.log(`Range: ${sheet.range}`);
    
    // Hücreleri doğrudan kontrol et
    console.log('\nİlk hücreler:');
    const filled = sheet.cells().filter(cell => cell.value !== '');
    filled
      .filter(cell => cell.row < 10 && cell.column < 19)
      .forEach(cell => console.log(`  ${cell.address}: ${cell.value}`));
    
    // Tüm dolu hücreleri say
    console.log(`\nToplam dolu hücre: ${filled.length}`);
    
    // İlk dolu hücreleri göster
    console.log('\nİlk 20 dolu hücre:');
    [...filled]
      .sort((a, b) => (a.address < b.address ? -1 : 1))
      .slice(0, 20)
      .forEach(cell => console.log(`  ${cell.address}: ${cell.value}`));
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
