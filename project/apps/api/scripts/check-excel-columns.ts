import { readExcelFile } from './lib/excel-reader';

const EXCEL_FILE_PATH = 'C:\\Users\\ulas.htelli\\Desktop\\Ek-5_Birim_Kodlari_Tablosu.xlsx';

async function main() {
  const wb = await readExcelFile(EXCEL_FILE_PATH);
  console.log('Sheet isimleri:', wb.sheetNames.slice(0, 5));

  // Batman sheet'ini kontrol et
  const sheet = wb.sheet('batman');
  if (sheet) {
    const data = sheet.rows();
    console.log('\n=== BATMAN ===');
    console.log('Başlık satırı:', data[0]);
    console.log('\nİlk 10 satır:');
    for (let i = 1; i <= 10 && i < data.length; i++) {
      const row = data[i];
      console.log(`${i}: ID=${row[0]} | Ad=${row[1]} | Col3=${row[2]} | Col4=${row[3]}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
