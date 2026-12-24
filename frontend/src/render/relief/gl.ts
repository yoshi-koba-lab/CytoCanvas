/**
 * 立体の図を GPU で描く。見えない canvas を1枚だけ持って使い回し、描いたものを図ごとの
 * canvas に写す（ブラウザは、WebGL の canvas を何枚も同時に持てない）。
 */
import type { Rgb, Tone } from "../oklch.ts";
import type { Mat4, View } from "./camera.ts";
import { invert } from "./camera.ts";
import type { Field, Points, ReliefStyle } from "./field.ts";
import type { GateMap } from "./gateMap.ts";
import { MOST_GATES } from "./gateMap.ts";
import type { Paper } from "./look.ts";
import { FLAT_PROGRAM, MOST_TICKS, beadProgram, sceneProgram } from "./shaders.ts";

/** 1枚の図。長さは、板の一辺を 1 とする。 */
export interface Scene {
  style: ReliefStyle;
  view: View;
  field: Field;
  /** 板の座標から field の座標へ（倍率 x・y と、ずらし x・y）。 */
  map: readonly [number, number, number, number];
  /** いちばん高いところの高さ。 */
  tall: number;
  /** 1 = 真上から見ている。 */
  calm: number;
  sun: readonly [number, number, number];
  paper: Paper;
  ramp: readonly Rgb[];
  gates: GateMap | null;
  /** ゲートの色。gateMap の番号の順（1 から）。 */
  tones: readonly Tone[];
  /** ゲートの線の濃さ（0〜1）。 */
  edge: number;
  ticks: { x: readonly number[]; y: readonly number[] };
  /** 粒（粒の描き方）か、外れた細胞の点（ほかの描き方）。 */
  dots: Points | null;
  dotSize: number;
  /** `dots.kind` の番号ごとの色。 */
  dotColors: readonly Rgb[];
  /** 色の付いた三角形（x y z 赤 緑 青 濃さ）× 頂点の数。 */
  walls: Float32Array;
  thick: number;
  fall: number;
}

type Uniforms = Record<string, WebGLUniformLocation | null>;
interface Program { p: WebGLProgram; u: Uniforms }
interface Kept { bytes: number; free: () => void }

const STYLE: Readonly<Record<ReliefStyle, number>> = { contour: 0, model: 1, bead: 2 };
/** GPU に置いておく絵のもとの量。超えたら、しばらく使っていないものから外す。 */
const KEEP_BYTES = 220e6;
/** 1枚に使う画素の上限。 */
const MOST_PIXELS = 14e6;

/** 一度に描く四角の一辺（画素）。画面の1枚は、たいていこの1つに収まる。 */
const BLOCK = 1536;
/** 絵を GPU に送るときだけ使う場所。 */
const SPARE = 7;

