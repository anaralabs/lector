#!/usr/bin/env bash
# Reproducibly builds src/pdfium/pdfium-modern.{wasm,js,d.ts,json} and
# src/pdfium/assets/*.bin from pinned upstream Google PDFium, libyuv, and Emscripten.
#
# Usage:
#   packages/engine/scripts/build-pdfium-modern.sh [work_dir]
#
# Requirements: git, python3 (>=3.10), clang++ (host), node (>=20), ninja/gn (fetched via gclient).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ASSETS_DIR="${SCRIPT_DIR}/pdfium-modern"

WORK_DIR="${1:-/tmp/anara-pdfium-modern-build}"
PDFIUM_SHA="8d9f8aba18d48f3433103eae6851cde525821a26"
BUILD_SHA="ea8025d38ce87efc45b6fded51b634657194fc6e"
LIBYUV_SHA="8fde69a1903629131d371cc072e6409cbe646014"
EMSDK_SHA="8a318c8b9a41a21936328f0fdff3498d46b7b518"
EMSDK_VER="4.0.0"

assert_sha() {
  local dir="$1"
  local expected="$2"
  local actual
  actual="$(git -C "${dir}" rev-parse HEAD)"
  if [ "${actual}" != "${expected}" ]; then
    echo "ERROR: ${dir} is at ${actual}, expected pinned ${expected}" >&2
    exit 1
  fi
}

mkdir -p "${WORK_DIR}"
cd "${WORK_DIR}"

# 1. depot_tools
if [ ! -d "${WORK_DIR}/depot_tools" ]; then
  git clone --depth 1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "${WORK_DIR}/depot_tools"
fi
export PATH="${WORK_DIR}/depot_tools:${PATH}"

# 2. emsdk (pinned)
if [ ! -d "${WORK_DIR}/emsdk" ]; then
  git clone https://github.com/emscripten-core/emsdk.git "${WORK_DIR}/emsdk"
fi
git -C "${WORK_DIR}/emsdk" fetch origin "${EMSDK_SHA}" --depth 1
git -C "${WORK_DIR}/emsdk" checkout --detach "${EMSDK_SHA}"
assert_sha "${WORK_DIR}/emsdk" "${EMSDK_SHA}"
python3 "${WORK_DIR}/emsdk/emsdk.py" install "${EMSDK_VER}"
python3 "${WORK_DIR}/emsdk/emsdk.py" activate "${EMSDK_VER}"
# shellcheck source=/dev/null
source "${WORK_DIR}/emsdk/emsdk_env.sh"

# 3. Upstream PDFium via gclient at pinned commit
cat > "${WORK_DIR}/.gclient" <<EOF
solutions = [
  {
    "name": "pdfium",
    "url": "https://pdfium.googlesource.com/pdfium.git@${PDFIUM_SHA}",
    "deps_file": "DEPS",
    "managed": False,
    "custom_deps": {},
    "custom_vars": {
      "checkout_configuration": "minimal",
    },
  },
]
EOF
gclient sync --no-history --shallow --revision "pdfium@${PDFIUM_SHA}"

PDFIUM_DIR="${WORK_DIR}/pdfium"
assert_sha "${PDFIUM_DIR}" "${PDFIUM_SHA}"
git -C "${PDFIUM_DIR}/build" fetch origin "${BUILD_SHA}" --depth 1 || true
git -C "${PDFIUM_DIR}/build" checkout --detach "${BUILD_SHA}"
assert_sha "${PDFIUM_DIR}/build" "${BUILD_SHA}"

# Expose the pinned emsdk at //third_party/emsdk so GN's //build/toolchain/wasm resolves emcc/em++/emar cleanly.
ln -sfn "${WORK_DIR}/emsdk" "${PDFIUM_DIR}/third_party/emsdk"
if [ ! -x "${PDFIUM_DIR}/third_party/emsdk/upstream/emscripten/emcc" ]; then
  echo "ERROR: emcc not found at ${PDFIUM_DIR}/third_party/emsdk/upstream/emscripten/emcc" >&2
  exit 1
fi

# 4. Pinned libyuv (not always fetched by minimal PDFium checkout)
if [ ! -d "${PDFIUM_DIR}/third_party/libyuv/.git" ]; then
  rm -rf "${PDFIUM_DIR}/third_party/libyuv"
  git clone https://chromium.googlesource.com/libyuv/libyuv.git "${PDFIUM_DIR}/third_party/libyuv"
fi
git -C "${PDFIUM_DIR}/third_party/libyuv" fetch origin "${LIBYUV_SHA}" --depth 1
git -C "${PDFIUM_DIR}/third_party/libyuv" checkout --detach "${LIBYUV_SHA}"
assert_sha "${PDFIUM_DIR}/third_party/libyuv" "${LIBYUV_SHA}"

