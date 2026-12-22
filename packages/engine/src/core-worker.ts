/// <reference lib="webworker" />
// Runs the viewer core off the main thread: the canvas is an OffscreenCanvas,
// so host-page work (React renders, layout) cannot delay a frame.

import { createCompositor } from "./compositor";
import { type CoreEvent, type CoreOptions, ViewerCore } from "./core";
import { type CoreInput, type CoreReply, replayInput } from "./core-input";
import type { Compositor } from "./gl";

function postEvent(e: CoreEvent) {
	if (e.type === "response" && e.result && typeof e.result === "object") {
		const r = e.result as { buf?: unknown; chars?: unknown };
		if (e.result instanceof Uint8Array && e.result.byteOffset === 0 && e.result.byteLength === e.result.buffer.byteLength) {
			self.postMessage(e, [e.result.buffer]);
			return;
		}
		if (r.buf instanceof ArrayBuffer) {
			self.postMessage(e, [r.buf]);
			return;
		}
		if (r.chars instanceof Int32Array && r.chars.byteOffset === 0 && r.chars.byteLength === r.chars.buffer.byteLength) {
			self.postMessage(e, [r.chars.buffer]);
			return;
		}
	}
	self.postMessage(e);
}

type Msg =
	| { t: "init"; canvas?: OffscreenCanvas; reuseCompositor?: boolean; ports: MessagePort[]; options: Partial<CoreOptions>; debug?: boolean; software?: boolean }
	/** pre-initialize a WebGL2 compositor on a detached OffscreenCanvas while idle in the standby pool */
	| { t: "warmup-gl"; canvas: OffscreenCanvas }
	/** reset the core for reuse by the next viewer without terminating this worker thread */
	| { t: "reset"; token: number; keepCompositor?: boolean }
	/** the viewer is destroyed: free GPU resources and ports, then exit */
	| { t: "dispose" }
	| CoreInput;

let core: ViewerCore | null = null;
let parkedGl: Compositor | null = null;
let parkedCanvas: OffscreenCanvas | null = null;
/** true after replying `core-need-canvas` until replacement `init` arrives, so pre-retry inputs aren't duplicated when the viewer replays `unconfirmed` */
let awaitingCanvas = false;
const pending: CoreInput[] = [];

const dropParkedGl = () => {
	parkedGl?.dispose();
	parkedGl = null;
	parkedCanvas = null;
};

const watchParkedGl = (gl: Compositor) => {
	gl.onLost = () => {
		if (parkedGl !== gl) return;
		dropParkedGl();
		reply({ t: "gl-lost" });
	};
};

const raf: (cb: (t: number) => void) => void =
	typeof self.requestAnimationFrame === "function"
		? (cb) => self.requestAnimationFrame(cb)
		: (cb) => setTimeout(() => cb(performance.now()), 1000 / 120);

const reply = (m: CoreReply, transfer: Transferable[] = []) => self.postMessage(m, transfer);

reply({ t: "boot" });

self.onmessage = (ev: MessageEvent<Msg | null>) => {
	const m = ev.data;
	// extensions that wrap Worker post their own messages (null, strings) to every worker
	if (!m || typeof m !== "object") return;
	if (m.t === "warmup-gl") {
		if (core || parkedGl) return;
		try {
			const gl = createCompositor(m.canvas, "webgl2", false);
			if (gl.kind === "webgl2" && gl.park?.()) {
				parkedGl = gl;
				parkedCanvas = m.canvas;
				watchParkedGl(gl);
			} else {
				gl.dispose();
				reply({ t: "gl-lost" });
			}
		} catch {
			reply({ t: "gl-lost" });
		}
		return;
	}
	if (m.t === "reset") {
		const kept = core?.dispose(!!m.keepCompositor) ?? null;
		core = null;
		awaitingCanvas = false;
		pending.length = 0;
		if (kept && kept.kind === "webgl2" && parkedCanvas) {
			parkedGl = kept;
			watchParkedGl(kept);
		} else {
			kept?.dispose();
			dropParkedGl();
			if (m.keepCompositor) reply({ t: "gl-lost" });
		}
		reply({ t: "reset-done", token: m.token });
		return;
	}
	if (m.t === "dispose") {
		core?.dispose();
		core = null;
		awaitingCanvas = false;
		dropParkedGl();
		pending.length = 0;
		self.close();
		return;
	}
	if (m.t === "init") {
		awaitingCanvas = false;
		const t0 = performance.now();
		if (m.reuseCompositor) {
			const healthy = parkedGl !== null && parkedCanvas !== null && (parkedGl.isHealthy ? parkedGl.isHealthy() : !parkedGl.lost);
			const kindOk = parkedGl !== null && (m.options.compositor === undefined || m.options.compositor === "auto" || m.options.compositor === parkedGl.kind);
			if (!healthy || !kindOk) {
				dropParkedGl();
				pending.length = 0;
				awaitingCanvas = true;
				reply({ t: "core-need-canvas", ports: m.ports }, m.ports);
				return;
			}
		}
		let reused: Compositor | null = null;
		try {
			let targetCanvas: OffscreenCanvas;
			if (m.reuseCompositor && parkedGl && parkedCanvas) {
				targetCanvas = parkedCanvas;
				reused = parkedGl;
				parkedGl = null;
			} else {
				dropParkedGl();
				if (!m.canvas) throw new Error("lector-engine: missing offscreen canvas for compositor init");
				targetCanvas = m.canvas;
				parkedCanvas = m.canvas;
			}
			core = new ViewerCore(targetCanvas, m.ports, postEvent, raf, m.options, m.software, reused);
			// Debugging and benches only (the viewer passes globalThis.__lectorEngineDebug).
			if (m.debug) (self as unknown as { __core: ViewerCore }).__core = core;
		} catch (err) {
			reused?.dispose();
			dropParkedGl();
			// The ports are still unused: the viewer starts the core on a main-thread canvas with them.
			self.onmessage = null;
			pending.length = 0;
			reply({ t: "core-failed", reason: String((err as Error)?.message ?? err), ports: m.ports }, m.ports);
			return;
		}
		reply({ t: "core-started", glInitMs: performance.now() - t0 });
		for (const p of pending.splice(0)) replayInput(core, p);
		return;
	}
	if (!core) {
		if (!awaitingCanvas) pending.push(m);
	} else replayInput(core, m);
};
