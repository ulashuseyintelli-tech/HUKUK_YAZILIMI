"use client";

import { Sidebar } from "@/components/layout/sidebar";
import { Header } from "@/components/layout/header";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { QuickActions } from "@/components/quick-actions";
import { OverdueReviewAlerts } from "@/components/tasks/OverdueReviewAlerts";
import { useAuth } from "@/lib/auth-context";
import { Loader2 } from "lucide-react";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { loading, isAuthenticated, sessionUnverified, retrySessionCheck, logout } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!isAuthenticated && sessionUnverified) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
        <div role="alert" className="w-full max-w-md rounded-lg border bg-white p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">Oturumunuz doğrulanamadı</h1>
          <p className="mt-2 text-sm text-slate-600">
            Sunucudan yanıt alınamadı; oturumunuz kapatılmadı. Bağlantınızı denetleyip yeniden deneyin.
          </p>
          <div className="mt-4 flex justify-center gap-3">
            <button type="button" onClick={retrySessionCheck} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white">
              Yeniden dene
            </button>
            <button type="button" onClick={logout} className="rounded-md border px-4 py-2 text-sm font-medium">
              Çıkış yap
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return null; // AuthProvider will redirect to login
  }

  return (
    <div className="h-screen bg-slate-50">
      <Sidebar />
      <KeyboardShortcuts />
      <QuickActions />
      {/* Mobilde sidebar yok, sm ve üstünde sidebar padding'i */}
      <div className="pl-0 sm:pl-56 md:pl-60 lg:pl-64 h-screen flex flex-col transition-all duration-300">
        <Header />
        {/* Telefonda alt boşluk: sağ alttaki "Hızlı İşlemler" düğmesi sayfanın son satırındaki düğmeleri örtmez. */}
        <main className="flex-1 p-3 pb-24 sm:p-4 md:p-6 overflow-auto scroll-pb-24 scrollbar-hide"><OverdueReviewAlerts />{children}</main>
      </div>
    </div>
  );
}
