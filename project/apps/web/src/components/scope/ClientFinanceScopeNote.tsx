/**
 * Müvekkil mali izniyle süzülen listelerde sabit bilgi. Herkese aynı yazılır: gizli kayıt bulunup bulunmadığını ve sayısını söylemez;
 * kısmi liste tam, boş liste "kayıt yok" gibi okunmasın diye liste doluyken de durur.
 */
export function ClientFinanceScopeNote({ className = "" }: { className?: string }) {
  return <p className={`text-xs text-gray-600 ${className}`}>Mali bilgisini görme izniniz olmayan müvekkillerin kayıtları burada gösterilmez.</p>;
}
