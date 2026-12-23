// K1-7: Güvenli login provisioning — invite token yardımcıları (SAF, IO yok).
// Ham token YALNIZ bir kez (e-posta linkinde) görünür; DB'de yalnız SHA256 hash saklanır.
import * as crypto from "crypto";

/** Tek-kullanımlık ham davet token'ı (yalnız e-postaya konur, DB'ye YAZILMAZ). */
export function generateRawInviteToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

// "." base64url alfabesinde yoktur; sıradan davet belirteci bu önekle başlayamaz.
const REOPEN_PREFIX = "reopen.";

/** K-EK-10: daha önce kullanılmış hesabı yeniden açan bağlantının belirteci. Amacı öneki taşır, önek karmaya girer. */
export function generateReopenToken(): string {
  return REOPEN_PREFIX + generateRawInviteToken();
}

export function isReopenToken(raw: string): boolean {
  return raw.startsWith(REOPEN_PREFIX);
}

/** Rest'te saklanan/karşılaştırılan değer. Ham token asla saklanmaz. */
export function hashInviteToken(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

/** Audit/log için maskeli e-posta (tam e-posta audit'e yazılmaz). */
export function redactEmail(email: string | null | undefined): string {
  const s = String(email ?? "");
  const at = s.indexOf("@");
  if (at <= 0) return "***";
  const head = s.slice(0, Math.min(2, at));
  return `${head}***${s.slice(at)}`;
}
