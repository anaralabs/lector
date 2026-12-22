// WebGL2 dark mode: photo boxes must be known on the first frame that draws a page, so photos never show
// tone-mapped (inverted) for a few frames and then flip to their original colours once the boxes arrive.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register(
	`data:text/javascript,${encodeURIComponent(
		"export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (s.startsWith('.') && !s.endsWith('.ts')) return n(s + '.ts', c); throw e; } }",
	)}`,
);

const { ViewerCore } = await import("../src/core.ts");

type Job = {
	t: string;
	id: number;
	page: number;
	w?: number;
	h?: number;
	images?: boolean;
	bake?: unknown;
};

class FakePort {
	sent: Job[] = [];
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	postMessage(m: unknown) {
		this.sent.push(m as Job);
	}
	close() {}
	reply(data: unknown) {
		this.onmessage?.({ data });
	}
}

function fakeGlCanvas() {
	const gl = new Proxy(
		{
			isContextLost: () => false,
			getError: () => 0,
			getShaderParameter: () => true,
			getProgramParameter: () => true,
			getUniformLocation: () => ({}),
			getAttribLocation: () => 0,
			createShader: () => ({}),
			createProgram: () => ({}),
			createVertexArray: () => ({}),
			createBuffer: () => ({}),
			createTexture: () => ({}),
			createSampler: () => ({}),
			getExtension: () => null,
		} as Record<string, unknown>,
		{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
	);
	return {
		width: 800,
		height: 600,
		addEventListener() {},
		removeEventListener() {},
		getContext: (kind: string) => (kind === "webgl2" ? gl : null),
	};
}

/** l, t, r, b in page points: one photo on page 0, in view at zoom 1. */
const PHOTO = [100, 120, 400, 320];

type Internal = {
	frame: (now: number) => void;
	frameId: number;
	tilesByPage: Map<number, Set<{ tex: unknown }>>;
	images: Map<number, Float32Array>;
	imagesLoaded: Set<number>;
	gl: {
		clip: (r: { x: number; y: number; w: number; h: number } | null) => void;
	};
};

/** Records, for each frame that draws page 0, whether its photo boxes were known and the untoned-photo clips drawn. */
function watchFrames(core: InstanceType<typeof ViewerCore>) {
	const internal = core as unknown as Internal;
	const frames: {
		boxes: number;
		clips: { x: number; y: number; w: number; h: number }[];
	}[] = [];
	let clips: { x: number; y: number; w: number; h: number }[] = [];
	const clip = internal.gl.clip.bind(internal.gl);
	internal.gl.clip = (r) => {
		if (r) clips.push(r);
		clip(r);
	};
	const frame = internal.frame.bind(core);
	internal.frame = (now) => {
		const id = internal.frameId;
		clips = [];
		frame(now);
		if (internal.frameId === id) return;
		const drew = [...(internal.tilesByPage.get(0) ?? [])].some((t) => t.tex);
		if (drew)
			frames.push({ boxes: (internal.images.get(0)?.length ?? 0) / 4, clips });
	};
	return frames;
}

function makeCore(opts: Record<string, unknown>) {
	const port = new FakePort();
	const rafs: ((t: number) => void)[] = [];
	const core = new ViewerCore(
		fakeGlCanvas() as unknown as HTMLCanvasElement,
		[port as unknown as MessagePort],
		() => {},
		(cb) => rafs.push(cb),
		{
			compositor: "webgl2",
			initialZoom: 1,
			...opts,
		},
	);
	core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
	const frames = watchFrames(core);
	let t = 16;
	/** Runs frames and answers tile jobs; text and images jobs (the slow photo classification) are never answered. */
	const pump = (steps = 20) => {
		const tiles: Job[] = [];
		for (let i = 0; i < steps; i++) {
			t += 16;
			while (rafs.length) rafs.shift()!(t);
			const jobs = port.sent.splice(0);
			if (!jobs.length && !rafs.length) break;
			for (const job of jobs) {
				if (job.t !== "tile") continue;
				tiles.push(job);
				const images =
					job.images && job.page === 0
						? new Float32Array(PHOTO)
						: job.images
							? new Float32Array(0)
							: undefined;
				port.reply({
					t: "tile",
					id: job.id,
					buf: new ArrayBuffer(job.w! * job.h! * 4),
					w: job.w,
					h: job.h,
					...(images && { images }),
					ms: 2,
					heap: 0,
				});
			}
		}
		return tiles;
	};
	return { core, port, frames, pump };
}

const opened = (eager?: unknown) => ({
	t: "opened",
	pageCount: 20,
	sizes: Array.from({ length: 20 }, (_, i) => [i, 612, 792]),
	info: { pageCount: 20, encrypted: false, hasForm: false },
	...(eager ? { eager } : {}),
});

test("WebGL2 dark mode: the first frame that draws a page already has its photo boxes (only WebGL dark tiles carry them)", () => {
	const { core, port, frames, pump } = makeCore({ dark: true });
	try {
		port.reply(opened());
		const tiles = pump();
		const page0 = tiles.filter((j) => j.page === 0);
		assert.ok(page0.length > 0, "page 0 tiles were requested");
		assert.equal(
			page0[0]!.images,
			true,
			"the first tile job of a page asks for its photo boxes",
		);
		assert.ok(frames.length > 0, "page 0 was drawn");
		assert.equal(
			frames[0]!.boxes,
			1,
			"photo boxes are known on the first frame that draws the page",
		);
		assert.ok(
			frames[0]!.clips.length > 0,
			"the first frame redraws the photo untoned (clipped to its box)",
		);
		assert.ok(
			frames.every((f) => f.boxes === 1 && f.clips.length > 0),
			"no frame draws the page with its photo tone-mapped",
		);
		// Once known, later tiles of the page stop asking (the worker would only answer from its cache anyway).
		// (The one fake worker is stuck on the unanswered text job, so read what the core asks the pool for.)
		const internal = core as unknown as {
			requestTile: (tile: Record<string, unknown>, priority: number) => void;
			pool: {
				request: (
					key: string,
					priority: number,
					msg: Job,
					...rest: unknown[]
				) => void;
			};
		};
		const later: Job[] = [];
		const request = internal.pool.request.bind(internal.pool);
		internal.pool.request = (key, priority, msg, ...rest) => {
			later.push(msg);
			request(key, priority, msg, ...rest);
		};
		internal.requestTile(
			{ key: "later", page: 0, scale: 2, x: 0, y: 0, w: 512, h: 512 },
			10,
		);
		internal.requestTile(
			{ key: "far", page: 19, scale: 2, x: 0, y: 0, w: 512, h: 512 },
			10,
		);
		assert.ok(
			later.some((j) => j.page === 0),
			"the later page 0 tile was dispatched",
		);
		assert.equal(
			later.find((j) => j.page === 0)?.images,
			undefined,
			"a page 0 tile requested after its boxes are known does not ask again",
		);
		assert.equal(
			later.find((j) => j.page === 19)?.images,
			true,
			"a page whose boxes are unknown still asks",
		);
		assertOnlyGlDarkAsks();
	} finally {
		core.dispose();
	}
});

test("WebGL2 dark mode: an eager first tile that carries photo boxes paints with them", () => {
	const { core, port, frames, pump } = makeCore({ dark: true });
	try {
		port.reply(
			opened({ page: 0, scale: 1, w: 612, h: 792, baked: false, bakeTag: "" }),
		);
		port.reply({
			t: "eager-tile",
			page: 0,
			scale: 1,
			w: 612,
			h: 792,
			buf: new ArrayBuffer(612 * 792 * 4),
			images: new Float32Array(PHOTO),
			ms: 5,
			heap: 0,
		});
		assert.ok(frames.length > 0, "the eager tile painted page 0 immediately");
		assert.equal(
			frames[0]!.boxes,
			1,
			"photo boxes from the eager tile are known on its first frame",
		);
		assert.ok(
			frames[0]!.clips.length > 0,
			"the first frame redraws the photo untoned",
		);
		pump();
		assert.ok(
			frames.every((f) => f.boxes === 1),
			"no later frame loses the boxes",
		);
	} finally {
		core.dispose();
	}
});

/** Light mode and baked 2D tiles never ask for photo boxes (2D bakes photos untoned in the worker). */
function assertOnlyGlDarkAsks() {
	for (const opts of [
		{ dark: false },
		{ dark: true, compositor: "canvas2d" },
	]) {
		const port = new FakePort();
		const ctx2d = new Proxy(
			{ isContextLost: () => false } as Record<string, unknown>,
			{ get: (t, k) => (k in t ? t[k as string] : () => {}) },
		);
		const canvas =
			opts.compositor === "canvas2d"
				? {
						width: 800,
						height: 600,
						addEventListener() {},
						getContext: (k: string) => (k === "2d" ? ctx2d : null),
					}
				: fakeGlCanvas();
		const rafs: ((t: number) => void)[] = [];
		const core = new ViewerCore(
			canvas as unknown as HTMLCanvasElement,
			[port as unknown as MessagePort],
			() => {},
			(cb) => rafs.push(cb),
			{
				compositor: "webgl2",
				initialZoom: 1,
				...opts,
			} as never,
		);
		try {
			core.handle({ type: "resize", w: 800, h: 600, dpr: 1 });
			port.reply(opened());
			for (let i = 0; i < 3; i++)
				while (rafs.length) rafs.shift()!(16 * (i + 1));
			const tiles = port.sent.filter((j) => j.t === "tile");
			assert.ok(tiles.length > 0, `tiles requested (${JSON.stringify(opts)})`);
			assert.ok(
				tiles.every((j) => !j.images),
				`no tile job asks for photo boxes (${JSON.stringify(opts)})`,
			);
		} finally {
			core.dispose();
		}
	}
}
