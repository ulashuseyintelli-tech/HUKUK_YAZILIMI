import { seedDefaultMessageTemplates } from '../message-template/message-template-defaults';
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcrypt";
import { PrismaService } from "@/prisma/prisma.service";
import * as f03 from "@/common/f03-boundary";
import { isValidTckn } from "@/common/identity-validation.util";
import { RegisterDto, LoginDto } from "./dto/auth.dto";
import { toPublicAuthTenant, toPublicAuthUser } from "./user-public-projection";
import { isLoginableLifecycle } from "../tenant/tenant-lifecycle";

export type FindTenantsResult =
  | { status: "NONE" }
  | { status: "SINGLE"; tenantSlug: string; tenantName: string }
  | { status: "MULTIPLE"; tenants: { tenantSlug: string; tenantName: string }[] };
import { seedLookupCatalog } from "../lookup/lookup-seed";

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService
  ) {}

  async register(dto: RegisterDto) {
    // K-A1 a′ (owner kararı 2026-10-29/30; OFP-07 / J-37): kayıt yolu ilk ADMIN'i KARTSIZ yaratıyordu → kişi kimliği kanıtı
    // yoktu ve aynı kişinin ikinci (kartlı) hesabı öz-onay yasağını aşabiliyordu (ÖLÇÜLDÜ, F02A). Artık ilk hesap bir KİŞİ
    // KARTINA bağlı doğar: avukat ise Lawyer, değilse StaffMember (avukat olmayana avukat kartı AÇILMAZ) — `approval-identity`
    // ile AYNI kimlik kaynağı (kartın geçerli TCKN'si). Hiçbir sorgu/yazma yapılmadan ÖNCE doğrulanır; yeni rol / rütbe YOK
    // (Lawyer rütbesi şema varsayılanı LAWYER; PARTNER ataması mevcut büro ayarları yolunda kalır).
    if (!isValidTckn(dto.tckn)) {
      throw new BadRequestException({ reasonCode: "REGISTER_PERSON_TCKN_INVALID", message: "Geçerli bir TC Kimlik No gerekir" });
    }
    if (dto.personType === "STAFF" && !dto.staffType) {
      throw new BadRequestException({ reasonCode: "REGISTER_STAFF_TYPE_REQUIRED", message: "Personel türü gerekir" });
    }

    // Check if tenant slug exists
    const existingTenant = await this.prisma.tenant.findUnique({
      where: { slug: this.generateSlug(dto.firmName) },
    });

    if (existingTenant) {
      throw new ConflictException("Bu firma adı zaten kullanılıyor");
    }

    // AUTH-01: global (tenant-scope'suz) email-uniqueness kontrolü KALDIRILDI.
    // register() her zaman YENİ bir tenant yaratır; aynı e-posta başka bir tenant'ta
    // zaten var olabilir (@@unique([tenantId,email]) buna izin verir, bu doğru davranıştır —
    // holding/franchise/aynı kişinin birden fazla firmada yer alması senaryoları).

    const passwordHash = await bcrypt.hash(dto.password, 10);

    // Create tenant and admin user in transaction
    const result = await this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          name: dto.firmName,
          slug: this.generateSlug(dto.firmName),
        },
      });

      const user = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email: dto.email,
          passwordHash,
          name: dto.name,
          surname: dto.surname || "",
          role: "ADMIN",
        },
      });

      // K-A1 a′: kişi kartı AYNI transaction'da, kullanıcıya bağlı (userId) ve geçerli TCKN ile açılır → kartsız hesap doğmaz.
      // Kart açılamazsa tenant + user da ROLLBACK olur (yarı-kurulu, kimliksiz ADMIN kalmaz).
      if (dto.personType === "LAWYER") {
        await tx.lawyer.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            name: dto.name,
            surname: dto.surname || "",
            tckn: dto.tckn,
            email: dto.email,
          },
        });
      } else {
        await tx.staffMember.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            firstName: dto.name,
            lastName: dto.surname || "",
            tckn: dto.tckn,
            email: dto.email,
            staffType: dto.staffType!,
            // Şemada varsayılan veritabanındadır; `prisma db push` onu kurmaz. Kısıtlı rol bu sütunlara yazamaz.
            ...(f03.limited ? {} : { canSeeFinance: false, canApproveFinance: false, canPrepareCollectionDisposition: false }),
          },
        });
      }

      // PR-B: Yeni tenant kanonik lookup kataloğu ile DOLU doğsun (takip türü/mahiyet vb.).
      // AYNI transaction'daki tx client ile çağrılır (this.prisma DEĞİL): seed başarısız olursa
      // tenant + user da ROLLBACK olur → yarı-kurulu (lookup'suz) tenant oluşmaz.
      // user create'ten SONRA: önce ucuz unique kontrolleri geçsin, ~53 upsert boşa gitmesin.
      await seedLookupCatalog(tx, tenant.id);
      // New bureau only: copy the existing approved catalog in the SAME creation transaction.
      await seedDefaultMessageTemplates(tx, tenant.id);

      return { tenant, user };
    });

    const token = this.generateToken(result.user);

    return {
      token,
      user: toPublicAuthUser(result.user),
      tenant: toPublicAuthTenant(result.tenant),
    };
  }

  async login(dto: LoginDto) {
    // AUTH-01: tenant-aware çözümleme — tenantSlug ZORUNLU girdi. Global (tenant-scope'suz)
    // findFirst({email}) kaldırıldı; aynı e-posta farklı tenant'larda var olabileceği için
    // (@@unique([tenantId,email])) tenantSlug olmadan kullanıcı tekil biçimde belirlenemez.
    // Tenant seçici/keşif akışı burada YOK — bkz. findTenantsForEmail() (ayrı account-recovery ucu).
    const user = await this.prisma.user.findFirst({
      where: { email: dto.email, tenant: { slug: dto.tenantSlug } },
      include: { tenant: true },
    });

    if (!user) {
      // Yanlış email / yanlış tenantSlug / hiç yok — hepsi AYNI generic mesaj (enumeration-safe).
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    // K1-7: passwordHash artık nullable (pending/davetli kullanıcı parolasız var olabilir).
    // Parolası belirlenmemiş kullanıcı login OLAMAZ; bcrypt.compare(plain, null) crash etmesin.
    if (!user.passwordHash) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    const isPasswordValid = await bcrypt.compare(dto.password, user.passwordHash);

    if (!isPasswordValid) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    // C15-S1-MODIFIED PR-2: tenant lifecycle yaptırımı. ACTIVE olmayan tenant'ın HİÇBİR
    // principal'ı login OLAMAZ — ADMIN dâhil, rol istisnası YOKTUR.
    //
    // SIRA KRİTİKTİR: kontrol bcrypt karşılaştırmasından SONRA yapılır. ÖNCE yapılsaydı
    // mesaj aynı kalsa bile non-ACTIVE tenant bcrypt maliyetini ÖDEMEDEN hızlıca dönerdi
    // ve ACTIVE/non-ACTIVE ayrımı ZAMANLAMA üzerinden sızardı. Bu sırayla her yol aynı
    // bcrypt işini yapar; mesaj da "kullanıcı yok" / "yanlış parola" dallarıyla BİREBİR
    // AYNIDIR. Lifecycle adı veya değeri yanıta hiçbir biçimde yansımaz.
    //
    // isActive kontrolünden ÖNCEDİR: aksi hâlde non-ACTIVE bir tenant'ın pasif kullanıcısı
    // "Hesabınız devre dışı bırakılmış" ayırt edici mesajını alır ve tenant hakkında dolaylı
    // bilgi sızardı.
    if (!isLoginableLifecycle(user.tenant?.lifecycle)) {
      throw new UnauthorizedException("Geçersiz e-posta veya şifre");
    }

    if (!user.isActive) {
      throw new UnauthorizedException("Hesabınız devre dışı bırakılmış");
    }

    const token = this.generateToken(user);

    return {
      token,
      user: toPublicAuthUser(user),
      tenant: toPublicAuthTenant(user.tenant),
    };
  }

  /**
   * AUTH-01 — Account/Tenant Recovery akışı (LOGIN AKIŞININ PARÇASI DEĞİLDİR).
   * Yalnız kullanıcı "kurumumu bilmiyorum" dediğinde, ayrı bir uçtan (find-tenants) çağrılır.
   * Login sırasında ASLA otomatik tetiklenmez — normal girişte enumeration yüzeyi sıfırdır.
   * Yalnız aktif (isActive) kullanıcıların tenant'ları döner (pending/deaktif hesap varlığı sızmaz).
   */
  async findTenantsForEmail(email: string): Promise<FindTenantsResult> {
    const users = await this.prisma.user.findMany({
      where: { email, isActive: true },
      include: { tenant: true },
    });

    if (users.length === 0) {
      return { status: "NONE" };
    }
    if (users.length === 1) {
      return {
        status: "SINGLE",
        tenantSlug: users[0].tenant.slug,
        tenantName: users[0].tenant.name,
      };
    }
    return {
      status: "MULTIPLE",
      tenants: users.map((u) => ({ tenantSlug: u.tenant.slug, tenantName: u.tenant.name })),
    };
  }

  async validateUser(userId: string, tokenVersion?: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { tenant: true },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException();
    }

    // C15-S1-MODIFIED PR-2: tenant lifecycle yaptırımı — JWT tarafı. Tenant ACTIVE'den
    // çıktığı anda, ÖNCEDEN üretilmiş geçerli JWT'ler de bir sonraki istekte reddedilir
    // (tokenVersion artışına gerek YOK; kontrol User değil TENANT düzeyindedir).
    // Rol istisnası YOKTUR. Mesaj mevcut bare UnauthorizedException ile aynıdır.
    if (!isLoginableLifecycle(user.tenant?.lifecycle)) {
      throw new UnauthorizedException();
    }

    // OFFICE-AUTH-P01: parola değişince tokenVersion artar; claim içermeyen (eski) token
    // 0 kabul edilir. Eşleşmezse önceden geçerli token da artık reddedilir (session revocation).
    if ((tokenVersion ?? 0) !== user.tokenVersion) {
      throw new UnauthorizedException();
    }

    return user;
  }

  private generateToken(user: { id: string; tenantId: string; email: string; role: string; tokenVersion: number }) {
    return this.jwtService.sign({
      sub: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    });
  }

  private generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/ğ/g, "g")
      .replace(/ü/g, "u")
      .replace(/ş/g, "s")
      .replace(/ı/g, "i")
      .replace(/ö/g, "o")
      .replace(/ç/g, "c")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
  }
}
