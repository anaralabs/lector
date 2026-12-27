// Generates src/pdfium/pdfium-modern.{js,d.ts,json} from the Emscripten 4
// build produced by scripts/build-pdfium-modern.sh.
//
//   node scripts/pdfium-modern.mjs --raw-mjs <path> --wasm <path> --assets <dir>
//
// Strips Node-only dynamic `import("module")` and `new URL(..., import.meta.url)`
// from the Emscripten glue so raster-worker.js remains a standalone IIFE bundle
// with zero sibling imports, and wraps the 104 PDFium functions + 3 lazy-asset
// hooks to match src/pdfium/pdfium.d.ts (`Pdfium`).
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256, usedApi } from "./pdfium.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src/pdfium");
const assetsOutDir = join(outDir, "assets");

export const PDFIUM_MODERN_UPSTREAM = {
	pdfium: "8d9f8aba18d48f3433103eae6851cde525821a26",
	build: "ea8025d38ce87efc45b6fded51b634657194fc6e",
	libyuv: "8fde69a1903629131d371cc072e6409cbe646014",
	emsdk: "4.0.0",
	emsdkCommit: "8a318c8b9a41a21936328f0fdff3498d46b7b518",
};

/** Lazy asset keys bundled alongside pdfium-modern.wasm (4 core Latin fonts 0,4,5,8 are inlined). */
const FONT_AND_CMAP_ASSETS = [
	"cmap-gb1",
	"cmap-cns1",
	"cmap-japan1",
	"cmap-korea1",
	"font-1",
	"font-2",
	"font-3",
	"font-6",
	"font-7",
	"font-9",
	"font-10",
	"font-11",
	"font-12",
	"font-13",
	"font-14",
	"font-15",
];

// The separate split step adds the cold module after the Emscripten build.
export const PDFIUM_MODERN_ASSETS = [...FONT_AND_CMAP_ASSETS, "pdfium-modern-cold"];

/** The 6 used PDFium functions with a UTF-8 `const char*` parameter (at arg index 1). */
const STRING_ARG_API = new Set([
	"FPDF_GetMetaText",
	"FPDF_LoadCustomDocument",
	"FPDFAnnot_GetLinkedAnnot",
	"FPDFAnnot_GetNumberValue",
	"FPDFAnnot_GetStringValue",
	"FPDFAnnot_HasKey",
]);

/** Used PDFium functions returning `FPDF_BOOL` (coerced to JS boolean to match EmbedPDF's `Pdfium` type). */
const BOOL_RET_API = new Set([
	"EPDFAnnot_GetColor",
	"FORM_ForceToKillFocus",
	"FORM_OnChar",
	"FORM_OnLButtonDown",
	"FORM_OnLButtonUp",
	"FORM_OnMouseMove",
	"FORM_SelectAllText",
	"FORM_SetFocusedAnnot",
	"FORM_SetIndexSelected",
	"FPDF_GetFileVersion",
	"FPDF_GetPageSizeByIndexF",
	"FPDF_PageToDevice",
	"FPDFAnnot_GetAttachmentPoints",
	"FPDFAnnot_GetColor",
	"FPDFAnnot_GetFontSize",
	"FPDFAnnot_GetNumberValue",
	"FPDFAnnot_GetRect",
	"FPDFAnnot_HasKey",
	"FPDFAnnot_SetFlags",
	"FPDFBitmap_FillRect",
	"FPDFDest_GetLocationInPage",
	"FPDFImageObj_GetImageMetadata",
	"FPDFLink_Enumerate",
	"FPDFLink_GetAnnotRect",
	"FPDFPageObj_GetBounds",
	"FPDFPageObj_GetMatrix",
	"FPDFText_GetLooseCharBox",
]);

export const ANARA_EXT_API = ["AnaraExt_SetAssetLoader", "AnaraExt_RegisterFont", "AnaraExt_RegisterCMapPack"];

let crcTable;
export function crc32(bytes) {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
	}
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function edit(source, pattern, replace, what) {
	let count = 0;
	const result = source.replace(pattern, (...args) => {
		count++;
		return typeof replace === "function" ? replace(...args) : replace;
	});
	if (count < 1) throw new Error(`scripts/pdfium-modern.mjs: ${what} not found in raw Emscripten glue`);
	return result;
}