# 5. Extract lazy CJK CMap packs & secondary Foxit fallback fonts from unmodified upstream sources
mkdir -p "${WORK_DIR}/assets" "${WORK_DIR}/out-wasm"
CXX_HOST="${CXX:-clang++}"
"${CXX_HOST}" -O2 -std=c++20 -I"${PDFIUM_DIR}" \
  "${ASSETS_DIR}/dump_assets.cpp" \
  "${PDFIUM_DIR}"/core/fxge/fontdata/chromefontdata/*.cpp \
  "${PDFIUM_DIR}"/core/fpdfapi/cmaps/GB1/*.cpp \
  "${PDFIUM_DIR}"/core/fpdfapi/cmaps/CNS1/*.cpp \
  "${PDFIUM_DIR}"/core/fpdfapi/cmaps/Japan1/*.cpp \
  "${PDFIUM_DIR}"/core/fpdfapi/cmaps/Korea1/*.cpp \
  -o "${WORK_DIR}/dump_assets"
"${WORK_DIR}/dump_assets" "${WORK_DIR}/assets"

# 6. Apply minimal patches (idempotent on fresh checkout)
cp "${ASSETS_DIR}/anara_ext.cpp" "${PDFIUM_DIR}/fpdfsdk/anara_ext.cpp"
mkdir -p "${PDFIUM_DIR}/build/config/wasm"
cp "${ASSETS_DIR}/wasm-compiler.BUILD.gn" "${PDFIUM_DIR}/build/config/wasm/BUILD.gn"
git -C "${PDFIUM_DIR}" apply --check "${ASSETS_DIR}/patches/pdfium.patch" && git -C "${PDFIUM_DIR}" apply "${ASSETS_DIR}/patches/pdfium.patch"
git -C "${PDFIUM_DIR}/build" apply --check "${ASSETS_DIR}/patches/build.patch" && git -C "${PDFIUM_DIR}/build" apply "${ASSETS_DIR}/patches/build.patch"
git -C "${PDFIUM_DIR}/third_party/libyuv" apply --check "${ASSETS_DIR}/patches/libyuv.patch" && git -C "${PDFIUM_DIR}/third_party/libyuv" apply "${ASSETS_DIR}/patches/libyuv.patch"

# 7. Configure & build libpdfium.a with EH + SIMD128 + libyuv + bulk-memory + LTO (single-threaded, no atomics)
OUT_DIR="${PDFIUM_DIR}/out/anara-eh-simd"
mkdir -p "${OUT_DIR}"
cat > "${OUT_DIR}/args.gn" <<'EOF'
is_debug=false
treat_warnings_as_errors=false
pdf_use_skia=false
pdf_enable_xfa=false
pdf_enable_v8=false
is_component_build=false
clang_use_chrome_plugins=false
pdf_is_standalone=true
use_debug_fission=false
pdf_is_complete_lib=true
pdf_use_partition_alloc=false
pdf_enable_brotli=false
symbol_level=0
target_os="emscripten"
target_cpu="wasm"
emscripten_path="//third_party/emsdk/upstream/emscripten/"
is_clang=false
use_custom_libcxx=false
pdf_use_libyuv=true
EOF
if [ "$(uname -s)" = "Darwin" ]; then
  echo 'use_system_xcode=true' >> "${OUT_DIR}/args.gn"
  GN_BIN="${PDFIUM_DIR}/buildtools/mac/gn"
else
  GN_BIN="${PDFIUM_DIR}/buildtools/linux64/gn"
fi
NINJA_BIN="${PDFIUM_DIR}/third_party/ninja/ninja"

(cd "${PDFIUM_DIR}" && "${GN_BIN}" gen "${OUT_DIR}")
"${NINJA_BIN}" -C "${OUT_DIR}" pdfium

# 8. Link exact used API + 3 lazy-asset hooks with em++ (LTO + -O3 + ASSERTIONS=0 + FILESYSTEM=0)
EXPORTED_FUNCTIONS="$(node --input-type=module -e "
import { usedApi } from '${ENGINE_DIR}/scripts/pdfium.mjs';
const api = usedApi('${ENGINE_DIR}/src');
const extra = ['malloc', 'free', 'AnaraExt_SetAssetLoader', 'AnaraExt_RegisterFont', 'AnaraExt_RegisterCMapPack'];
console.log(JSON.stringify([...api, ...extra].map((n) => '_' + n)));
")"

em++ -O3 -flto \
  -fwasm-exceptions -sSUPPORT_LONGJMP=wasm \
  -msimd128 -mbulk-memory -mnontrapping-fptoint \
  "${OUT_DIR}/obj/libpdfium.a" \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sWASM=1 \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=33554432 \
  -sMAXIMUM_MEMORY=2147483648 \
  -sALLOW_TABLE_GROWTH=1 \
  -sASSERTIONS=0 \
  -sFILESYSTEM=0 \
  -sEXPORTED_FUNCTIONS="${EXPORTED_FUNCTIONS}" \
  -sEXPORTED_RUNTIME_METHODS='["ccall","cwrap","addFunction","removeFunction","setValue","getValue","UTF8ToString","stringToUTF8","UTF16ToString","stringToUTF16","stackSave","stackRestore","stringToUTF8OnStack"]' \
  -o "${WORK_DIR}/out-wasm/pdfium-modern.raw.mjs"

# 9. Post-process glue, copy binary + 16 lazy assets, and write src/pdfium/pdfium-modern.json
node "${ENGINE_DIR}/scripts/pdfium-modern.mjs" \
  --raw-mjs "${WORK_DIR}/out-wasm/pdfium-modern.raw.mjs" \
  --wasm "${WORK_DIR}/out-wasm/pdfium-modern.raw.wasm" \
  --assets "${WORK_DIR}/assets"
