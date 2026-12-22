// Minimal WebGL2 compositor: textured quads (tiles) and solid quads (page
// backgrounds, selection, highlights), all in device pixels.

type Canvas = HTMLCanvasElement | OffscreenCanvas;

const QUAD_VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_view;
uniform vec4 u_rect;
uniform vec4 u_uv;
out vec2 v_uv;
void main() {
  vec2 p = u_rect.xy + a_pos * u_rect.zw;
  v_uv = mix(u_uv.xy, u_uv.zw, a_pos);
  gl_Position = vec4(p / u_view * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

const TEX_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_gamma;
uniform float u_dark;
uniform vec3 u_paper;
uniform vec3 u_ink;
out vec4 o;
void main() {
  vec3 c = pow(texture(u_tex, v_uv).rgb, vec3(u_gamma));
  if (u_dark > 0.5) {
    // Invert lightness but keep hue: white paper -> u_paper, black ink -> u_ink.
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    vec3 chroma = c - l;
    float t = 1.0 - l;
    c = mix(u_paper, u_ink, t) + chroma * 0.8;
  }
  o = vec4(c, 1.0);
}`;

const SOLID_FS = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform vec4 u_color;
uniform float u_round;
out vec4 o;
void main() {
  o = u_color;
  if (u_round > 0.0) {
    // Disc with a one-pixel soft edge; u_round is the radius in pixels.
    float d = length(v_uv * 2.0 - 1.0) * u_round;
    o.a *= clamp(u_round - d + 0.5, 0.0, 1.0);
  }
}`;

/** lighten: per-channel max, so dark paper takes the colour and light ink stays on top */
export type Blend = "none" | "alpha" | "multiply" | "lighten";

export type Tone = { paper: [number, number, number]; ink: [number, number, number] };

export type CompositorKind = "webgl2" | "canvas2d";

/** What the core draws with; a tile handle is opaque to it. */
export interface Compositor {
	readonly kind: CompositorKind;
	textureBytes: number;
	lost: boolean;
	/** cause: the restored context could not be rebuilt */
	onLost: (cause?: unknown) => void;
	onRestored: () => void;
	/** Frees programs and buffers and releases the context (textures are the owner's). */
	dispose(): void;
	/** Reset transient bindings/pool and shrink the backing buffer when parking a compositor for reuse. */
	park?(): boolean;
	/** True when a parked compositor's underlying GPU context is still live and safe to adopt. */
	isHealthy?(): boolean;
	/** Update the recycled 512x512 tile texture pool cap when a parked compositor is reused. */
	setTilePoolMax?(max: number): void;
	resize(w: number, h: number): void;
	/** gamma is baked in by backends that cannot apply it per draw */
	upload(pixels: Uint8Array | ImageBitmap, w: number, h: number, gamma: number, baked?: boolean): unknown;
	free(tex: unknown, w: number, h: number): void;
	/** release any pooled GPU resources (e.g. when the tab is hidden) */
	trim?(): void;
	/** 2D: touch a bitmap as it arrives, so its first draw in a frame is a plain blit */
	warm?(pixels: ImageBitmap): void;
	begin(clear: [number, number, number]): void;
	setTone(tone: Tone | null): void;
	clip(r: { x: number; y: number; w: number; h: number } | null): void;
	resetState(): void;
	/** limit drawing to these device-pixel rects (2D: fallbacks only where the target scale has holes); null lifts it */
	clipRects?(rects: { x: number; y: number; w: number; h: number }[] | null): void;
	drawTexture(tex: unknown, x: number, y: number, w: number, h: number, gamma: number): void;
	/** composite already-uploaded light-mode page tiles into a top-down RGBA buffer without re-rasterising */
	readTextures?(tiles: readonly { tex: unknown; x: number; y: number; w: number; h: number }[], w: number, h: number, clear?: readonly [number, number, number]): ArrayBuffer | null;
	drawRect(x: number, y: number, w: number, h: number, color: readonly [number, number, number, number], blend?: Blend): void;
	drawCircle(cx: number, cy: number, r: number, color: readonly [number, number, number, number]): void;
}

interface Programs {
	tex: {
		prog: WebGLProgram;
		rect: WebGLUniformLocation;
		uv: WebGLUniformLocation;
		view: WebGLUniformLocation;
		gamma: WebGLUniformLocation;
		dark: WebGLUniformLocation;
		paper: WebGLUniformLocation;
		ink: WebGLUniformLocation;
	};
	solid: { prog: WebGLProgram; rect: WebGLUniformLocation; uv: WebGLUniformLocation; view: WebGLUniformLocation; color: WebGLUniformLocation; round: WebGLUniformLocation };
	vao: WebGLVertexArrayObject;
	vbo: WebGLBuffer;
	sampler: WebGLSampler | null;
}

const infoLog = (log: string | null) => (log?.trim() ? `: ${log.trim()}` : "");

export class GLCompositor implements Compositor {
	readonly kind = "webgl2" as const;
	readonly gl: WebGL2RenderingContext;
	private tex!: Programs["tex"];
	private solid!: Programs["solid"];
	private res!: Programs;
	private tone: Tone | null = null;
	private w = 1;
	private h = 1;
	/** recycled 512x512 immutable GPU textures to avoid createTexture/texStorage2D churn during scroll & zoom */
	private tilePool: WebGLTexture[] = [];
	private tilePoolSet = new Set<WebGLTexture>();
	private static readonly TILE_POOL_MAX = 32;
	private static readonly TILE_SIZE = 512;
	private tilePoolMax: number;
	private activeBytes = 0;
	private pooledBytes = 0;
	private maxTexSize = 0;
	private maxViewW = 0;
	private maxViewH = 0;
	get textureBytes() {
		return this.activeBytes + this.pooledBytes;
	}
	/**
	 * The context is lost (GPU reset, resource pressure): nothing draws until
	 * it is restored. Every texture is gone by then; the owner re-uploads.
	 */
	lost = false;
	onLost: (cause?: unknown) => void = () => {};
	onRestored: () => void = () => {};
	private ac = new AbortController();

	readonly canvas: Canvas;

	constructor(canvas: Canvas, tilePoolMax = GLCompositor.TILE_POOL_MAX) {
		this.canvas = canvas;
		this.tilePoolMax = Math.max(0, Math.floor(tilePoolMax));
		const gl = canvas.getContext("webgl2", {
			alpha: false,
			antialias: false,
			depth: false,
			stencil: false,
			premultipliedAlpha: false,
			preserveDrawingBuffer: false,
			powerPreference: "high-performance",
		}) as WebGL2RenderingContext | null;
		if (!gl) throw new Error("WebGL2 is not available");
		this.gl = gl;
		// A context handed out already lost (context limit, blocked GPU) owns this canvas: the core moves to a fresh one.
		this.lost = !this.tryBuild();
		// preventDefault on loss asks the browser to restore the context later.
		const target = canvas as EventTarget;
		target.addEventListener(
			"webglcontextlost",
			(e) => {
				e.preventDefault();
				this.lost = true;
				this.onLost();
			},
			{ signal: this.ac.signal },
		);
		target.addEventListener(
			"webglcontextrestored",
			() => {
				this.activeBytes = 0;
				this.pooledBytes = 0;
				this.tilePool = [];
				this.tilePoolSet.clear();
				this.maxTexSize = 0;
				this.maxViewW = 0;
				this.maxViewH = 0;
				this.resetState();
				try {
					this.build();
				} catch (err) {
					// a throw here is an uncaught worker error with no message; treat it as another loss
					this.lost = true;
					this.onLost(err);
					return;
				}
				this.lost = false;
				this.onRestored();
			},
			{ signal: this.ac.signal },
		);
	}

	/** False when the context was lost while building; other failures throw. */
	private tryBuild() {
		try {
			if (!this.gl.isContextLost()) this.build();
		} catch (err) {
			if (!this.gl.isContextLost()) throw err;
		}
		return !this.gl.isContextLost();
	}

	/** Programs and the quad buffer (again after a context restore). */
	private build() {
		const gl = this.gl;
		// Compile both shader pairs and link both programs before querying status, letting ANGLE/Metal compile in parallel.
		const [texProg, solidProg] = this.programs([
			[QUAD_VS, TEX_FS],
			[QUAD_VS, SOLID_FS],
		]);
		const u = (p: WebGLProgram, n: string) => gl.getUniformLocation(p, n)!;
		this.tex = { prog: texProg, rect: u(texProg, "u_rect"), uv: u(texProg, "u_uv"), view: u(texProg, "u_view"), gamma: u(texProg, "u_gamma"), dark: u(texProg, "u_dark"), paper: u(texProg, "u_paper"), ink: u(texProg, "u_ink") };
		this.solid = { prog: solidProg, rect: u(solidProg, "u_rect"), uv: u(solidProg, "u_uv"), view: u(solidProg, "u_view"), color: u(solidProg, "u_color"), round: u(solidProg, "u_round") };

		const vao = gl.createVertexArray()!;
		gl.bindVertexArray(vao);
		const vbo = gl.createBuffer()!;
		gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
		for (const prog of [texProg, solidProg]) {
			const loc = gl.getAttribLocation(prog, "a_pos");
			gl.enableVertexAttribArray(loc);
			gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
		}
		let sampler: WebGLSampler | null = null;
		if (typeof gl.createSampler === "function") {
			sampler = gl.createSampler();
			if (sampler) {
				gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
				gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
				gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
				gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
				gl.bindSampler(0, sampler);
			}
		}
		this.res = { tex: this.tex, solid: this.solid, vao, vbo, sampler };
		const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
		this.maxTexSize = typeof maxTex === "number" && maxTex > 0 ? maxTex : 0;
		const maxView = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null;
		if (maxView && maxView.length >= 2 && maxView[0]! > 0 && maxView[1]! > 0) {
			this.maxViewW = maxView[0]!;
			this.maxViewH = maxView[1]!;
		} else {
			this.maxViewW = 0;
			this.maxViewH = 0;
		}
		this.resetState();
	}

	/** Frees programs and buffers and releases the context (textures are the owner's). */
	dispose() {
		this.ac.abort();
		const gl = this.gl;
		if (!this.lost && !gl.isContextLost()) {
			for (const tex of this.tilePool) gl.deleteTexture(tex);
			gl.deleteProgram(this.res.tex.prog);
			gl.deleteProgram(this.res.solid.prog);
			gl.deleteVertexArray(this.res.vao);
			gl.deleteBuffer(this.res.vbo);
			if (this.res.sampler && typeof gl.deleteSampler === "function") gl.deleteSampler(this.res.sampler);
			// Browsers cap live contexts per page: give this one back now, not at GC.
			gl.getExtension("WEBGL_lose_context")?.loseContext();
		}
		this.tilePool = [];
		this.tilePoolSet.clear();
		this.activeBytes = 0;
		this.pooledBytes = 0;
	}

	private programs(pairs: [string, string][]): WebGLProgram[] {
		const gl = this.gl;
		const built: { p: WebGLProgram; v: WebGLShader; f: WebGLShader }[] = [];
		const shaders: WebGLShader[] = [];
		const progs: WebGLProgram[] = [];
		try {
			for (const [vs, fs] of pairs) {
				const v = gl.createShader(gl.VERTEX_SHADER)!;
				if (v) shaders.push(v);
				gl.shaderSource(v, vs);
				gl.compileShader(v);
				const f = gl.createShader(gl.FRAGMENT_SHADER)!;
				if (f) shaders.push(f);
				gl.shaderSource(f, fs);
				gl.compileShader(f);
				const p = gl.createProgram()!;
				if (p) progs.push(p);
				gl.attachShader(p, v);
				gl.attachShader(p, f);
				gl.bindAttribLocation(p, 0, "a_pos");
				gl.linkProgram(p);
				built.push({ p, v, f });
			}
			for (const { p, v, f } of built) {
				for (const s of [v, f]) {
					if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
						const log = infoLog(gl.getShaderInfoLog(s));
						throw new Error(`lector-engine: shader failed to compile${log}`);
					}
				}
				if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
					const log = infoLog(gl.getProgramInfoLog(p));
					throw new Error(`lector-engine: shader program failed to link${log}`);
				}
			}
			return built.map((b) => b.p);
		} catch (err) {
			for (const p of progs) gl.deleteProgram(p);
			throw err;
		} finally {
			for (const s of shaders) gl.deleteShader(s);
		}
	}

	resize(w: number, h: number) {
		if (this.canvas.width !== w) this.canvas.width = w;
		if (this.canvas.height !== h) this.canvas.height = h;
		if (this.w !== w || this.h !== h) {
			this.w = w;
			this.h = h;
			// Force the next use() to re-upload u_view even when staying in the same program.
			this.mode = null;
		}
	}

	upload(pixels: Uint8Array | ImageBitmap, w: number, h: number, _gamma?: number): WebGLTexture | null {
		const gl = this.gl;
		// texSubImage2D rejects a short buffer and would leave an uninitialised texture.
		if (pixels instanceof Uint8Array && pixels.byteLength < w * h * 4) return null;
		const canPool = w === GLCompositor.TILE_SIZE && h === GLCompositor.TILE_SIZE && !this.lost && this.tilePool.length > 0 && !gl.isContextLost();
		const pooled = canPool ? this.tilePool.pop() : undefined;
		const bytes = w * h * 4;
		if (pooled) {
			this.tilePoolSet.delete(pooled);
			this.pooledBytes = Math.max(0, this.pooledBytes - bytes);
		}
		const tex = pooled ?? gl.createTexture();
		if (!tex) return null; // context lost
		gl.bindTexture(gl.TEXTURE_2D, tex);
		this.boundTex = tex;
		if (!pooled) gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
		if (pixels instanceof Uint8Array) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
		else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
		if (!pooled && !this.res.sampler) {
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		}
		this.activeBytes += bytes;
		return tex;
	}

	free(tex: unknown, w: number, h: number) {
		const t = tex as WebGLTexture;
		if (this.tilePoolSet.has(t)) return;
		const bytes = w * h * 4;
		this.activeBytes = Math.max(0, this.activeBytes - bytes);
		if (this.boundTex === t) this.boundTex = null;
		if (w === GLCompositor.TILE_SIZE && h === GLCompositor.TILE_SIZE && this.tilePool.length < this.tilePoolMax && !this.lost) {
			this.tilePool.push(t);
			this.tilePoolSet.add(t);
			this.pooledBytes += bytes;
		} else {
			this.gl.deleteTexture(t);
		}
	}

	trim() {
		if (this.tilePool.length === 0) return;
		if (!this.lost && !this.gl.isContextLost()) {
			for (const tex of this.tilePool) this.gl.deleteTexture(tex);
		}
		this.tilePool = [];
		this.tilePoolSet.clear();
		this.pooledBytes = 0;
	}

	/** Frees pooled textures and shrinks the drawing buffer to 1x1 so a parked WebGL2 context holds minimal VRAM while keeping shaders alive. */
	park(): boolean {
		this.onLost = () => {};
		this.onRestored = () => {};
		if (this.lost || this.gl.isContextLost()) {
			this.dispose();
			return false;
		}
		this.trim();
		this.activeBytes = 0;
		this.tone = null;
		this.resize(1, 1);
		this.resetState();
		const gl = this.gl;
		gl.bindTexture(gl.TEXTURE_2D, null);
		gl.disable(gl.SCISSOR_TEST);
		gl.disable(gl.BLEND);
		gl.viewport(0, 0, 1, 1);
		gl.clearColor(0, 0, 0, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (gl.isContextLost()) {
			this.lost = true;
			this.dispose();
			return false;
		}
		return true;
	}

	isHealthy(): boolean {
		return !this.lost && !this.gl.isContextLost();
	}

	setTilePoolMax(max: number) {
		this.tilePoolMax = Math.max(0, Math.floor(max));
		while (this.tilePool.length > this.tilePoolMax) {
			const tex = this.tilePool.pop()!;
			this.tilePoolSet.delete(tex);
			const bytes = GLCompositor.TILE_SIZE * GLCompositor.TILE_SIZE * 4;
			this.pooledBytes = Math.max(0, this.pooledBytes - bytes);
			if (!this.lost && !this.gl.isContextLost()) this.gl.deleteTexture(tex);
		}
	}

	begin(clear: [number, number, number]) {
		const gl = this.gl;
		if (this.vpW !== this.w || this.vpH !== this.h) {
			gl.viewport(0, 0, this.w, this.h);
			this.vpW = this.w;
			this.vpH = this.h;
		}
		if (!this.clearColorCache || this.clearColorCache[0] !== clear[0] || this.clearColorCache[1] !== clear[1] || this.clearColorCache[2] !== clear[2]) {
			gl.clearColor(clear[0], clear[1], clear[2], 1);
			this.clearColorCache = [clear[0], clear[1], clear[2]];
		}
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (!this.vaoBound) {
			gl.bindVertexArray(this.res.vao);
			this.vaoBound = true;
		}
	}

	private blendMode: Blend | null = null;
	private blendEq: "add" | "max" | null = null;
	private blendFn: "alpha" | "multiply" | null = null;
	private scissorOn: boolean | null = null;
	private vaoBound = false;
	private vpW = -1;
	private vpH = -1;
	private clearColorCache: [number, number, number] | null = null;
	private boundTex: WebGLTexture | null = null;
	private texViewW = -1;
	private texViewH = -1;
	private texUvSet = false;
	private texDark = -1;
	private texPaper: [number, number, number] | null = null;
	private texInk: [number, number, number] | null = null;
	private solidViewW = -1;
	private solidViewH = -1;
	private solidUvSet = false;
	private solidColor: [number, number, number, number] | null = null;
	private lastGamma = NaN;
	private lastRound = NaN;
	private blend(mode: Blend) {
		if (this.blendMode === mode) return;
		const prev = this.blendMode;
		this.blendMode = mode;
		const gl = this.gl;
		if (mode === "none") {
			gl.disable(gl.BLEND);
			return;
		}
		if (prev === null || prev === "none") gl.enable(gl.BLEND);
		if (mode === "lighten") {
			if (this.blendEq !== "max") {
				gl.blendEquation(gl.MAX);
				this.blendEq = "max";
			}
			return;
		}
		if (this.blendEq !== "add") {
			gl.blendEquation(gl.FUNC_ADD);
			this.blendEq = "add";
		}
		if (this.blendFn !== mode) {
			if (mode === "alpha") gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
			else gl.blendFunc(gl.DST_COLOR, gl.ZERO);
			this.blendFn = mode;
		}
	}

	private mode: "tex" | "solid" | null = null;
	private syncTexTone() {
		const gl = this.gl;
		const t = this.tone;
		const dark = t ? 1 : 0;
		if (this.texDark !== dark) {
			gl.uniform1f(this.tex.dark, dark);
			this.texDark = dark;
		}
		if (t) {
			const p = t.paper;
			if (!this.texPaper || this.texPaper[0] !== p[0] || this.texPaper[1] !== p[1] || this.texPaper[2] !== p[2]) {
				gl.uniform3f(this.tex.paper, p[0], p[1], p[2]);
				this.texPaper = [p[0], p[1], p[2]];
			}
			const k = t.ink;
			if (!this.texInk || this.texInk[0] !== k[0] || this.texInk[1] !== k[1] || this.texInk[2] !== k[2]) {
				gl.uniform3f(this.tex.ink, k[0], k[1], k[2]);
				this.texInk = [k[0], k[1], k[2]];
			}
		}
	}

	private use(mode: "tex" | "solid") {
		if (this.mode === mode) return;
		const gl = this.gl;
		if (mode === "tex") {
			gl.useProgram(this.tex.prog);
			if (this.texViewW !== this.w || this.texViewH !== this.h) {
				gl.uniform2f(this.tex.view, this.w, this.h);
				this.texViewW = this.w;
				this.texViewH = this.h;
			}
			if (!this.texUvSet) {
				gl.uniform4f(this.tex.uv, 0, 0, 1, 1);
				this.texUvSet = true;
			}
			this.syncTexTone();
		} else {
			gl.useProgram(this.solid.prog);
			if (this.solidViewW !== this.w || this.solidViewH !== this.h) {
				gl.uniform2f(this.solid.view, this.w, this.h);
				this.solidViewW = this.w;
				this.solidViewH = this.h;
			}
			if (!this.solidUvSet) {
				gl.uniform4f(this.solid.uv, 0, 0, 1, 1);
				this.solidUvSet = true;
			}
		}
		this.mode = mode;
	}

	/** Dark-mode tone mapping for page tiles; null for the original colours. */
	setTone(tone: Tone | null) {
		const prev = this.tone;
		if (
			prev === tone ||
			(prev &&
				tone &&
				prev.paper[0] === tone.paper[0] &&
				prev.paper[1] === tone.paper[1] &&
				prev.paper[2] === tone.paper[2] &&
				prev.ink[0] === tone.ink[0] &&
				prev.ink[1] === tone.ink[1] &&
				prev.ink[2] === tone.ink[2])
		) {
			return;
		}
		this.tone = tone;
		if (this.mode === "tex") this.syncTexTone();
	}

	/** Limit drawing to a device-pixel rect (top-left origin); null draws everywhere. */
	clip(r: { x: number; y: number; w: number; h: number } | null) {
		const gl = this.gl;
		if (!r) {
			if (this.scissorOn !== false) {
				gl.disable(gl.SCISSOR_TEST);
				this.scissorOn = false;
			}
			return;
		}
		if (this.scissorOn !== true) {
			gl.enable(gl.SCISSOR_TEST);
			this.scissorOn = true;
		}
		const x = Math.max(0, Math.floor(r.x));
		const y = Math.max(0, Math.floor(r.y));
		const x1 = Math.min(this.w, Math.ceil(r.x + r.w));
		const y1 = Math.min(this.h, Math.ceil(r.y + r.h));
		gl.scissor(x, this.h - y1, Math.max(0, x1 - x), Math.max(0, y1 - y));
	}

	/** Invalidates cached GL state (called on context restore or external FBO use). */
	resetState() {
		this.mode = null;
		this.blendMode = null;
		this.blendEq = null;
		this.blendFn = null;
		this.scissorOn = null;
		this.vaoBound = false;
		this.vpW = this.vpH = -1;
		this.clearColorCache = null;
		this.boundTex = null;
		this.texViewW = this.texViewH = -1;
		this.texUvSet = false;
		this.texDark = -1;
		this.texPaper = this.texInk = null;
		this.solidViewW = this.solidViewH = -1;
		this.solidUvSet = false;
		this.solidColor = null;
		this.lastGamma = NaN;
		this.lastRound = NaN;
	}

	drawTexture(tex: unknown, x: number, y: number, w: number, h: number, gamma: number) {
		const gl = this.gl;
		this.use("tex");
		this.blend("none");
		if (gamma !== this.lastGamma) {
			gl.uniform1f(this.tex.gamma, gamma);
			this.lastGamma = gamma;
		}
		gl.uniform4f(this.tex.rect, x, y, w, h);
		const t = tex as WebGLTexture;
		if (this.boundTex !== t) {
			gl.bindTexture(gl.TEXTURE_2D, t);
			this.boundTex = t;
		}
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	readTextures(tiles: readonly { tex: unknown; x: number; y: number; w: number; h: number }[], w: number, h: number, clear: readonly [number, number, number] = [1, 1, 1]): ArrayBuffer | null {
		const gl = this.gl;
		if (this.lost || !this.res || gl.isContextLost() || !Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || tiles.length === 0) return null;
		if (this.maxTexSize > 0 && (w > this.maxTexSize || h > this.maxTexSize)) return null;
		if (this.maxViewW > 0 && this.maxViewH > 0 && (w > this.maxViewW || h > this.maxViewH)) return null;
		const target = gl.createTexture();
		const fb = gl.createFramebuffer();
		if (!target || !fb) {
			if (target) gl.deleteTexture(target);
			if (fb) gl.deleteFramebuffer(fb);
			return null;
		}
		try {
			gl.bindTexture(gl.TEXTURE_2D, target);
			gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
			gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
			if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;

			gl.disable(gl.SCISSOR_TEST);
			gl.disable(gl.BLEND);
			gl.viewport(0, 0, w, h);
			gl.clearColor(clear[0], clear[1], clear[2], 1);
			gl.clear(gl.COLOR_BUFFER_BIT);
			gl.bindVertexArray(this.res.vao);
			gl.useProgram(this.tex.prog);
			gl.uniform2f(this.tex.view, w, h);
			gl.uniform4f(this.tex.uv, 0, 1, 1, 0);
			gl.uniform1f(this.tex.gamma, 1);
			gl.uniform1f(this.tex.dark, 0);

			for (const tile of tiles) {
				gl.uniform4f(this.tex.rect, tile.x, h - tile.y - tile.h, tile.w, tile.h);
				gl.bindTexture(gl.TEXTURE_2D, tile.tex as WebGLTexture);
				gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
			}

			const out = new Uint8Array(w * h * 4);
			gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
			if (gl.isContextLost()) return null;
			return out.buffer;
		} catch {
			return null;
		} finally {
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			gl.bindTexture(gl.TEXTURE_2D, null);
			gl.deleteFramebuffer(fb);
			gl.deleteTexture(target);
			gl.viewport(0, 0, this.w, this.h);
			this.resetState();
		}
	}

	private setSolidColor(color: readonly [number, number, number, number]) {
		const c = this.solidColor;
		if (!c || c[0] !== color[0] || c[1] !== color[1] || c[2] !== color[2] || c[3] !== color[3]) {
			this.gl.uniform4f(this.solid.color, color[0], color[1], color[2], color[3]);
			this.solidColor = [color[0], color[1], color[2], color[3]];
		}
	}

	drawRect(x: number, y: number, w: number, h: number, color: readonly [number, number, number, number], blend: Blend = "none") {
		const gl = this.gl;
		this.use("solid");
		this.blend(blend);
		this.setSolidColor(color);
		if (this.lastRound !== 0) {
			gl.uniform1f(this.solid.round, 0);
			this.lastRound = 0;
		}
		gl.uniform4f(this.solid.rect, x, y, w, h);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	/** Anti-aliased filled circle, alpha-blended. */
	drawCircle(cx: number, cy: number, r: number, color: readonly [number, number, number, number]) {
		const gl = this.gl;
		this.use("solid");
		this.blend("alpha");
		this.setSolidColor(color);
		if (this.lastRound !== r) {
			gl.uniform1f(this.solid.round, r);
			this.lastRound = r;
		}
		gl.uniform4f(this.solid.rect, cx - r, cy - r, r * 2, r * 2);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}
}
