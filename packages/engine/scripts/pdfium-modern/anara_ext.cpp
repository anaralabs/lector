#include <cstdlib>
#include <cstring>
#include <vector>

#include "core/fpdfapi/page/cpdf_annotcontext.h"
#include "core/fpdfapi/parser/cpdf_array.h"
#include "core/fpdfapi/parser/cpdf_dictionary.h"
#include "core/fpdfdoc/cpdf_annot.h"
#include "core/fpdfdoc/cpdf_color_utils.h"
#include "core/fxge/cfx_color.h"
#include "fpdfsdk/cpdfsdk_helpers.h"
#include "public/fpdf_annot.h"
#include "public/fpdf_formfill.h"
#include "public/fpdf_save.h"
#include "public/fpdfview.h"

namespace {

struct MemFileWriter {
  FPDF_FILEWRITE base;
  std::vector<uint8_t> data;
};

int WriteBlockCallback(FPDF_FILEWRITE* self,
                       const void* data,
                       unsigned long size) {
  auto* writer = reinterpret_cast<MemFileWriter*>(self);
  const auto* bytes = static_cast<const uint8_t*>(data);
  writer->data.insert(writer->data.end(), bytes, bytes + size);
  return 1;
}

}  // namespace

extern "C" {

FPDF_EXPORT void FPDF_CALLCONV PDFiumExt_Init(void) {
  FPDF_LIBRARY_CONFIG config;
  std::memset(&config, 0, sizeof(config));
  config.version = 2;
  FPDF_InitLibraryWithConfig(&config);
}

FPDF_EXPORT void* FPDF_CALLCONV PDFiumExt_OpenFileWriter(void) {
  auto* writer = new MemFileWriter();
  std::memset(&writer->base, 0, sizeof(writer->base));
  writer->base.version = 1;
  writer->base.WriteBlock = &WriteBlockCallback;
  return writer;
}

FPDF_EXPORT int FPDF_CALLCONV PDFiumExt_GetFileWriterSize(void* ptr) {
  if (!ptr) return 0;
  return static_cast<int>(static_cast<MemFileWriter*>(ptr)->data.size());
}

FPDF_EXPORT int FPDF_CALLCONV PDFiumExt_GetFileWriterData(void* ptr,
                                                          void* buffer,
                                                          int size) {
  if (!ptr || !buffer || size <= 0) return 0;
  auto* writer = static_cast<MemFileWriter*>(ptr);
  const size_t n = static_cast<size_t>(size) < writer->data.size()
                       ? static_cast<size_t>(size)
                       : writer->data.size();
  std::memcpy(buffer, writer->data.data(), n);
  return static_cast<int>(n);
}

FPDF_EXPORT void FPDF_CALLCONV PDFiumExt_CloseFileWriter(void* ptr) {
  delete static_cast<MemFileWriter*>(ptr);
}

FPDF_EXPORT int FPDF_CALLCONV PDFiumExt_SaveAsCopy(FPDF_DOCUMENT doc,
                                                   void* writer_ptr) {
  if (!doc || !writer_ptr) return 0;
  auto* writer = static_cast<MemFileWriter*>(writer_ptr);
  writer->data.clear();
  return FPDF_SaveAsCopy(doc, &writer->base, 0);
}

FPDF_EXPORT void* FPDF_CALLCONV PDFiumExt_OpenFormFillInfo(void) {
  auto* info = new FPDF_FORMFILLINFO();
  std::memset(info, 0, sizeof(FPDF_FORMFILLINFO));
  info->version = 1;
  return info;
}

FPDF_EXPORT FPDF_FORMHANDLE FPDF_CALLCONV
PDFiumExt_InitFormFillEnvironment(FPDF_DOCUMENT doc, void* info_ptr) {
  if (!doc || !info_ptr) return nullptr;
  return FPDFDOC_InitFormFillEnvironment(
      doc, static_cast<FPDF_FORMFILLINFO*>(info_ptr));
}

FPDF_EXPORT FPDF_BOOL FPDF_CALLCONV EPDFAnnot_GetColor(FPDF_ANNOTATION annot,
                                                       FPDFANNOT_COLORTYPE type,
                                                       unsigned int* R,
                                                       unsigned int* G,
                                                       unsigned int* B) {
  if (!R || !G || !B) return false;
  CPDF_AnnotContext* pCtx = CPDFAnnotContextFromFPDFAnnotation(annot);
  if (!pCtx) return false;
  const CPDF_Dictionary* dict = pCtx->GetAnnotDict();
  if (!dict) return false;
  const char* key = (type == FPDFANNOT_COLORTYPE_InteriorColor) ? "IC" : "C";
  RetainPtr<const CPDF_Array> pColor = dict->GetArrayFor(key);
  if (!pColor) return false;
  CFX_Color color = fpdfdoc::CFXColorFromArray(*pColor);
  switch (color.nColorType) {
    case CFX_Color::Type::kRGB:
      *R = static_cast<unsigned int>(color.fColor1 * 255.f);
      *G = static_cast<unsigned int>(color.fColor2 * 255.f);
      *B = static_cast<unsigned int>(color.fColor3 * 255.f);
      return true;
    case CFX_Color::Type::kGray:
      *R = *G = *B = static_cast<unsigned int>(color.fColor1 * 255.f);
      return true;
    case CFX_Color::Type::kCMYK: {
      float k = color.fColor4;
      *R = static_cast<unsigned int>((1.f - color.fColor1) * (1.f - k) * 255.f);
      *G = static_cast<unsigned int>((1.f - color.fColor2) * (1.f - k) * 255.f);
      *B = static_cast<unsigned int>((1.f - color.fColor3) * (1.f - k) * 255.f);
      return true;
    }
    default:
      return false;
  }
}

FPDF_EXPORT unsigned int FPDF_CALLCONV
EPDFAnnot_GetObjectNumber(FPDF_ANNOTATION annot) {
  CPDF_AnnotContext* pCtx = CPDFAnnotContextFromFPDFAnnotation(annot);
  if (!pCtx) return 0;
  const CPDF_Dictionary* dict = pCtx->GetAnnotDict();
  return dict ? dict->GetObjNum() : 0;
}

}  // extern "C"

extern "C" {
using AnaraAssetLoaderFn = int (*)(int kind, int id);
void AnaraInternal_SetFontLoader(AnaraAssetLoaderFn fn);
void AnaraInternal_RegisterFont(int idx, const uint8_t* ptr, size_t len);
void AnaraInternal_SetCMapLoader(AnaraAssetLoaderFn fn);
int AnaraInternal_RegisterCMapPack(int cidset, const uint8_t* ptr, size_t len);

FPDF_EXPORT void FPDF_CALLCONV AnaraExt_SetAssetLoader(AnaraAssetLoaderFn fn) {
  AnaraInternal_SetFontLoader(fn);
  AnaraInternal_SetCMapLoader(fn);
}

FPDF_EXPORT void FPDF_CALLCONV AnaraExt_RegisterFont(int idx,
                                                     const uint8_t* ptr,
                                                     int len) {
  if (len > 0) AnaraInternal_RegisterFont(idx, ptr, static_cast<size_t>(len));
}

FPDF_EXPORT int FPDF_CALLCONV AnaraExt_RegisterCMapPack(int cidset,
                                                        const uint8_t* ptr,
                                                        int len) {
  if (len <= 0) return 0;
  return AnaraInternal_RegisterCMapPack(cidset, ptr, static_cast<size_t>(len));
}
}
