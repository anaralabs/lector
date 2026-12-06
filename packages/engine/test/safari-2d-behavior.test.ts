import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);
const { ViewerCore } = await import("../src/core.ts");

class FakePort {
	sent: Record<string, unknown>[] = [];
	onmessage: ((ev: MessageEvent) => void) | null = null;
	postMessage(msg: Record<string, unknown>) {
		this.sent.push(msg);
	}
	reply(data: Record<string, unknown>) {
		this.onmessage?.({ data } as MessageEvent);
	}
	close() {}
}

function fakeGlCanvas() {
	const gl = new Proxy(
		{
			COLOR_BUFFER_BIT: 0x4000,
			TEXTURE_2D: 0x0de1,
			RGBA: 0x1908,
			UNSIGNED_BYTE: 0x1401,
			TEXTURE_MIN_FILTER: 0x2801,
			TEXTURE_MAG_FILTER: 0x2800,
			TEXTURE_WRAP_S: 0x2802,
			TEXTURE_WRAP_T: 0x2803,
			LINEAR: 0x2601,
			CLAMP_TO_EDGE: 0x812f,
			VERTEX_SHADER: 0x8b31,
			FRAGMENT_SHADER: 0x8b30,
			ARRAY_BUFFER: 0x8892,
			STATIC_DRAW: 0x88e4,
			TRIANGLE_STRIP: 0x0005,
			BLEND: 0x0be2,
			SRC_ALPHA: 0x0302,
			ONE_MINUS_SRC_ALPHA: 0x0303,
			ONE: 1,
			COMPILE_STATUS: 0x8b81,
			LINK_STATUS: 0x8b82,
			MAX_TEXTURE_SIZE: 0x0d33,
			UNPACK_ALIGNMENT: 0x0cf5,
			drawingBufferWidth: 800,
			drawingBufferHeight: 600,
			createShader: () => ({}),
			createProgram: () => ({}),
			createBuffer: () => ({}),
			createTexture: () => ({}),
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			getParameter: () => 4096,
			isContextLost: () => false,
		} as Record<string, unknown>,
		{
			get(target, key) {
				if (key in target) return target[key as string];
				return () => {};
			},
		},
	);
	return {
		width: 800,
		height: 600,
		addEventListener() {},
		removeEventListener() {},
		getContext(kind: string) {
			return kind === "webgl2" ? gl : null;
		},
	};
}

const TILE_BYTES = 512 * 512 * 4; // 1 MiB

test("ViewerCore prevents idle upload-budget ghost growth and caps motion bursts on worker and main-thread compositors", () => {
	const port = new FakePort();
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		() => {},
		() => {},
		{ compositor: "webgl2", initialZoom: 1 },
	);
	try {
		core.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
		port.reply({
			t: "opened",
			pageCount: 2,
			sizes: [
				[0, 612, 792],
				[1, 612, 792],
			],
			info: { pageCount: 2, encrypted: false, hasForm: false },
		});
		const internal = core as unknown as {
			frameId: number;
			lastFrame: number;
			wantedAt: number;
			uploadPeak: number;
			dirty: boolean;
			arrived: { tile: { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }; pixels: Uint8Array; baked?: boolean }[];
			tiles: Map<string, { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }>;
			frame(now: number): void;
			uploadArrived(visible: number[], moving: boolean): void;
			recordFrame(now: number): void;
		};

		// Simulate 80 on-time idle frames: origin/main ghost-grew uploadBudget to 64 MiB.
		let t = 1000;
		internal.lastFrame = t;
		for (let i = 0; i < 80; i++) {
			internal.wantedAt = internal.lastFrame;
			internal.dirty = true;
			t += 16.6;
			internal.frame(t);
		}

		// Queue 12 visible 512x512 (1 MiB) arrived tiles during motion:
		// must stay capped at <= 4 MiB, NOT flush all 12 MiB in one frame.
		internal.uploadPeak = 0;
		for (let i = 0; i < 12; i++) {
			const key = `0:2:${i * 512}:0:b`;
			const tile = { key, page: 0, scale: 2, x: i * 512, y: 0, w: 512, h: 512, tex: null, arrived: true, lastUsed: 0, lastWanted: internal.frameId, bakeTag: "" };
			internal.tiles.set(key, tile);
			internal.arrived.push({ tile, pixels: new Uint8Array(TILE_BYTES) });
		}
		internal.uploadArrived([0], true);
		assert.ok(
			internal.uploadPeak <= 4 * TILE_BYTES,
			`motion burst after 80 idle frames must stay capped at <= 4 MiB, got ${(internal.uploadPeak / 1048576).toFixed(1)} MiB`,
		);
		assert.equal(internal.arrived.length, 8);

		// A non-continuous 450ms stall after that upload backs off next frame's budget to <= 2 MiB.
		internal.wantedAt = t + 10;
		t += 450;
		internal.recordFrame(t);
		internal.lastFrame = t;
		internal.uploadPeak = 0;
		internal.uploadArrived([0], false);
		assert.ok(
			internal.uploadPeak <= 2 * TILE_BYTES,
			`non-continuous 450ms stall must back off budget to <= 2 MiB, got ${(internal.uploadPeak / 1048576).toFixed(1)} MiB`,
		);
	} finally {
		core.dispose();
	}

	// Main-thread WebGL2 compositor (where `document` exists) starts paced at 2 MiB/frame.
	const prevDoc = (globalThis as Record<string, unknown>).document;
	(globalThis as Record<string, unknown>).document = {};
	try {
		const mainPort = new FakePort();
		const mainCore = new ViewerCore(
			fakeGlCanvas() as unknown as HTMLCanvasElement,
			[mainPort as unknown as MessagePort],
			() => {},
			() => {},
			{ compositor: "webgl2", initialZoom: 1 },
		);
		try {
			mainCore.handle({ type: "resize", w: 800, h: 600, dpr: 2 });
			mainPort.reply({ t: "opened", pageCount: 1, sizes: [[0, 612, 792]], info: { pageCount: 1, encrypted: false, hasForm: false } });
			const m = mainCore as unknown as {
				frameId: number;
				uploadPeak: number;
				arrived: { tile: { key: string; page: number; scale: number; x: number; y: number; w: number; h: number; tex: unknown; arrived: boolean; lastUsed: number; lastWanted: number; bakeTag?: string }; pixels: Uint8Array }[];
				tiles: Map<string, unknown>;
				uploadArrived(visible: number[], moving: boolean): void;
			};
			for (let i = 0; i < 6; i++) {
				const key = `0:2:${i * 512}:0:main`;
				const tile = { key, page: 0, scale: 2, x: i * 512, y: 0, w: 512, h: 512, tex: null, arrived: true, lastUsed: 0, lastWanted: m.frameId, bakeTag: "" };
				m.tiles.set(key, tile);
				m.arrived.push({ tile, pixels: new Uint8Array(TILE_BYTES) });
			}
			m.uploadArrived([0], false);
			assert.equal(m.uploadPeak, 2 * TILE_BYTES, "main-thread compositor must cap initial burst at 2 MiB/frame");
		} finally {
			mainCore.dispose();
		}
	} finally {
		if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
		else (globalThis as Record<string, unknown>).document = prevDoc;
	}
});
