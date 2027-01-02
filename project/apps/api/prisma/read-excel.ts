import { readExcelFile } from '../scripts/lib/excel-reader';
import * as path from 'path';

const filePath = path.join(__dirname, 'icra-daireleri.xlsx');

async function main() {
  const workbook = await readExcelFile(filePath);

  // İlk sheet'i al
  const sheet = workbook.sheets[0];

  // Satırlara çevir
  const data = sheet.rows();

  // İlk 20 satırı göster
  console.log('Sheet adı:', sheet.name);
  console.log('Toplam satır:', data.length);
  console.log('\nİlk 20 satır (boş olmayanlar):');
  let count = 0;
  for (let i = 0; i < data.length && count < 20; i++) {
    const row = data[i];
    if (row && row.length > 0 && row.some(cell => cell !== undefined && cell !== null && cell !== '')) {
      console.log(`Satır ${i}:`, row);
      count++;
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
