"use client";

import { createContext, useContext, useEffect, useRef, useState, ReactNode } from "react";
import { useRouter, usePathname } from "next/navigation";
import { api } from "./api";

interface User {
  id: string;
  email: string;
  name: string;
  surname: string;
  role: string;
  tenantId: string;
}

interface Tenant {
  id: string;
  name: string;
  slug: string;
}

interface AuthContextType {
  user: User | null;
  tenant: Tenant | null;
  loading: boolean;
  /** Belirteç var ama sunucu ne doğruladı ne reddetti (ağ hatası, iptal, 5xx). Korumalı içerik AÇILMAZ. */
  sessionUnverified: boolean;
  /** Oturum denetimini yineler. */
  retrySessionCheck: () => void;
  login: (email: string, password: string, tenantSlug: string, rememberMe: boolean) => Promise<void>;
  logout: () => void;
  isAuthenticated: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// AUTH-01: /auth/account-recovery eklendi — girişsiz kullanıcı erişebilmeli.
// 2026-09-21: parola sıfırlama ve davet kabulü de girişsiz açılır — bağlantıdaki token (reset: #hash,
// davet: ?query) /auth/login'e yönlendirmede kayboluyordu (izole next start ile ölçüldü).
// Tam yol eşleşmesidir; girişliyken panele yönlendirme listesine BİLEREK eklenmedi.
const PUBLIC_PATHS = [
  "/",
  "/auth/login",
  "/auth/register",
  "/auth/account-recovery",
  "/auth/forgot-password",
  "/auth/reset-password",
  "/auth/accept-invite",
];
// Girişli kullanıcı bu sayfalara düşerse panele yönlendirilir (pazarlama/login sayfasında kalmamalı).
const REDIRECT_WHEN_AUTHENTICATED_PATHS = ["/", "/auth/login"];

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionUnverified, setSessionUnverified] = useState(false);
  // Giriş, çıkış ya da yeni denetim numarayı artırır; eski denetimin geç gelen sonucu yok sayılır.
  const sessionCheckRef = useRef(0);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    checkAuth();
  }, []);

  useEffect(() => {
    // CLIENT-P2-U01-R1: /portal/* namespace staff-auth redirect katmanından muaf — kendi
    // ayrı portal-specific auth katmanına (PortalLayout'un portal_token guard'ı) devredilir.
    // Bütün portal route'ları public OLMAZ: private /portal/* route'ları PortalLayout'un
    // kendi guard'ı korur (bkz. app/portal/layout.tsx).
    const isPortalDelegated = pathname.startsWith("/portal");
    // H5 (2026-09-21): /intake/<token> müvekkil formudur; personel oturumu gerektirmez, erişimi
    // bağlantı token'ı ve API tarafındaki doğrulama belirler. Yalnız "/intake/" öneki muaftır.
    // Ölçülen kusur: girişsiz tarayıcıda form açılır açılmaz /auth/login'e yönlendiriliyordu.
    const isIntakePublic = pathname.startsWith("/intake/");
    // Doğrulanamayan oturumda yönlendirme yok: sayfa terk edilirken iptal olan istek girişe götürmesin.
    if (!loading && !user && !sessionUnverified && !PUBLIC_PATHS.includes(pathname) && !isPortalDelegated && !isIntakePublic) {
      router.push("/auth/login");
    }
  }, [loading, user, sessionUnverified, pathname, router]);

  useEffect(() => {
    if (!loading && user && REDIRECT_WHEN_AUTHENTICATED_PATHS.includes(pathname)) {
      router.push("/dashboard");
    }
  }, [loading, user, pathname, router]);

  const checkAuth = async (): Promise<void> => {
    const check = ++sessionCheckRef.current;
    const token = api.getToken();
    setSessionUnverified(false);
    if (!token) {
      setLoading(false);
      return;
    }
    setLoading(true);

    let verifiedUser: any = null;
    let rejected = false;
    try {
      verifiedUser = (await api.me())?.user ?? null;
    } catch (err: any) {
      // Oturum reddi YALNIZ 401'dir; öteki hatalar belirtecin geçersiz olduğunu göstermez.
      rejected = err?.status === 401;
    }

    if (check !== sessionCheckRef.current) return;
    // Belirteç bu arada değiştiyse (başka sekmede giriş / çıkış) sonuç eskisine aittir.
    if (api.getToken() !== token) return checkAuth();

    if (rejected) api.clearToken();
    setUser(verifiedUser);
    setTenant(verifiedUser?.tenant || null);
    setSessionUnverified(!verifiedUser && !rejected);
    setLoading(false);
  };

  /** Giriş ve çıkış oturum durumunu kendisi belirler; süren denetim artık geçersizdir. */
  const endSessionCheck = () => {
    sessionCheckRef.current++;
    setSessionUnverified(false);
    setLoading(false);
  };

  const login = async (email: string, password: string, tenantSlug: string, rememberMe: boolean) => {
    const response = await api.login(email, password, tenantSlug, rememberMe);
    endSessionCheck();
    setUser(response.user);
    setTenant(response.tenant);
    router.push("/dashboard");
  };

  const logout = () => {
    api.clearToken();
    endSessionCheck();
    setUser(null);
    setTenant(null);
    router.push("/auth/login");
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        tenant,
        loading,
        sessionUnverified,
        retrySessionCheck: () => void checkAuth(),
        login,
        logout,
        isAuthenticated: !!user,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
