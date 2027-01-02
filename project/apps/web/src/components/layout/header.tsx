"use client";

import { Bell, Search, Menu, User, LogOut, X, Scale, LayoutDashboard, PlusCircle, FolderOpen, Sparkles, Users, Building2, CheckSquare, Settings, FileText, Loader2, Sun, Moon, KeyRound } from "lucide-react";
import { useState, useEffect, useRef } from "react";
import { useAuth } from "@/lib/auth-context";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import { caseTypeLabels } from "@/lib/case-type-labels";
import { clientIdentityNo } from "@/lib/client-display";

const mobileNavigation = [
  { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
  { name: "Yeni Takip", href: "/cases/new?new=true", icon: PlusCircle },
  { name: "Takipler", href: "/cases", icon: FolderOpen },
  { name: "AI Tools", href: "/ai-tools", icon: Sparkles },
  { name: "Borçlular", href: "/debtors", icon: Users },
  { name: "Müvekkiller", href: "/clients", icon: Building2 },
  { name: "Görevler", href: "/tasks", icon: CheckSquare },
  { name: "Ayarlar", href: "/settings", icon: Settings },
];

interface SearchResult {
  type: 'case' | 'client' | 'debtor';
  id: string;
  title: string;
  subtitle?: string;
}

// Dar ekranda arama alanı ~150 px kalır: kutu üst çubuğun (header) genişliğine, geniş ekranda arama alanına yaslanır.
const SEARCH_BOX = "absolute top-full inset-x-2 lg:inset-x-0 mt-1 bg-white border rounded-lg shadow-lg z-50";

export function Header() {
  const { user, logout } = useAuth();
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [showResults, setShowResults] = useState(false);
  // WSMR-A4j: erisilemeyen arama kaynaklari GORUNUR olur; "sonuc yok" ile karismaz.
  const [failedSources, setFailedSources] = useState<string[]>([]);
  const searchRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  const router = useRouter();

  // Aktif menü = en uzun (en spesifik) eşleşen href. href'teki query (?new=true) ayıklanır;
  // böylece /cases/new yolunda "Takipler" (/cases) değil "Yeni Takip" (/cases/new) yanar.
  const matchLength = (href: string) => {
    const path = href.split("?")[0];
    return pathname === path || pathname.startsWith(path + "/") ? path.length : -1;
  };
  const bestMatchLength = Math.max(...mobileNavigation.map((n) => matchLength(n.href)));

  // Click outside to close
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowResults(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Debounced search
  useEffect(() => {
    if (!searchQuery || searchQuery.length < 2) {
      setSearchResults([]);
      return;
    }

    const timer = setTimeout(async () => {
      setSearching(true);
      setFailedSources([]);
      /**
       * WSMR-A4j · ARAMA KAYNAĞI HATASI "SONUÇ YOK" DEMEK DEĞİLDİR.
       *
       * Eski hâlde üç kaynağın her biri `.catch(() => ({ data: [] }))` ile
       * sessizce boş diziye düşüyordu. Render tarafı (aşağıda) tam olarak bu
       * durumda **"Sonuç bulunamadı"** basıyor. Yani `/cases` erişilemezken
       * gerçekten VAR OLAN bir takip aranınca ekran "yok" diyordu; avukat
       * dosyanın bulunmadığı sonucuna varabilirdi. Bu bileşen dashboard'un
       * TÜM sayfalarında render ediliyor, dolayısıyla yüzey genel.
       *
       * Artık her kaynak BAĞIMSIZ değerlendirilir: başarılı olanlar listelenir,
       * başarısız olanlar isimleriyle GÖRÜNÜR olur. "Hiç sonuç yok" ancak ÜÇ
       * kaynak da doğrulanmış biçimde boş döndüğünde yazılır.
       */
      const SOURCES = [
        {
          label: 'Takipler',
          url: `/cases?search=${encodeURIComponent(searchQuery)}&limit=5`,
          map: (c: any): SearchResult => ({
            type: 'case', id: c.id, title: c.fileNumber,
            subtitle: c.executionFileNumber || caseTypeLabels[c.type],
          }),
        },
        {
          label: 'Müvekkiller',
          url: `/clients?search=${encodeURIComponent(searchQuery)}&limit=5`,
          map: (c: any): SearchResult => ({
            type: 'client', id: c.id, title: c.displayName || c.name,
            subtitle: clientIdentityNo(c) ?? undefined,
          }),
        },
        {
          label: 'Borçlular',
          url: `/debtors?search=${encodeURIComponent(searchQuery)}&limit=5`,
          map: (d: any): SearchResult => ({
            type: 'debtor', id: d.id, title: d.name, subtitle: d.identityNo,
          }),
        },
      ] as const;

      const settled = await Promise.allSettled(
        SOURCES.map((src) => api.get(src.url)),
      );

      const results: SearchResult[] = [];
      const failed: string[] = [];

      settled.forEach((outcome, i) => {
        const src = SOURCES[i];
        if (outcome.status === 'rejected') {
          failed.push(src.label);
          return;
        }
        const raw = (outcome.value as { data?: unknown })?.data;
        const rows = Array.isArray(raw) ? raw : (raw as { data?: unknown } | undefined)?.data;
        // Gövde SÖZLEŞMEYE karşı doğrulanır: dizi değilse BAŞARI sayılmaz.
        if (!Array.isArray(rows)) {
          failed.push(src.label);
          return;
        }
        rows.slice(0, 3).forEach((row) => results.push(src.map(row)));
      });

      setSearchResults(results);
      setFailedSources(failed);
      setShowResults(true);
      setSearching(false);
    }, 300);

    return () => clearTimeout(timer);
  }, [searchQuery]);

  const handleResultClick = (result: SearchResult) => {
    setShowResults(false);
    setSearchQuery('');
    if (result.type === 'case') router.push(`/cases/${result.id}`);
    // OWN-11 (D01): arama sonucu ARTIK kanonik Client Workspace'e gider. Eskiden
    // `/settings/clients` liste sayfasına gidiyordu — kullanıcı aradığı müvekkili bulup
    // tıkladığı hâlde compatibility listesine düşüyor, aradığı kaydı YENİDEN aramak
    // zorunda kalıyordu (sonuçtaki `result.id` hiç kullanılmıyordu).
    else if (result.type === 'client') router.push(`/clients/${result.id}`);
    else if (result.type === 'debtor') router.push(`/debtors`);
  };

  const getTypeLabel = (type: string) => {
    switch (type) {
      case 'case': return 'Takip';
      case 'client': return 'Müvekkil';
      case 'debtor': return 'Borçlu';
      default: return type;
    }
  };

  return (
    <>
      <header className="sticky top-0 z-40 flex h-16 items-center gap-4 border-b bg-white px-4 sm:px-6">
        <button
          className="sm:hidden p-2 -ml-2 rounded-lg hover:bg-muted"
          onClick={() => setShowMobileMenu(!showMobileMenu)}
        >
          <Menu className="h-6 w-6" />
        </button>

        {/* Mobile Menu Overlay - sadece mobilde (sm altında) */}
        {showMobileMenu && (
          <div className="fixed inset-0 z-50 sm:hidden">
            <div className="fixed inset-0 bg-black/50" onClick={() => setShowMobileMenu(false)} />
            <div className="fixed inset-y-0 left-0 w-72 bg-white shadow-xl">
              <div className="flex h-16 items-center justify-between border-b px-4">
                <div className="flex items-center gap-2">
                  <Scale className="h-6 w-6 text-primary" />
                  <span className="font-bold">Hukuk Platform</span>
                </div>
                <button onClick={() => setShowMobileMenu(false)} className="p-2 rounded-lg hover:bg-muted">
                  <X className="h-5 w-5" />
                </button>
              </div>
              <nav className="p-4 space-y-1">
                {mobileNavigation.map((item) => {
                  const len = matchLength(item.href);
                  const isActive = len > 0 && len === bestMatchLength;
                  return (
                    <Link
                      key={item.name}
                      href={item.href}
                      onClick={() => setShowMobileMenu(false)}
                      className={cn(
                        "flex items-center gap-3 rounded-lg px-3 py-3 text-sm font-medium transition-colors",
                        isActive
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      <item.icon className="h-5 w-5" />
                      {item.name}
                    </Link>
                  );
                })}
              </nav>
            </div>
          </div>
        )}

      {/* Search */}
      <div className="flex-1 min-w-0 max-w-md lg:relative" ref={searchRef}>
        <div className="relative">
          {searching ? (
            <Loader2 className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground animate-spin" />
          ) : (
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          )}
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onFocus={() => searchResults.length > 0 && setShowResults(true)}
            placeholder="Takip, müvekkil, borçlu ara... (Ctrl+K)"
            className="w-full rounded-lg border bg-muted/50 py-2 pl-10 pr-4 text-sm outline-none focus:border-primary focus:ring-1 focus:ring-primary"
          />
        </div>

        {/* Search Results Dropdown */}
        {showResults && searchResults.length > 0 && (
          <div data-testid="ust-arama-sonuclari" className={cn(SEARCH_BOX, "max-h-80 overflow-auto")}>
            {searchResults.map((result, i) => (
              <button
                key={`${result.type}-${result.id}`}
                onClick={() => handleResultClick(result)}
                className="w-full flex items-center gap-3 px-4 py-3 hover:bg-gray-50 text-left border-b last:border-0"
              >
                <div className={`flex-shrink-0 p-2 rounded-lg ${
                  result.type === 'case' ? 'bg-blue-100 text-blue-600' :
                  result.type === 'client' ? 'bg-green-100 text-green-600' :
                  'bg-orange-100 text-orange-600'
                }`}>
                  {result.type === 'case' ? <FileText className="h-4 w-4" /> :
                   result.type === 'client' ? <Building2 className="h-4 w-4" /> :
                   <Users className="h-4 w-4" />}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm break-words">{result.title}</p>
                  <p className="text-xs text-gray-500 break-words">{getTypeLabel(result.type)} {result.subtitle && `• ${result.subtitle}`}</p>
                </div>
              </button>
            ))}
            {searchQuery.length >= 2 && (
              <div className="px-4 py-2 text-xs text-gray-500 bg-gray-50">
                {searchResults.length} sonuç bulundu
              </div>
            )}
            {failedSources.length > 0 && (
              /* WSMR-A4j: KISMI basarisizlik gizlenmez — eksik kaynak isimle soylenir. */
              <div role="alert" className="px-4 py-2 text-xs text-red-700 bg-red-50 border-t">
                {failedSources.join(', ')} aranamadı; bu sonuçlar EKSİK olabilir.
              </div>
            )}
          </div>
        )}

        {showResults && searchQuery.length >= 2 && searchResults.length === 0 && !searching && (
          <div data-testid="ust-arama-sonuclari" className={cn(SEARCH_BOX, "p-4 text-center text-sm")}>
            {failedSources.length > 0 ? (
              /* WSMR-A4j: HATA "sonuc yok" ile AYNI gorunemez. */
              <div role="alert" className="text-red-700">
                <p className="font-medium">{failedSources.join(', ')} aranamadı.</p>
                <p className="mt-1 text-xs">
                  Kayıt bulunmadığı anlamına GELMEZ; arama tamamlanamadı.
                </p>
              </div>
            ) : (
              <span className="text-gray-500">Sonuç bulunamadı</span>
            )}
          </div>
        )}
      </div>

      {/* Right side */}
      <div className="flex items-center gap-2 sm:gap-4">
        {/* Theme Toggle */}
        <button
          onClick={() => {
            const html = document.documentElement;
            const isDark = html.classList.contains('dark');
            html.classList.toggle('dark', !isDark);
            localStorage.setItem('theme', isDark ? 'light' : 'dark');
          }}
          className="rounded-lg p-2 hover:bg-muted"
          title="Tema Değiştir"
        >
          <Sun className="h-5 w-5 hidden dark:block" />
          <Moon className="h-5 w-5 dark:hidden" />
        </button>

        <button className="relative rounded-lg p-2 hover:bg-muted">
          <Bell className="h-5 w-5" />
          <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-destructive" />
        </button>

        <div className="relative">
          <button
            onClick={() => setShowUserMenu(!showUserMenu)}
            className="flex items-center gap-3"
          >
            <div className="hidden sm:block text-right">
              <p className="text-sm font-medium">{user?.name} {user?.surname}</p>
              <p className="text-xs text-muted-foreground">{user?.role}</p>
            </div>
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground">
              <User className="h-5 w-5" />
            </div>
          </button>

          {showUserMenu && (
            <div className="absolute right-0 top-full mt-2 w-48 bg-white rounded-lg border shadow-lg py-1">
              <div className="px-4 py-2 border-b">
                <p className="text-sm font-medium">{user?.email}</p>
              </div>
              <Link
                href="/settings/security"
                onClick={() => setShowUserMenu(false)}
                className="w-full flex items-center gap-2 px-4 py-2 text-sm hover:bg-muted"
              >
                <KeyRound className="h-4 w-4" />
                Parolamı Değiştir
              </Link>
              <button
                onClick={logout}
                className="w-full flex items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50"
              >
                <LogOut className="h-4 w-4" />
                Çıkış Yap
              </button>
            </div>
          )}
        </div>
      </div>
      </header>
    </>
  );
}