function parseArgs(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--raw-mjs") args.rawMjs = argv[++i];
		else if (a === "--wasm") args.wasm = argv[++i];
		else if (a === "--assets") args.assets = argv[++i];
	}
	return args;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const rawMjsPath = args.rawMjs;
	if (!rawMjsPath) throw new Error("usage: node scripts/pdfium-modern.mjs --raw-mjs <path> [--wasm <path>] [--assets <dir>]");
	const used = usedApi();

	if (args.wasm) {
		copyFileSync(args.wasm, join(outDir, "pdfium-modern.wasm"));
	}
	if (args.assets) {
		mkdirSync(assetsOutDir, { recursive: true });
		for (const key of FONT_AND_CMAP_ASSETS) {
			copyFileSync(join(args.assets, `${key}.bin`), join(assetsOutDir, `${key}.bin`));
		}
	}

	const wasm = readFileSync(join(outDir, "pdfium-modern.wasm"));
	let raw = readFileSync(rawMjsPath, "utf8");

	// Strip Node dynamic `import("module")` and `new URL("pdfium-modern.raw.wasm", import.meta.url)`
	// so tsup/Vite bundles raster-worker.js cleanly with zero Node builtins or duplicate wasm assets.
	raw = edit(
		raw,
		/if\(ENVIRONMENT_IS_NODE\)\{const\{createRequire\}=await import\("module"\);var require=createRequire\("\/"\)\}/,
		"",
		"Node createRequire dynamic import",
	);
	raw = edit(
		raw,
		/if\(ENVIRONMENT_IS_NODE\)\{var fs=require\("fs"\);[\s\S]*?quit_=\(status,toThrow\)=>\{process\.exitCode=status;throw toThrow\}\}/,
		"if(false){}",
		"Node fs/path branch",
	);
	raw = edit(
		raw,
		/return new URL\("[^"]+\.wasm",import\.meta\.url\)\.href/,
		'return "pdfium-modern.wasm"',
		"default wasm URL",
	);
	// Emscripten 4 awaits `createWasm()` before binding `Module["_FPDF_*"] = wasmExports[...]`.
	// Support callers that return `{}` from `instantiateWasm(imports, receive)` and invoke `receive` asynchronously.
	raw = edit(
		raw,
		/if\(Module\["instantiateWasm"\]\)\{try\{return Module\["instantiateWasm"\]\(info,receiveInstance\)\}catch\(e\)\{err\(`Module\.instantiateWasm callback failed with error: \$\{e\}`\);readyPromiseReject\(e\)\}\}/,
		'if(Module["instantiateWasm"]){try{return await new Promise((res,rej)=>{var done=false;var cb=(inst,mod)=>{var exp=receiveInstance(inst,mod);if(!done){done=true;res(exp)}return exp};var r=Module["instantiateWasm"](info,cb);if(r&&typeof r.then=="function"){r.then(v=>{if(!done&&v&&Object.keys(v).length>0){done=true;res(v)}},rej)}else if(r&&!done&&Object.keys(r).length>0){done=true;res(r)}})}catch(e){err(`Module.instantiateWasm callback failed with error: ${e}`);readyPromiseReject(e)}}',
		"async instantiateWasm callback bridge",
	);
	raw = edit(raw, /\nexport default Module;\s*$/, "\n", "default export");

	// Confirm every required PDFium API and AnaraExt hook exists in the raw glue.
	for (const name of [...used, ...ANARA_EXT_API]) {
		if (!raw.includes(`Module["_${name}"]=`)) {
			throw new Error(`scripts/pdfium-modern.mjs: missing export _${name} in ${rawMjsPath}`);
		}
	}

	const assetManifest = {};
	const assetIntegrity = {};
	const filesOnDisk = new Set(readdirSync(assetsOutDir));
	for (const key of FONT_AND_CMAP_ASSETS) {
		const file = `${key}.bin`;
		if (!filesOnDisk.has(file)) throw new Error(`scripts/pdfium-modern.mjs: missing ${file} in ${assetsOutDir}`);
		const bytes = readFileSync(join(assetsOutDir, file));
		const crc = crc32(bytes);
		assetManifest[key] = { file, bytes: bytes.length, crc32: crc, sha256: sha256(bytes) };
		assetIntegrity[key] = [bytes.length, crc];
	}

	const wrapper = `
export const ASSET_INTEGRITY = ${JSON.stringify(assetIntegrity)};
const API_NAMES = ${JSON.stringify(used)};
const STRING_ARG = new Set(${JSON.stringify([...STRING_ARG_API])});
const BOOL_RET = new Set(${JSON.stringify([...BOOL_RET_API])});

function wrapStringArg(m, fn, boolRet) {
	return (a, str, ...rest) => {
		const sp = m.stackSave();
		try {
			const ptr = str === null || str === undefined || str === 0 ? 0 : m.stringToUTF8OnStack(String(str));
			const r = fn(a, ptr, ...rest);
			return boolRet ? !!r : r;
		} finally {
			m.stackRestore(sp);
		}
	};
}

function wrapBool(fn) {
	return (...args) => !!fn(...args);
}

export async function init(moduleOverrides = {}) {
	const m = await Module(moduleOverrides);
	m.wasmExports = { malloc: m._malloc, free: m._free };
	const wrapped = {
		pdfium: m,
		AnaraExt_SetAssetLoader: m._AnaraExt_SetAssetLoader,
		AnaraExt_RegisterFont: m._AnaraExt_RegisterFont,
		AnaraExt_RegisterCMapPack: m._AnaraExt_RegisterCMapPack,
	};
	for (const name of API_NAMES) {
		const fn = m["_" + name];
		if (STRING_ARG.has(name)) {
			wrapped[name] = wrapStringArg(m, fn, BOOL_RET.has(name));
		} else if (BOOL_RET.has(name)) {
			wrapped[name] = wrapBool(fn);
		} else {
			wrapped[name] = fn;
		}
	}
	return wrapped;
}
`;

	const header = `// Generated by scripts/pdfium-modern.mjs from upstream PDFium ${PDFIUM_MODERN_UPSTREAM.pdfium.slice(0, 12)} (BSD-3-Clause/Apache-2.0) + Emscripten ${PDFIUM_MODERN_UPSTREAM.emsdk}. Do not edit.\n`;
	writeFileSync(join(outDir, "pdfium-modern.js"), header + raw + wrapper);

	writeFileSync(
		join(outDir, "pdfium-modern.d.ts"),
		`${header}import type { PdfiumModule } from "@embedpdf/pdfium";
import type { Pdfium } from "./pdfium.js";

export type ModernPdfium = Pdfium & {
	AnaraExt_SetAssetLoader(fnPtr: number): void;
	AnaraExt_RegisterFont(idx: number, ptr: number, len: number): void;
	AnaraExt_RegisterCMapPack(cidset: number, ptr: number, len: number): number;
};

/** Exact [byteLength, unsigned IEEE CRC32] for each bundled lazy asset key. */
export declare const ASSET_INTEGRITY: Readonly<Record<string, readonly [number, number]>>;

export declare function init(moduleOverrides: Partial<PdfiumModule>): Promise<ModernPdfium>;
`,
	);

	const manifest = {
		upstream: PDFIUM_MODERN_UPSTREAM,
		features: [
			"mutable-globals",
			"sign-ext",
			"nontrapping-float-to-int",
			"bulk-memory",
			"simd128",
			"exception-handling-legacy",
			"reference-types",
			"multivalue",
		],
		inlinedFonts: [0, 4, 5, 8],
		wasmBytes: wasm.length,
		sha256: sha256(wasm),
		glueSha256: sha256(readFileSync(join(outDir, "pdfium-modern.js"))),
		api: used,
		extApi: ANARA_EXT_API,
		assets: assetManifest,
	};
	writeFileSync(join(outDir, "pdfium-modern.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	console.info(`pdfium-modern: ${used.length} API + ${ANARA_EXT_API.length} ext hooks, wasm=${wasm.length} bytes, assets=${FONT_AND_CMAP_ASSETS.length}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
