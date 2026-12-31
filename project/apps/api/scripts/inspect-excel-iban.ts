import { readExcelFile } from './lib/excel-reader';

const EXCEL_PATH = 'C:\\Users\\ulas.htelli\\Desktop\\excel icra müd\\icra daireleri vergi no ve ıban bilgileri.xlsx';

async function main() {
  const workbook = await readExcelFile(EXCEL_PATH);
  console.log('Sheet isimleri:', workbook.sheetNames);

  const sheet = workbook.sheets[0];

  // Ham veri olarak oku
  const rawData = sheet.rows();

  console.log('\nİlk 15 satır (ham):');
  for (let i = 0; i < 15 && i < rawData.length; i++) {
    console.log(`Satır ${i}:`, rawData[i]?.slice(0, 10));
  }

  // Range bilgisi
  console.log('\nSheet range:', sheet.range);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
