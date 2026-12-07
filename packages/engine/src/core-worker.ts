/// <reference lib="webworker" />
// Runs the viewer core off the main thread: the canvas is an OffscreenCanvas,
// so host-page work (React renders, layout) cannot delay a frame.

import { type CoreEvent, type CoreOptions, ViewerCore } from "./core";
import { type CoreInput, type CoreReply, replayInput } from "./core-input";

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
	| { t: "init"; canvas: OffscreenCanvas; ports: MessagePort[]; options: Partial<CoreOptions>; debug?: boolean; software?: boolean }
	/** reset the core for reuse by the next viewer without terminating this worker thread */
	| { t: "reset"; token: number }
	/** the viewer is destroyed: free GPU resources and ports, then exit */
	| { t: "dispose" }
	| CoreInput;

let core: ViewerCore | null = null;
const pending: CoreInput[] = [];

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
	if (m.t === "reset") {
		core?.dispose();
		core = null;
		pending.length = 0;
		reply({ t: "reset-done", token: m.token });
		return;
	}
	if (m.t === "dispose") {
		core?.dispose();
		core = null;
		pending.length = 0;
		self.close();
		return;
	}
	if (m.t === "init") {
		const t0 = performance.now();
		try {
			core = new ViewerCore(m.canvas, m.ports, postEvent, raf, m.options, m.software);
			// Debugging and benches only (the viewer passes globalThis.__lectorEngineDebug).
			if (m.debug) (self as unknown as { __core: ViewerCore }).__core = core;
		} catch (err) {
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
	if (!core) pending.push(m);
	else replayInput(core, m);
};