class Engine {
  private readonly programs = new Map<string, Program>();
  private readonly kept = new Map<object, Kept & { tex?: WebGLTexture; vao?: WebGLVertexArrayObject }>();
  private readonly none: WebGLVertexArrayObject;
  private readonly tri: { vao: WebGLVertexArrayObject; buffer: WebGLBuffer };
  private readonly linear32: boolean;
  private readonly blank: GateMap = { n: 1, data: Uint8Array.of(255, 0, 0, 0) };
  private bytes = 0;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly gl: WebGL2RenderingContext) {
    this.linear32 = gl.getExtension("OES_texture_float_linear") !== null;
    this.none = gl.createVertexArray();
    this.tri = { vao: gl.createVertexArray(), buffer: gl.createBuffer() };
    gl.bindVertexArray(this.tri.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tri.buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);
  }

  draw(to: CanvasRenderingContext2D, s: Scene, scale: number, over: number): void {
    const { gl, canvas } = this;
    const [w, h] = [Math.round(s.view.w * scale), Math.round(s.view.h * scale)];
    const fine = Math.min(over, Math.sqrt(MOST_PIXELS / (w * h)), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) / Math.max(w, h));
    const [W, H] = [Math.max(1, Math.round(w * fine)), Math.max(1, Math.round(h * fine))];
    if (canvas.width < W) canvas.width = W;
    if (canvas.height < H) canvas.height = H;
    gl.viewport(0, 0, W, H);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);

    this.board(s, W, H, scale * fine);
    if (s.dots?.n) this.points(s, s.dots, scale * fine);
    if (s.walls.length) this.triangles(s.walls, s.view.m);

    to.setTransform(1, 0, 0, 1, 0, 0);
    to.clearRect(0, 0, w, h);
    to.imageSmoothingEnabled = true;
    to.imageSmoothingQuality = "high";
    to.drawImage(canvas, 0, canvas.height - H, W, H, 0, 0, w, h);
  }

  private board(s: Scene, W: number, H: number, scale: number): void {
    const { gl } = this;
    const { p, u } = this.program(`scene${STYLE[s.style]}`, () => sceneProgram(STYLE[s.style]));
    gl.useProgram(p);
    this.common(u, s);
    this.texture(u.gates!, 1, this.gateTexture(s.gates ?? this.blank));
    gl.uniformMatrix4fv(u.inv!, false, invert(s.view.m));
    gl.uniform2f(u.px!, 2 / W, 2 / H);
    gl.uniform1f(u.lineW!, scale / 2);
    gl.uniform1f(u.thick!, s.thick);
    gl.uniform1f(u.fall!, s.fall);
    gl.uniform1f(u.edge!, s.gates ? s.edge : 0);
    if (u.ramp) gl.uniform3fv(u.ramp, s.ramp.flat());
    gl.uniform3fv(u.board!, s.paper.board);
    gl.uniform3fv(u.side!, s.paper.side);
    const tones = [s.paper.rest, ...s.tones].slice(0, MOST_GATES + 1);
    gl.uniform3fv(u.tone!, tones.flat());
    const ticks = Float32Array.from({ length: 2 * MOST_TICKS }, (_, i) => (i % 2 ? s.ticks.y : s.ticks.x)[i >> 1] ?? -9);
    gl.uniform2fv(u.ticks!, ticks);
    gl.bindVertexArray(this.none);
    // 書き出しの大きな絵は、分けて送る。1回の仕事が長すぎると、GPU が止まったとみなされる
    for (let y = 0; y < H; y += BLOCK) {
      for (let x = 0; x < W; x += BLOCK) {
        gl.scissor(x, y, Math.min(BLOCK, W - x), Math.min(BLOCK, H - y));
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.flush();
      }
    }
    gl.scissor(0, 0, W, H);
  }

  private points(s: Scene, dots: Points, scale: number): void {
    const { gl } = this;
    const solid = s.style === "bead";
    const { p, u } = this.program(`bead${STYLE[s.style]}`, () => beadProgram(STYLE[s.style]));
    gl.useProgram(p);
    this.common(u, s);
    this.texture(u.colors!, 1, this.palette(s.dotColors));
    gl.uniform1f(u.size!, s.dotSize);
    gl.uniform1f(u.unit!, s.view.unit * scale);
    gl.uniform1f(u.solid!, solid ? 1 : 0);
    if (!solid) this.blend(true);
    gl.bindVertexArray(this.pointArray(dots));
    if (!dots.kind) gl.vertexAttribI4ui(1, 0, 0, 0, 0);
    gl.drawArrays(gl.POINTS, 0, dots.n);
    this.blend(false);
  }

  private triangles(data: Float32Array, mvp: Mat4): void {
    const { gl } = this;
    const { p, u } = this.program("flat", () => FLAT_PROGRAM);
    gl.useProgram(p);
    gl.uniformMatrix4fv(u.mvp!, false, mvp);
    gl.bindVertexArray(this.tri.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.tri.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
    this.blend(true);
    gl.drawArrays(gl.TRIANGLES, 0, data.length / 7);
    this.blend(false);
  }

  /** 透ける色を重ねる。奥行きは書かない（重なった塀が、互いに消し合わない）。 */
  private blend(on: boolean): void {
    const { gl } = this;
    if (on) gl.enable(gl.BLEND);
    else gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(!on);
  }

  private common(u: Uniforms, s: Scene): void {
    const { gl } = this;
    this.texture(u.field!, 0, this.fieldTexture(s.field));
    gl.uniform4fv(u.map!, s.map);
    gl.uniformMatrix4fv(u.mvp!, false, s.view.m);
    gl.uniform1f(u.tall!, s.tall);
    gl.uniform1f(u.dark!, s.paper.dark ? 1 : 0);
    gl.uniform1f(u.calm!, s.calm);
    gl.uniform3fv(u.sun!, s.sun);
  }

  private texture(at: WebGLUniformLocation, unit: number, tex: WebGLTexture): void {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(at, unit);
  }

  private newTexture(filter: number): WebGLTexture {
    const { gl } = this;
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SPARE); // 描くのに使う場所（0 と 1）に、もう結んだものを外さない
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  /** 使った順に並べ直して返す。無ければ作り、多すぎれば古いものを捨てる。 */
  private keep<T extends { tex?: WebGLTexture; vao?: WebGLVertexArrayObject }>(of: object, make: () => T & Kept): T {
    const hit = this.kept.get(of) as (T & Kept) | undefined;
    if (hit) {
      this.kept.delete(of);
      this.kept.set(of, hit);
      return hit;
    }
    const made = make();
    this.kept.set(of, made);
    this.bytes += made.bytes;
    for (const [k, v] of this.kept) {
      if (this.bytes <= KEEP_BYTES || k === of) break;
      v.free();
      this.bytes -= v.bytes;
      this.kept.delete(k);
    }
    return made;
  }

  private fieldTexture(f: Field): WebGLTexture {
    return this.keep(f, () => {
      const { gl } = this;
      const tex = this.newTexture(gl.LINEAR);
      gl.texStorage2D(gl.TEXTURE_2D, 1, this.linear32 ? gl.RG32F : gl.RG16F, f.n, f.n);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, f.n, f.n, gl.RG, gl.FLOAT, f.data);
      return { tex, bytes: f.n * f.n * (this.linear32 ? 8 : 4), free: () => gl.deleteTexture(tex) };
    }).tex;
  }

  private gateTexture(m: GateMap): WebGLTexture {
    return this.keep(m, () => {
      const { gl } = this;
      const tex = this.newTexture(gl.NEAREST);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, m.n, m.n);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, m.n, m.n, gl.RGBA, gl.UNSIGNED_BYTE, m.data);
      return { tex, bytes: m.n * m.n * 4, free: () => gl.deleteTexture(tex) };
    }).tex;
  }

  private palette(colors: readonly Rgb[]): WebGLTexture {
    return this.keep(colors, () => {
      const { gl } = this;
      const tex = this.newTexture(gl.NEAREST);
      const data = Uint8Array.from({ length: 256 * 4 }, (_, i) => (i % 4 === 3 ? 255 : Math.round(255 * (colors[i >> 2] ?? colors[0]!)[i % 4]!)));
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return { tex, bytes: 1024, free: () => gl.deleteTexture(tex) };
    }).tex;
  }

  private pointArray(d: Points): WebGLVertexArrayObject {
    return this.keep(d, () => {
      const { gl } = this;
      const vao = gl.createVertexArray();
      const buffers = [gl.createBuffer(), ...(d.kind ? [gl.createBuffer()] : [])];
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]!);
      gl.bufferData(gl.ARRAY_BUFFER, d.at, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.UNSIGNED_SHORT, true, 0, 0);
      if (d.kind) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[1]!);
        gl.bufferData(gl.ARRAY_BUFFER, d.kind, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_BYTE, 0, 0);
      }
      gl.bindVertexArray(null);
      return {
        vao, bytes: d.n * 5,
        free: () => {
          gl.deleteVertexArray(vao);
          for (const b of buffers) gl.deleteBuffer(b);
        },
      };
    }).vao;
  }

  private program(name: string, source: () => [string, string]): Program {
    const hit = this.programs.get(name);
    if (hit) return hit;
    const { gl } = this;
    const p = gl.createProgram();
    source().forEach((code, i) => {
      const s = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER)!;
      gl.shaderSource(s, code);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`${name}: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(p, s);
      gl.deleteShader(s);
    });
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`${name}: ${gl.getProgramInfoLog(p)}`);
    const u: Uniforms = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number; i < n; i += 1) {
      const { name: id } = gl.getActiveUniform(p, i)!;
      u[id.replace("[0]", "")] = gl.getUniformLocation(p, id);
    }
    const made = { p, u };
    this.programs.set(name, made);
    return made;
  }
}

/** undefined = まだ調べていない、null = いまは描けない。 */
let engine: Engine | null | undefined;
let supported = false;
let slow = false;
const again = new Set<() => void>();
const changed = new Set<() => void>();
/** 使えなくなった GPU を待つ時間（ms）。戻らなければ、描けない環境とみなす。 */
const PATIENCE = 4000;

function support(can: boolean): void {
  if (can === supported) return;
  supported = can;
  for (const f of changed) f();
}

function start(): Engine | null {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: true, stencil: false });
  if (!gl) return null;
  supported = true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  slow = /swiftshader|llvmpipe|software|basic render/i.test(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
  // GPU が使えなくなることがある（スリープ・ドライバの再起動）。戻ったら、作り直して描き直す
  let waiting = 0;
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    engine = null;
    waiting = window.setTimeout(() => support(false), PATIENCE);
  });
  canvas.addEventListener("webglcontextrestored", () => {
    clearTimeout(waiting);
    engine = new Engine(canvas, gl);
    support(true);
    for (const f of again) f();
  });
  return new Engine(canvas, gl);
}

function ready(): Engine | null {
  if (engine === undefined) engine = typeof document === "undefined" ? null : start();
  return engine;
}

/** 立体の図を描ける環境か。 */
export function canDraw(): boolean {
  ready();
  return supported;
}

/** GPU ではなく、計算で描いている（1枚に時間がかかる）。 */
export function isSlow(): boolean {
  ready();
  return slow;
}

/** 描ける環境かどうかが変わったときに呼ぶ。 */
export const onSupport = (f: () => void): void => void changed.add(f);

/** GPU が戻ったときに呼ぶ。返すのは、やめる関数。 */
export function onRestored(f: () => void): () => void {
  again.add(f);
  return () => again.delete(f);
}

/**
 * `to` の canvas いっぱいに描く。`scale` は 1px あたりの画素、`over` は、その何倍の細かさで
 * 描いてから縮めるか。描けなければ何もせず、false を返す。
 */
export function drawScene(to: CanvasRenderingContext2D, scene: Scene, scale: number, over: number): boolean {
  const e = ready();
  if (!e) return false;
  try {
    e.draw(to, scene, scale, over);
    return true;
  } catch (err) {
    // この GPU では動かない。立体の図をあきらめて、スタンダードに戻す
    console.error("立体の図を描けません:", err);
    engine = null;
    support(false);
    return false;
  }
}
