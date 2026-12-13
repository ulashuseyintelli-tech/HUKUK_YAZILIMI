# GOV-REQ-20261213-F03-CLOSURE-MASTER-R01

Proje sahibinin 13.12.2026 tarihli F03 kapanış kararı için ana kayıt talebi. Karar yalnızca manuel görev yönetimi, görev geçmişi ve bağımsız ilk kontrolü kapsar. Kanıt kaynakları, GitHub birleşme kayıtları ile proje sahibinin ilettiği yerel kapanış ve Sandbox raporlarıdır. Operasyonel sonuçlar rapor kaynağıyla sınırlıdır.

Mevcut hazırlık kaydı korunur. Hedef dosyanın önceki SHA-256 özeti `0ef61b0b9769b9e31788f2972ec91d2adb4bebfe10bbb6a573f9a61bb36e7520`. Talep tek bir eklemeden oluşur. Korumalı kayda uygulama ve sonuç doğrulaması ayrı adımlardır. Canlı kullanım, yeni faz ve diğer açık işlerin kapatılması kapsam dışıdır.

<!-- GOV_COORD_REQUEST_JSON_BEGIN -->
```json
{
  "schemaVersion": 1,
  "requestId": "GOV-REQ-20261213-F03-CLOSURE-MASTER-R01",
  "requestFingerprint": "3e62a8f8347521945c931522f13ca848752dfddea055daf06f54109dd0af81f1",
  "requestedBy": "OWNER",
  "createdAt": "2026-12-13T16:47:32Z",
  "baseMainSha": "8312831cac9346e40368f56c621ff07e6c0ac27c",
  "semanticAuthorityRef": {
    "kind": "SEMANTIC_AUTHORITY",
    "path": "project/docs/governance/decision-log.md",
    "recordId": "GOV-COORD-V2-T1-RATIFICATION",
    "evidenceSha": "8312831cac9346e40368f56c621ff07e6c0ac27c"
  },
  "executionGrantRef": {
    "kind": "EXECUTION_GRANT",
    "path": "project/docs/governance/coordination-execution-grants/GOV-COORD-V1-CODEX-LOCAL.md",
    "recordId": "GOV-COORD-V1-CODEX-LOCAL",
    "evidenceSha": "8312831cac9346e40368f56c621ff07e6c0ac27c"
  },
  "operation": {
    "type": "EXACT_APPEND_AT_DECLARED_ANCHOR",
    "changeClass": "LEVEL_2_MECHANICAL",
    "targetFile": "project/docs/governance/master-triage-register.md",
    "recordIdentity": "## F03 — dar devir / yayin hazirlik durumu (2026-11-26)",
    "anchor": "Desteklenen motor PowerShell 7.6.9 Core; canonical launcher pwsh 7 kurali\nkorunur, 5.1 zorunlulugu bulunmadi. Gercek PID/port/DB/backup/restore sonucu\niddia edilmez; hazirlik ve canonical aktarim kanitlari ayri raporlanir.\n",
    "expectedOldValue": "Desteklenen motor PowerShell 7.6.9 Core; canonical launcher pwsh 7 kurali\nkorunur, 5.1 zorunlulugu bulunmadi. Gercek PID/port/DB/backup/restore sonucu\niddia edilmez; hazirlik ve canonical aktarim kanitlari ayri raporlanir.\n",
    "newValue": "\n## F03 — İşlevsel kapanış · 13.12.2026\n\n**F03 / CLOSED (sınırlı işlevsel kapsam)** — Proje sahibi manuel görev yönetimi, kayıtlı görev geçmişi ve bağımsız ilk kontrol kapsamının kapatılmasını istedi. 26.11.2026 tarihli hazırlık kaydı tarihsel olarak korunur.\n\n- Geliştirme ve entegrasyon tamamlandı. #3344–#3351 ana dala birleşti. Son ürün değişikliği 9ca1e00862f23bc321d349e73738ff21f627cd86.\n- Proje sahibinin ilettiği ağsız Sandbox raporunda 25/25 işlevsel adım, 12/12 teknik kontrol ve 60 dakika kesintisiz çalışma başarılı. Kullanıcı manuel görev yönetiminde sorun bildirmedi. Otomasyon sonuçları kullanıcı adına kabul sayılmaz.\n- Yerel kapanış raporuna göre fiziksel kurulum ve veri geçişi bağımsız olarak doğrulandı (POST145, 145/145 sağlama toplamı, 5.228 nesne, 6/6 yeniden adlandırma). İlk SOURCE R09 sonucu FAIL olarak korunur. R10 doğrulaması ayrı bir kayıttır. Test paketinin kurulu sürümle birebir eşdeğerliği bu kayıttan çıkarılamaz.\n- **Canlı kullanım kabulü AÇIK.** Son bildirilen durumda hizmetler kapalı ve bakım sürüyor. Bu karar başlatma, yeniden yayın, veri geçişi veya bakım kaldırma yetkisi vermez.\n\nF04 için açık görev ve kontrol durumları, F05 için durum ve geçmiş sözleşmesi devir kapsamındadır. F04 başlatılmadı. R8 beklemede. Otomatik iş üretimi ve dağıtımı, WR01 bütününün ve AK-2 kapsamının kabulü bu kararın dışındadır.\n\nİş listesindeki F03-AÇIK-1…10 ve M1/M2 kendi koşullarını korur. Diğer programların durumları ve tarihsel toplamlar değişmez.\n",
    "evidenceSha": "8312831cac9346e40368f56c621ff07e6c0ac27c",
    "expectedResultSha256": "2a78485b162374ef87e4d9e177df206e2653ee9a37d2c39a4681774ea87d01bb"
  },
  "declaredTargetAllowlist": [
    "project/docs/governance/master-triage-register.md"
  ]
}
```
<!-- GOV_COORD_REQUEST_JSON_END -->
