// Vite-only asset URLs: the PDFium wasm and the bundled worker scripts.
// Pass as `wasmUrl` / `modernWasmUrl` / `pdfiumAssets` / `workerUrls` (needed when assets are served cross-origin).
import core from "./core-worker.ts?worker&url";
import raster from "./raster-worker.ts?worker&url";
import cmap_cns1 from "./pdfium/assets/cmap-cns1.bin?url";
import cmap_gb1 from "./pdfium/assets/cmap-gb1.bin?url";
import cmap_japan1 from "./pdfium/assets/cmap-japan1.bin?url";
import cmap_korea1 from "./pdfium/assets/cmap-korea1.bin?url";
import font_1 from "./pdfium/assets/font-1.bin?url";
import font_10 from "./pdfium/assets/font-10.bin?url";
import font_11 from "./pdfium/assets/font-11.bin?url";
import font_12 from "./pdfium/assets/font-12.bin?url";
import font_13 from "./pdfium/assets/font-13.bin?url";
import font_14 from "./pdfium/assets/font-14.bin?url";
import font_15 from "./pdfium/assets/font-15.bin?url";
import font_2 from "./pdfium/assets/font-2.bin?url";
import font_3 from "./pdfium/assets/font-3.bin?url";
import font_6 from "./pdfium/assets/font-6.bin?url";
import font_7 from "./pdfium/assets/font-7.bin?url";
import font_9 from "./pdfium/assets/font-9.bin?url";
import pdfium_modern_cold from "./pdfium/assets/pdfium-modern-cold.bin?url";

export { default } from "./pdfium/pdfium.wasm?url";
export { default as modernWasmUrl } from "./pdfium/pdfium-modern.wasm?url";
export const pdfiumAssets: Readonly<Record<string, string>> = {
	"cmap-gb1": cmap_gb1,
	"cmap-cns1": cmap_cns1,
	"cmap-japan1": cmap_japan1,
	"cmap-korea1": cmap_korea1,
	"font-1": font_1,
	"font-2": font_2,
	"font-3": font_3,
	"font-6": font_6,
	"font-7": font_7,
	"font-9": font_9,
	"font-10": font_10,
	"font-11": font_11,
	"font-12": font_12,
	"font-13": font_13,
	"font-14": font_14,
	"font-15": font_15,
	"pdfium-modern-cold": pdfium_modern_cold,
};
export const workerUrls = { raster, core };
