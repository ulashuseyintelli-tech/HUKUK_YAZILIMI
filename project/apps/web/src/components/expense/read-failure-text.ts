import { isDefiniteRefusal, toActionErrorMessage } from "@/lib/action-error";

/** Sunucu isteği reddettiyse (örneğin görme izni yoksa) nedeni yazılır; ancak yanıt alınamadıysa "okunamadı" denir. */
export function readFailureText(error: unknown, subject: string): string {
  const failed = `${subject} okunamadı.`;
  const reason = isDefiniteRefusal(error) ? toActionErrorMessage(error, failed) : failed;
  return reason === failed ? failed : `${subject} gösterilmiyor. ${reason}`;
}
