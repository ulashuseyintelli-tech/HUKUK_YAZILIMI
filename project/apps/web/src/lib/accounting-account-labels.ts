/** Yevmiye hesap kodunun büro dilindeki adı; ham kod ekrana yazılmaz. Çağrıldığı yerler: ManualJournalSection, yevmiye onay özetleri. */
export const ACCOUNTING_ACCOUNT_LABELS: Readonly<Record<string, string>> = {
  CASH_CLEARING: 'Kasa / banka',
  CASE_COLLECTION_CLEARING: 'Dağıtım bekleyen tahsilat',
  CLIENT_PAYABLE: 'Müvekkile borç',
  CLIENT_EXPENSE_REIMBURSEMENT_PAYABLE: 'Müvekkile masraf iadesi borcu',
  CLIENT_EXPENSE_RECEIVABLE: 'Müvekkilden masraf alacağı',
  ATTORNEY_FEE_REVENUE: 'Avukatlık ücreti geliri',
  FIRM_EXPENSE_REIMBURSEMENT: 'Büroya masraf iadesi',
  CLIENT_ADVANCE_BALANCE: 'Müvekkil avansı',
};
export const accountingAccountLabel = (code: string): string => ACCOUNTING_ACCOUNT_LABELS[code] ?? 'Tanınmayan hesap';

/** Elle fişte kullanılabilen hesaplar; dağıtım bekleyen tahsilat hesabı yalnız tahsilat ve dağıtım akışınca işlenir (sunucuyla aynı liste). */
export const MANUAL_JOURNAL_ACCOUNTS = Object.keys(ACCOUNTING_ACCOUNT_LABELS).filter((code) => code !== 'CASE_COLLECTION_CLEARING');
