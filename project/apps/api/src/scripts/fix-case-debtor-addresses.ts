/**
 * Takiplerdeki borçulara varsayılan adres ata
 * - Eğer selectedAddressId yoksa uygulamanın varsayılan adres kuralıyla seç; başkasının ya da elverişsiz adres atanmaz
 */

import { PrismaClient } from '@prisma/client';
import { initialAddressSelection } from '../modules/debtor/address-verification-basis';

const prisma = new PrismaClient();

async function fixCaseDebtorAddresses() {
  console.log('🔧 Takiplerdeki borçulara varsayılan adres atanıyor...\n');

  // Seçili adresi olmayan CaseDebtor kayıtlarını al
  const caseDebtorsWithoutAddress = await prisma.caseDebtor.findMany({
    where: {
      selectedAddressId: null,
    },
    include: {
      case: { select: { fileNumber: true } },
      debtor: {
        include: {
          debtorAddresses: {
            orderBy: { isPrimary: 'desc' }
          },
        }
      },
    },
  });

  console.log(`📊 ${caseDebtorsWithoutAddress.length} takip-borçlu kaydında seçili adres yok.\n`);

  let updatedCount = 0;
  let skippedCount = 0;

  for (const cd of caseDebtorsWithoutAddress) {
    const selection = initialAddressSelection({}, cd.debtor.debtorAddresses);
    const address = cd.debtor.debtorAddresses.find((row) => row.id === selection.selectedAddressId);
    if (address) {
      await prisma.caseDebtor.update({
        where: { id: cd.id },
        data: selection,
      });
      
      console.log(`✓ ${cd.case.fileNumber} - ${cd.debtor.name} → ${address.street.substring(0, 30)}...`);
      updatedCount++;
    } else {
      console.log(`⚠️ ${cd.case.fileNumber} - ${cd.debtor.name} → Borçlunun kullanılabilir adresi yok!`);
      skippedCount++;
    }
  }

  console.log(`\n✅ Tamamlandı!`);
  console.log(`   - Güncellenen: ${updatedCount}`);
  console.log(`   - Atlanan (adres yok): ${skippedCount}`);

  await prisma.$disconnect();
}

fixCaseDebtorAddresses();
