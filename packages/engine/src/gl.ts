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
	dispose(): void;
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
	private static readonly TILE_POOL_MAX = 32;
	private static readonly TILE_SIZE = 512;
	private readonly tilePoolMax: number;
	private activeBytes = 0;
	private pooledBytes = 0;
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
			desynchronized: true,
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
		this.w = w;
		this.h = h;
	}

	upload(pixels: Uint8Array | ImageBitmap, w: number, h: number, _gamma?: number): WebGLTexture | null {
		const gl = this.gl;
		// texSubImage2D rejects a short buffer and would leave an uninitialised texture.
		if (pixels instanceof Uint8Array && pixels.byteLength < w * h * 4) return null;
		const canPool = w === GLCompositor.TILE_SIZE && h === GLCompositor.TILE_SIZE && !this.lost && !gl.isContextLost();
		const pooled = canPool ? this.tilePool.pop() : undefined;
		const bytes = w * h * 4;
		if (pooled) this.pooledBytes = Math.max(0, this.pooledBytes - bytes);
		const tex = pooled ?? gl.createTexture();
		if (!tex) return null; // context lost
		gl.bindTexture(gl.TEXTURE_2D, tex);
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
		if (this.tilePool.includes(tex as WebGLTexture)) return;
		const bytes = w * h * 4;
		this.activeBytes = Math.max(0, this.activeBytes - bytes);
		if (w === GLCompositor.TILE_SIZE && h === GLCompositor.TILE_SIZE && this.tilePool.length < this.tilePoolMax && !this.lost && !this.gl.isContextLost()) {
			this.tilePool.push(tex as WebGLTexture);
			this.pooledBytes += bytes;
		} else {
			this.gl.deleteTexture(tex as WebGLTexture);
		}
	}

	trim() {
		if (!this.lost && !this.gl.isContextLost()) {
			for (const tex of this.tilePool) this.gl.deleteTexture(tex);
		}
		this.tilePool = [];
		this.pooledBytes = 0;
	}

	begin(clear: [number, number, number]) {
		const gl = this.gl;
		gl.viewport(0, 0, this.w, this.h);
		gl.clearColor(clear[0], clear[1], clear[2], 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		gl.bindVertexArray(this.res.vao);
	}

	private blendMode: Blend | null = null;
	private lastGamma = NaN;
	private lastRound = NaN;
	private blend(mode: Blend) {
		if (this.blendMode === mode) return;
		this.blendMode = mode;
		const gl = this.gl;
		if (mode === "none") {
			gl.disable(gl.BLEND);
			return;
		}
		gl.enable(gl.BLEND);
		gl.blendEquation(mode === "lighten" ? gl.MAX : gl.FUNC_ADD);
		if (mode === "alpha") gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
		else if (mode === "multiply") gl.blendFunc(gl.DST_COLOR, gl.ZERO);
	}

	private mode: "tex" | "solid" | null = null;
	private use(mode: "tex" | "solid") {
		if (this.mode === mode) return;
		const gl = this.gl;
		const p = mode === "tex" ? this.tex : this.solid;
		gl.useProgram(p.prog);
		gl.uniform2f(p.view, this.w, this.h);
		gl.uniform4f(p.uv, 0, 0, 1, 1);
		if (mode === "tex") {
			const t = this.tone;
			gl.uniform1f(this.tex.dark, t ? 1 : 0);
			if (t) {
				gl.uniform3f(this.tex.paper, t.paper[0], t.paper[1], t.paper[2]);
				gl.uniform3f(this.tex.ink, t.ink[0], t.ink[1], t.ink[2]);
			}
			this.lastGamma = NaN;
		} else {
			this.lastRound = NaN;
		}
		this.mode = mode;
	}

	/** Dark-mode tone mapping for page tiles; null for the original colours. */
	setTone(tone: Tone | null) {
		this.tone = tone;
		this.mode = null;
	}

	/** Limit drawing to a device-pixel rect (top-left origin); null draws everywhere. */
	clip(r: { x: number; y: number; w: number; h: number } | null) {
		const gl = this.gl;
		if (!r) {
			gl.disable(gl.SCISSOR_TEST);
			return;
		}
		gl.enable(gl.SCISSOR_TEST);
		const x = Math.max(0, Math.floor(r.x));
		const y = Math.max(0, Math.floor(r.y));
		const x1 = Math.min(this.w, Math.ceil(r.x + r.w));
		const y1 = Math.min(this.h, Math.ceil(r.y + r.h));
		gl.scissor(x, this.h - y1, Math.max(0, x1 - x), Math.max(0, y1 - y));
	}

	/** Must be called once per frame before drawing (program state is cached). */
	resetState() {
		this.mode = null;
		this.blendMode = null;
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
		gl.bindTexture(gl.TEXTURE_2D, tex as WebGLTexture);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	readTextures(tiles: readonly { tex: unknown; x: number; y: number; w: number; h: number }[], w: number, h: number, clear: readonly [number, number, number] = [1, 1, 1]): ArrayBuffer | null {
		const gl = this.gl;
		if (this.lost || !this.res || gl.isContextLost() || !Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || tiles.length === 0) return null;
		const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
		if (typeof maxTex === "number" && maxTex > 0 && (w > maxTex || h > maxTex)) return null;
		const maxView = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null;
		if (maxView && maxView.length >= 2 && maxView[0]! > 0 && maxView[1]! > 0 && (w > maxView[0]! || h > maxView[1]!)) return null;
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

	drawRect(x: number, y: number, w: number, h: number, color: readonly [number, number, number, number], blend: Blend = "none") {
		const gl = this.gl;
		this.use("solid");
		this.blend(blend);
		gl.uniform4f(this.solid.color, color[0], color[1], color[2], color[3]);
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
		gl.uniform4f(this.solid.color, color[0], color[1], color[2], color[3]);
		if (this.lastRound !== r) {
			gl.uniform1f(this.solid.round, r);
			this.lastRound = r;
		}
		gl.uniform4f(this.solid.rect, cx - r, cy - r, r * 2, r * 2);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}
}
