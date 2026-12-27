// Runs after tsup (not in its onSuccess, which races the d.ts build's clean).
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { PDFIUM_MODERN_ASSETS } from "./pdfium-modern.mjs";

const require = createRequire(import.meta.url);

// The PDFium wasm trimmed to the functions the engine calls (scripts/pdfium.mjs).
// vite-wasm.js imports it, so it lives next to raster-worker.js.
await copyFile("src/pdfium/pdfium.wasm", "dist/pdfium.wasm");
await copyFile("src/pdfium/pdfium-modern.wasm", "dist/pdfium-modern.wasm");
await mkdir("dist/pdfium-assets", { recursive: true });
for (const key of PDFIUM_MODERN_ASSETS) {
	await copyFile(`src/pdfium/assets/${key}.bin`, `dist/pdfium-assets/${key}.bin`);
}

// The same PDFium as plain JS (Binaryen wasm2js) for browsers with WebAssembly off, e.g. Safari's Lockdown Mode.
// The raster worker imports it and calls asmFunc with the glue's imports, as instantiating the wasm would.
const wasm2js = join(dirname(require.resolve("binaryen/package.json")), "bin/wasm2js");
const asm = execFileSync(process.execPath, [wasm2js, "dist/pdfium.wasm", "--mvp-features", "--enable-sign-ext", "--enable-mutable-globals", "--enable-bulk-memory", "-O2"], { maxBuffer: 1 << 30 }).toString();
const tail = asm.indexOf("\nvar retasmFunc = asmFunc(");
if (tail < 0 || !asm.includes("function asmFunc(imports)")) throw new Error("postbuild: unexpected wasm2js output");
await writeFile("dist/pdfium.asm.js", `${asm.slice(0, tail).replace(/^import \* as \w+ from '[\w-]+';\n/gm, "")}\nexport { asmFunc };\n`);
// PDFium's binary and EmbedPDF's glue ship under their own licenses (see THIRD_PARTY_NOTICES.md).
const pdfiumDir = dirname(dirname(require.resolve("@embedpdf/pdfium/pdfium.wasm")));
await copyFile(join(pdfiumDir, "LICENSE.pdfium"), "dist/LICENSE.pdfium");
await copyFile(join(pdfiumDir, "LICENSE"), "dist/LICENSE.embedpdf");

// Vite-only asset URLs. Not bundled by tsup: the consumer's Vite resolves these
// queries and emits the workers and the wasm as same-origin assets.
const assetImports = PDFIUM_MODERN_ASSETS.map((key) => `import ${key.replaceAll("-", "_")} from "./pdfium-assets/${key}.bin?url";`).join("\n");
const assetEntries = PDFIUM_MODERN_ASSETS.map((key) => `\t"${key}": ${key.replaceAll("-", "_")},`).join("\n");
await writeFile(
	"dist/vite-wasm.js",
	`// Vite-only asset URLs: the PDFium wasm and the bundled worker scripts.
// Pass as \`wasmUrl\` / \`modernWasmUrl\` / \`pdfiumAssets\` / \`workerUrls\` to createViewer or <LectorView>.
import core from "./core-worker.js?worker&url";
import raster from "./raster-worker.js?worker&url";
${assetImports}

export { default } from "./pdfium.wasm?url";
export { default as modernWasmUrl } from "./pdfium-modern.wasm?url";
export { default as pdfiumJsUrl } from "./pdfium.asm.js?url";
export const pdfiumAssets = {
${assetEntries}
};
export const workerUrls = { raster, core };
`,
);
await writeFile(
	"dist/vite-wasm.d.ts",
	`/** URL of the universal PDFium wasm, emitted by Vite as a same-origin asset. */
declare const wasmUrl: string;
export default wasmUrl;
/** URL of the modern PDFium wasm (EH + SIMD128 + libyuv + lazy code, CJK and font assets), emitted by Vite as a same-origin asset. */
export declare const modernWasmUrl: string;
/** Per-asset URL map of the cold module, CJK CMaps and secondary fallback fonts for \`modernWasmUrl\`. */
export declare const pdfiumAssets: Readonly<Record<string, string>>;
/** URLs of the engine's worker scripts, bundled by Vite. */
export declare const workerUrls: { raster: string; core: string };
/** URL of PDFium compiled to plain JS, for browsers with WebAssembly off. */
export declare const pdfiumJsUrl: string;
`,
);
// esbuild drops module directives when bundling; React Server Components need
// the client boundary on the react entry.
const react = await readFile("dist/react.js", "utf8");
if (!react.startsWith('"use client"')) await writeFile("dist/react.js", `"use client";\n${react}`);

console.info("postbuild: dist/pdfium.wasm, dist/pdfium-modern.wasm, dist/pdfium-assets/*.bin, dist/pdfium.asm.js, dist/LICENSE.pdfium, dist/LICENSE.embedpdf, dist/vite-wasm.js, dist/vite-wasm.d.ts");
