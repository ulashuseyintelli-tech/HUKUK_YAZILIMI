#!/usr/bin/env bash
set -euo pipefail

# GH-05: CI manifest runner.
#
# Bir manifest, tek bir Jest process'inde kosulacak spec dosyalarinin listesidir.
# Liste `.github/workflows/ci.yml` icinde DEGIL, `apps/api/ci-manifests/` altinda
# duz metin olarak durur. Sebep: ci.yml governance control-plane'dir; oraya spec
# eklemek her seferinde owner-ratified bir binding gerektirir. ci-manifests/
# korumali degildir, yani bir feature PR kendi spec'ini kendisi baglayabilir.
#
# ci.yml'nin bu script'i cagirmasi konsolidasyon kazancini korur: spec sayisi
# artsa da Jest process sayisi manifest sayisi kadar kalir (~13.6s sabit
# ts-jest bootstrap / process).
#
# Korunan guard'lar (GH-03 ile ayni):
#   - her spec icin `test -f` varlik kontrolu   -> silinen/tasinan spec = CI RED
#   - acik dosya listesi, regex YOK             -> desen daralmasi spec dusuremez
#   - isci basina ayri veritabani               -> db/* dosyalari ayni veritabaninda asla
#                                                  yan yana kosmaz; asagidaki WORKERS
#   - --passWithNoTests YOK                     -> sessiz gecis imkansiz
#   - bos veya eksik manifest = FAIL            -> guard'in kendisi false-green
#                                                  uretemez
#
# 2026-09-21 (Windows komut satiri siniri): spec listesi ARGV'ye yazildiginda
# Windows'ta iki sinir vuruluyordu — `npx` cmd.exe shim'i ~8 kB (db/domain-integration
# 84 dosya ≈ 8.0 kB'de "The syntax of the command is incorrect", Jest hic baslamiyor)
# ve CreateProcess 32 kB (pure/platform-scripts-shared 482 dosya ≈ 38.5 kB).
# Cozum: Jest, listeyi argv'ye yazmadan Node API'si (`jest.runCLI`) ile cagrilir.
# Asagidaki kontroller ve `--runTestsByPath` secim semantigi AYNEN korunur; bayrak
# runner'a gercekten gecirilir ve `run-ci-manifest.cjs` tarafindan zorunlu tutulur.
# Test bolme/atlama, desen daraltma veya yeni bagimlilik YOK.

NAME="${1:-}"
if [ -z "$NAME" ]; then
  echo "CI-MANIFEST FAIL: usage: run-ci-manifest.sh <manifest-name>"
  exit 1
fi

API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MANIFEST="${API_DIR}/ci-manifests/${NAME}.txt"

if [ ! -f "$MANIFEST" ]; then
  echo "CI-MANIFEST FAIL: manifest bulunamadi: ${MANIFEST}"
  exit 1
fi

cd "$API_DIR"

SPECS=()
while IFS= read -r line; do
  SPECS+=("$line")
done < <(grep -vE '^[[:space:]]*(#|$)' "$MANIFEST" || true)

if [ "${#SPECS[@]}" -eq 0 ]; then
  echo "CI-MANIFEST FAIL: ${NAME} hic spec listelemiyor"
  exit 1
fi

for f in "${SPECS[@]}"; do
  if [ ! -f "$f" ]; then
    echo "MISSING spec in ${NAME}: $f"
    exit 1
  fi
done

RUNNER="${API_DIR}/scripts/run-ci-manifest.cjs"
if [ ! -f "$RUNNER" ]; then
  echo "CI-MANIFEST FAIL: runner bulunamadi: ${RUNNER}"
  exit 1
fi

# 2026-12-23 (bellek siniri): --runInBand butun listeyi TEK surecte kosar ve her spec'in modul kaydi heap'te birikir.
# db/core-lifecycle Node 20'nin ~2 GB varsayilaninda "heap out of memory" ile durdu (main CI 51313459325, 1972 MB;
# dusen test yoktu). Sinir burada yukseltilir; spec listesi, sira ve secim degismez.
#
# 2026-12-25 (sure siniri): --runInBand'in "olculdu, daha hizli" gerekcesi kucuk listeler icindi. 4 islemcide 3 isci
# pure/* listelerini yariya yakin sureye indirir; pure spec'leri ortak durum tutmaz. pure/architecture-guards sirali
# kalir (perf olcen spec'ler). Secim kurali run-ci-manifest.cjs icinde de zorunlu tutulur; ayrisirsa FAIL.
#
# 2026-12-31 (sure siniri): db/* listeleri tek sirada 55 dakikaya cikti ve Test Suite 60 dakikada kesildi (kosu
# 52865416824). db/* de 3 isciyle kosar: her isci, bos veritabaninin KENDI kopyasinda ve kendi dosyalarini sirayla
# calistirir (test/ci-db-global-setup.ts). Jest sureci yine liste basina birdir; spec listesi ve secim degismez.
WORKERS="--maxWorkers=3"
case "$NAME" in
  pure/architecture-guards) WORKERS="--runInBand" ;;
esac
exec node --max-old-space-size="${CI_MANIFEST_MAX_OLD_SPACE_MB:-6144}" "$RUNNER" "$NAME" --ci --forceExit "$WORKERS" --runTestsByPath
