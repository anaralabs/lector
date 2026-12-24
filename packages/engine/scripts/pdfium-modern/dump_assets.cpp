#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

#define UNOWNED_PTR_EXCLUSION
#include "core/fxge/fontdata/chromefontdata/chromefontdata.h"
#include "core/fpdfapi/cmaps/fpdf_cmaps.h"
#include "core/fpdfapi/cmaps/GB1/cmaps_gb1.h"
#include "core/fpdfapi/cmaps/CNS1/cmaps_cns1.h"
#include "core/fpdfapi/cmaps/Japan1/cmaps_japan1.h"
#include "core/fpdfapi/cmaps/Korea1/cmaps_korea1.h"

static void write_u32(std::vector<uint8_t>& out, uint32_t v) {
  out.push_back(v & 0xff);
  out.push_back((v >> 8) & 0xff);
  out.push_back((v >> 16) & 0xff);
  out.push_back((v >> 24) & 0xff);
}
static void write_u16(std::vector<uint8_t>& out, uint16_t v) {
  out.push_back(v & 0xff);
  out.push_back((v >> 8) & 0xff);
}
static void write_bytes(std::vector<uint8_t>& out, const void* p, size_t n) {
  const auto* b = static_cast<const uint8_t*>(p);
  out.insert(out.end(), b, b + n);
}
static void save(const std::string& path, const std::vector<uint8_t>& buf) {
  std::ofstream f(path, std::ios::binary);
  f.write(reinterpret_cast<const char*>(buf.data()), buf.size());
  std::printf("wrote %s (%zu B)\n", path.c_str(), buf.size());
}

static void dump_cmap(const std::string& path,
                      const fxcmap::CMap* cmaps, size_t cmap_count,
                      const uint16_t* to_unicode, size_t to_unicode_count) {
  std::vector<uint8_t> out;
  write_u32(out, static_cast<uint32_t>(cmap_count));
  write_u32(out, static_cast<uint32_t>(to_unicode_count));
  write_bytes(out, to_unicode, to_unicode_count * sizeof(uint16_t));
  for (size_t i = 0; i < cmap_count; i++) {
    const auto& c = cmaps[i];
    uint16_t name_len = static_cast<uint16_t>(std::strlen(c.name_));
    write_u16(out, name_len);
    write_u16(out, c.word_count_);
    write_u16(out, c.dword_count_);
    out.push_back(c.word_map_type_ == fxcmap::CMap::Type::kRange ? 1 : 0);
    out.push_back(static_cast<uint8_t>(c.use_offset_));
    write_bytes(out, c.name_, name_len);
    size_t word_u16s = static_cast<size_t>(c.word_count_) *
                       (c.word_map_type_ == fxcmap::CMap::Type::kRange ? 3 : 2);
    if (word_u16s > 0) write_bytes(out, c.word_map_, word_u16s * sizeof(uint16_t));
    if (c.dword_count_ > 0) write_bytes(out, c.dword_map_, c.dword_count_ * sizeof(fxcmap::DWordCIDMap));
  }
  save(path, out);
}

int main(int argc, char** argv) {
  std::string out_dir = argc > 1 ? argv[1] : ".";
  if (!out_dir.empty() && out_dir.back() == '/') out_dir.pop_back();
  struct Span { const uint8_t* ptr; size_t len; };
  Span fonts[16] = {
    {kFoxitFixedFontData.data(), kFoxitFixedFontData.size()},
    {kFoxitFixedBoldFontData.data(), kFoxitFixedBoldFontData.size()},
    {kFoxitFixedBoldItalicFontData.data(), kFoxitFixedBoldItalicFontData.size()},
    {kFoxitFixedItalicFontData.data(), kFoxitFixedItalicFontData.size()},
    {kFoxitSansFontData.data(), kFoxitSansFontData.size()},
    {kFoxitSansBoldFontData.data(), kFoxitSansBoldFontData.size()},
    {kFoxitSansBoldItalicFontData.data(), kFoxitSansBoldItalicFontData.size()},
    {kFoxitSansItalicFontData.data(), kFoxitSansItalicFontData.size()},
    {kFoxitSerifFontData.data(), kFoxitSerifFontData.size()},
    {kFoxitSerifBoldFontData.data(), kFoxitSerifBoldFontData.size()},
    {kFoxitSerifBoldItalicFontData.data(), kFoxitSerifBoldItalicFontData.size()},
    {kFoxitSerifItalicFontData.data(), kFoxitSerifItalicFontData.size()},
    {kFoxitSymbolFontData.data(), kFoxitSymbolFontData.size()},
    {kFoxitDingbatsFontData.data(), kFoxitDingbatsFontData.size()},
    {kFoxitSansMMFontData.data(), kFoxitSansMMFontData.size()},
    {kFoxitSerifMMFontData.data(), kFoxitSerifMMFontData.size()},
  };
  // Inlined core Latin fonts (0=Courier, 4=Helvetica, 5=Helvetica-Bold, 8=Times-Roman) live inside pdfium-modern.wasm.
  for (int i = 0; i < 16; i++) {
    if (i == 0 || i == 4 || i == 5 || i == 8) continue;
    std::vector<uint8_t> single(fonts[i].ptr, fonts[i].ptr + fonts[i].len);
    save(out_dir + "/font-" + std::to_string(i) + ".bin", single);
  }

  dump_cmap(out_dir + "/cmap-gb1.bin",
            fxcmap::kGB1_cmaps, std::size(fxcmap::kGB1_cmaps),
            fxcmap::kGB1CID2Unicode_5, std::size(fxcmap::kGB1CID2Unicode_5));
  dump_cmap(out_dir + "/cmap-cns1.bin",
            fxcmap::kCNS1_cmaps, std::size(fxcmap::kCNS1_cmaps),
            fxcmap::kCNS1CID2Unicode_5, std::size(fxcmap::kCNS1CID2Unicode_5));
  dump_cmap(out_dir + "/cmap-japan1.bin",
            fxcmap::kJapan1_cmaps, std::size(fxcmap::kJapan1_cmaps),
            fxcmap::kJapan1CID2Unicode_4, std::size(fxcmap::kJapan1CID2Unicode_4));
  dump_cmap(out_dir + "/cmap-korea1.bin",
            fxcmap::kKorea1_cmaps, std::size(fxcmap::kKorea1_cmaps),
            fxcmap::kKorea1CID2Unicode_2, std::size(fxcmap::kKorea1CID2Unicode_2));
  return 0;
}
