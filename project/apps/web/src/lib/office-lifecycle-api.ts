import { api } from "./api";

export function lawyerCreationReviewMessage(error: unknown): string | null {
  const failure = error as { status?: number; body?: { code?: string } } | null;
  if (failure?.status !== 409) return null;
  switch (failure.body?.code) {
    case "LAWYER_REACTIVATION_REVIEW":
      return "Pasif avukat kartı bulundu. Büro Ayarları > Avukatlar bölümünde pasif kartı inceleyin. Kart etkinleştirilirse kayıtlı avukatı seçin.";
    case "LAWYER_IDENTITY_REVIEW":
      return "Ad ve soyad benzerliği kimliği doğrulamak için yeterli değil. Avukatın baro ve sicil bilgilerini kontrol edin.";
    default:
      return null;
  }
}

export interface InactiveLawyer {
  id: string;
  name: string;
  surname: string;
  barCity?: string | null;
  barNumber?: string | null;
}

export async function listInactiveLawyers(): Promise<InactiveLawyer[]> {
  const { data } = await api.get<(InactiveLawyer & { isActive: boolean })[]>("/lawyers?includeInactive=true");
  if (!Array.isArray(data) || data.some(row => !row?.id || typeof row.isActive !== "boolean" || !row.name || !row.surname)) {
    throw new Error("Pasif avukatlar yüklenemedi.");
  }
  return data.filter(row => !row.isActive).map(({ id, name, surname, barCity, barNumber }) => ({ id, name, surname, barCity, barNumber }));
}

// Önceki rütbe, izinler ve hesap bilgileri bu işlemde gönderilmez.
export const reactivateLawyer = (id: string) => api.post(`/lawyers/${encodeURIComponent(id)}/reactivate`, {});