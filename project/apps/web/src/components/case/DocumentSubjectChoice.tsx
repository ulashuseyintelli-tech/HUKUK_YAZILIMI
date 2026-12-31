/**
 * Belgenin kim / hangi evrak için hazırlanacağını sorar. Sunucu tek borçluya (ya da tek çeke) ilişkin belgede seçim yapılmadığını
 * bildirince seçenekleri de gönderir; ilk kayıt kendiliğinden seçilmez.
 */
export function DocumentSubjectChoice({ question, options, disabled, onChoose }: {
  question: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  disabled?: boolean;
  onChoose: (id: string) => void;
}) {
  if (options.length === 0) return null;
  return (
    <div role="group" aria-label={question} className="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4 text-sm">
      <p className="font-medium text-amber-900">{question}</p>
      <div className="mt-2 flex flex-col gap-1">
        {options.map(({ id, label }) => (
          <button key={id} type="button" disabled={disabled} onClick={() => onChoose(id)} className="text-left px-3 py-2 bg-white border rounded hover:bg-gray-50 disabled:opacity-50">
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
