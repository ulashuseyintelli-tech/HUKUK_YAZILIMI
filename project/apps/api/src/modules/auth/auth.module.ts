import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { ConfigService } from "@nestjs/config";
import { AuthService } from "./auth.service";
import { AuthController } from "./auth.controller";
import { JwtStrategy } from "./strategies/jwt.strategy";
import { UserModule } from "../user/user.module";
import { TenantModule } from "../tenant/tenant.module";
import { NotificationModule } from "../notification/notification.module";
import { UserInviteService } from "./invite/user-invite.service";
import { UserInviteController } from "./invite/user-invite.controller";
import { PasswordResetService } from "./password-reset/password-reset.service";
import { PasswordResetController } from "./password-reset/password-reset.controller";
// F02 K-A1 B-1 (owner kararı 31.10.2026): kartsız hesabı kişi kartına bağlama (ADMIN; dar ürün ucu; yeni kimlik mimarisi yok).
import { AccountCardLinkService } from "./account-card-link/account-card-link.service";
import { AccountCardLinkController } from "./account-card-link/account-card-link.controller";
// K-EK-10: geri dönen avukatın parolası olan kapalı hesabını yeniden açma (ADMIN + F01).
import { OfficeApprovalModule } from "../office-approval/office-approval.module";
import { LawyerAccountReopenController } from "./account-reopen/lawyer-account-reopen.controller";
import { LawyerAccountReopenService } from "./account-reopen/lawyer-account-reopen.service";

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: "jwt" }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get("JWT_SECRET"),
        signOptions: {
          expiresIn: config.get("JWT_EXPIRES_IN", "7d"),
        },
      }),
    }),
    UserModule,
    TenantModule,
    // K1-7: invite e-postası için EmailProviderService (NotificationModule export eder).
    // OFFICE-AUTH-P02: credential-recovery e-postası için de aynı servis kullanılır.
    // AuditService global (AuditModule @Global), ConfigService global → ek import gerekmez.
    NotificationModule,
    OfficeApprovalModule,
  ],
  controllers: [AuthController, UserInviteController, PasswordResetController, AccountCardLinkController, LawyerAccountReopenController],
  providers: [AuthService, JwtStrategy, UserInviteService, PasswordResetService, AccountCardLinkService, LawyerAccountReopenService],
  exports: [AuthService],
})
export class AuthModule {}
