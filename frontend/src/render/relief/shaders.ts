/**
 * 立体の図を描く GLSL。
 *
 * 山の形は `field`（場所ごとの高さ）だけで決まる。画素ごとに、目からの線が山や層に
 * 当たるところを探し、そこに色・影・線を付ける。だから、どの向きから見ても、
 * 山・線・影が同じ形から出る。
 *
 * 板の座標は camera.ts と同じ（左下が (0, 0)、右上が (1, 1)、z が高さ）。
 */
import { LEVELS } from "./field.ts";
import { MOST_GATES, REACH } from "./gateMap.ts";
import { RAMP } from "./look.ts";

/** 引ける目盛の線の数（軸ごと）。 */
export const MOST_TICKS = 16;

const num = (v: number) => (Number.isInteger(v) ? `${v}.` : String(v));

const HEAD = "#version 300 es\nprecision highp float;\nprecision highp int;\n";

/** 画面いっぱいの三角形1枚。 */
const SCREEN = `
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2. - 1., 0, 1);
}`;

/** 高さ・色・影。STYLE は 0 = 等高線、1 = 模型、2 = 粒。 */
const COMMON = `
uniform sampler2D field;    // [外側にいる細胞の割合, 密度]
uniform vec4 map;           // 板の座標 → field の座標（倍率と、ずらし）
uniform mat4 mvp;
uniform float tall;         // いちばん高いところの高さ
uniform float dark;         // 1 = 黒い背景
uniform float calm;         // 1 = 真上から見ている（影を弱める）
uniform vec3 sun;

vec2 look(vec2 p) {
  vec2 q = p * map.xy + map.zw;
  vec2 on = step(vec2(-1e-4), q) * step(q, vec2(1.0001)); // ふちちょうどの点は、丸めで少し外に出る
  return texture(field, q).rg * on.x * on.y;
}
float outside(vec2 p) { return look(p).r; }
float height(vec2 p) {
#if STYLE == 2
  return pow(max(look(p).g, 0.), .82) * tall;
#else
  float x = max((sqrt(max(outside(p), 0.)) - .115) / .885, 0.);
  return x * x / (x + .035) * 1.035 * tall;
#endif
}

/** なめらかな山がつくる、やわらかい影。0 = 日なた。 */
float shadow(vec3 p, float jitter) {
  float k = length(sun.xy), up = sun.z / k, far = min(.62, (tall - p.z) / up + .02), o = 0.;
  vec2 d = sun.xy / k;
  for (int i = 0; i < 36; i++) {
    float t = (float(i) + jitter) / 36.;
    t = .003 + t * t * far;
    o = max(o, (height(p.xy + d * t) - (p.z + t * up)) / (.010 + t * .34));
  }
  return smoothstep(-.10, 1., o);
}
/** まわりの山にさえぎられていない割合。 */
float openness(vec2 p, float z, float r) {
  float a = 0.;
  for (int i = 0; i < 10; i++) {
    float t = 6.2831853 * (float(i) + .3) / 10., q = i % 2 == 0 ? 1. : .45;
    a += clamp((height(p + vec2(cos(t), sin(t)) * r * q) - z) / (r * q * 1.3), 0., 1.2);
  }
  return 1. - clamp(a / 10., 0., .8);
}
`;

const SCENE = `
in vec2 uv;
out vec4 o;
uniform mat4 inv;
uniform vec2 px;            // 1画素の大きさ（-1〜1 の幅で）
uniform float lineW;        // 線の太さ（画素）
uniform float thick, fall;  // 板の厚みと、机に落ちる影の幅
uniform float edge;         // ゲートの線の濃さ
uniform vec3 ramp[${RAMP}], board, side;
uniform vec3 tone[${MOST_GATES + 1}]; // ゲートの色（明るさ・鮮やかさ・色相）。0 は、どのゲートの外
uniform vec2 ticks[${MOST_TICKS}];
uniform sampler2D gates;    // gateMap.ts
const int LAYERS = ${LEVELS.length};
const float LEVEL[${LEVELS.length}] = float[](${LEVELS.map(num).join(", ")});

// ---- 色 ----
vec3 lch(float l, float c, float h) {
  float a = c * cos(h), b = c * sin(h);
  vec3 q = vec3(l + .3963377774 * a + .2158037573 * b, l - .1055613458 * a - .0638541728 * b, l - .0894841775 * a - 1.291485548 * b);
  q = q * q * q;
  vec3 r = clamp(vec3(4.0767416621 * q.x - 3.3077115913 * q.y + .2309699292 * q.z,
                      -1.2684380046 * q.x + 2.6097574011 * q.y - .3413193965 * q.z,
                      -.0041960863 * q.x - .7034186147 * q.y + 1.707614701 * q.z), 0., 1.);
  return mix(12.92 * r, 1.055 * pow(r, vec3(1. / 2.4)) - .055, step(.0031308, r));
}
vec3 tint(float h) {
  float x = clamp(h, 0., 1.) * ${num(RAMP - 1)};
  int i = int(floor(x));
  return mix(ramp[i], ramp[min(i + 1, ${RAMP - 1})], fract(x));
}
float hash(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
/** 紙の繊維 */
float fibre(vec2 q) {
  vec2 i = floor(q), f = fract(q);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y) - .5;
}

// ---- 1画素が、板の上でどれだけにあたるか（線の太さを画面でそろえる） ----
mat2 J;
vec2 hop(vec2 c, vec3 at, vec3 n) {
  vec4 a = inv * vec4(c, -1, 1), b = inv * vec4(c, 1, 1);
  vec3 e = a.xyz / a.w, d = b.xyz / b.w - e;
  float k = dot(d, n);
  return (e + d * (dot(at - e, n) / (abs(k) < 1e-5 ? 1e-5 : k))).xy;
}
float perPixel(vec2 slope) { return max(length(slope * J), 1e-7); }

// ---- ゲート ----
vec4 gateCell(vec2 q) {
  int n = textureSize(gates, 0).x;
  ivec2 i = ivec2(floor(q * float(n)));
  return any(lessThan(i, ivec2(0))) || any(greaterThanEqual(i, ivec2(n))) ? vec4(1, 0, 0, 0) : floor(texelFetch(gates, i, 0) * 255. + .5);
}
int gateAt(vec2 p) { return int(gateCell(p * map.xy + map.zw).a); }
/** いちばん近い線までの距離。who はその線のゲート、slope は離れていく向き。 */
float lineAt(vec2 p, out int who, out vec2 slope) {
  float n = float(textureSize(gates, 0).x);
  vec2 q = p * map.xy + map.zw;
  vec4 v = gateCell(q);
  who = int(v.b);
  float a = v.g / 256. * 6.2831853;
  vec2 to = vec2(cos(a), sin(a));
  slope = to * map.xy;
  return who == 0 ? 9. : abs(v.r / 255. * ${REACH} + dot(q - (floor(q * n) + .5) / n, to));
}

/** 目盛の線と、板のふち */
float grid(vec2 p) {
  vec2 f = vec2(perPixel(vec2(1, 0)), perPixel(vec2(0, 1)));
  float g = 0.;
  for (int i = 0; i < ${MOST_TICKS}; i++) {
    vec2 d = 1. - smoothstep(.55 * lineW, .55 * lineW + 1., abs(p - ticks[i]) / f);
    g = max(g, max(d.x, d.y));
  }
  vec2 e = min(p, 1. - p) / f;
  return max(g, 1.7 * (1. - smoothstep(.9 * lineW, .9 * lineW + 1., min(e.x, e.y))));
}
vec3 ground(vec2 p, int g) {
  vec3 c = mix(board, mix(vec3(.20, .29, .40), vec3(.80, .88, .97), dark), grid(p) * mix(.20, .13, dark));
  return g > 0 ? mix(c, lch(mix(.86, .42, dark), tone[g].y * .55, tone[g].z), mix(.20, .24, dark)) : c;
}

#if STYLE == 1
/** 層の紙の色。上の層ほど濃い（黒い背景では明るい）。 */
vec3 paper(int k, int g) {
  float x = float(k - 1) / float(LAYERS - 1);
  vec3 t = tone[g];
  float c = t.y * mix(.34, 1., pow(x, .75));
  return dark > .5
    ? lch(g == 0 ? mix(.37, .66, pow(x, .9)) : mix(.43, .85, pow(x, .9)), c * .92, t.z)
    : lch(mix(.925, t.x, pow(x, 1.05)), c, t.z + .10 * x);
}
vec2 slopeAt(vec2 p, float e) {
  return vec2(outside(p + vec2(e, 0)) - outside(p - vec2(e, 0)), outside(p + vec2(0, e)) - outside(p - vec2(0, e))) / (2. * e);
}
/** 層の横の面の色。ゲートの線とほぼ重なるところでは、内と外が細かく入れ替わるので、まわりとならす。 */
vec3 rimPaper(vec2 p, vec2 inward, int k) {
  vec2 along = vec2(-inward.y, inward.x);
  vec3 c = vec3(0);
  for (int i = -5; i <= 5; i++) c += paper(k, gateAt(p + inward * .003 + along * .002 * float(i)));
  return c / 11.;
}
/** 層 k の上に落ちる、すぐ上の層の影 */
float under(vec2 p, int k, float step_) {
  vec2 d = sun.xy / sun.z;
  float o = 0.;
  for (int j = k + 1; j <= LAYERS && j <= k + 3; j++) {
    float up = float(j - k) * step_;
    vec2 q = p + d * up;
    float away = (outside(q) - LEVEL[j - 1]) / (length(slopeAt(q, .0035)) + 1e-3);
    o = max(o, smoothstep(-1., 1., away / (.0022 + up * .30)) * (1. - .18 * float(j - k - 1)));
  }
  return o;
}
#endif

void main() {
  vec2 c = uv * 2. - 1.;
  vec4 a = inv * vec4(c, -1, 1), b = inv * vec4(c, 1, 1);
  vec3 eye = a.xyz / a.w, d = b.xyz / b.w - eye;
  d.x += d.x == 0. ? 1e-6 : 0.;
  d.y += d.y == 0. ? 1e-6 : 0.;
  // 目からの線が、板の上空にいるあいだ（in0〜in1）と、山のてっぺんの高さ・床に着くところ
  vec2 ta = -eye.xy / d.xy, tb = (1. - eye.xy) / d.xy, lo = min(ta, tb), hi = max(ta, tb);
  float in0 = max(lo.x, lo.y), in1 = min(hi.x, hi.y);
  float roof = (tall * 1.03 + .001 - eye.z) / d.z, floor_ = -eye.z / d.z;
  float from = max(roof, in0), to = min(floor_, in1);
  bool hit = false, wall = false, cut = false; // cut = 板のふちで切れた断面
  int layer = 0;
  float t = from;

  if (from < to - 1e-6) {
#if STYLE == 0
    if (calm > .999) {
      vec3 p = eye + d * floor_;
      t = (height(p.xy) - eye.z) / d.z;
      hit = true;
    } else {
      float before = from;
      for (int i = 0; i <= 110; i++) {
        t = mix(from, to, float(i) / 110.);
        vec3 p = eye + d * t;
        if (p.z <= height(p.xy) + 1e-6) {
          hit = true;
          if (i == 0) wall = from > roof + 1e-6;
          else {
            float x0 = before, x1 = t;
            for (int k = 0; k < 7; k++) {
              float m = .5 * (x0 + x1);
              vec3 q = eye + d * m;
              if (q.z <= height(q.xy)) x1 = m; else x0 = m;
            }
            t = x1;
          }
          break;
        }
        before = t;
      }
    }
#elif STYLE == 1
    float step_ = tall / float(LAYERS);
    for (int k = LAYERS; k >= 1 && !hit; k--) {
      float top = float(k) * step_, over = (top - eye.z) / d.z, below = (top - step_ - eye.z) / d.z, level = LEVEL[k - 1];
      float s0 = max(over, in0), s1 = min(below, in1);
      if (s0 > s1) continue;
      if (outside((eye + d * s0).xy) > level) {
        hit = true; layer = k; t = s0;
        wall = cut = s0 > over + 1e-6;
        break;
      }
      float before = s0;
      for (int i = 1; i <= 7; i++) {
        float q = mix(s0, s1, float(i) / 7.);
        if (outside((eye + d * q).xy) > level) {
          float x0 = before, x1 = q;
          for (int m = 0; m < 5; m++) {
            float h = .5 * (x0 + x1);
            if (outside((eye + d * h).xy) > level) x1 = h; else x0 = h;
          }
          t = x1; hit = wall = true; layer = k;
          break;
        }
        before = q;
      }
    }
#endif
    if (!hit && floor_ <= in1 + 1e-6 && floor_ >= in0) { t = floor_; hit = true; }
  }

  vec3 at = eye + d * t, col;
  if (hit) {
    vec2 p = clamp(at.xy, 1e-6, 1. - 1e-6);
    vec3 n = vec3(0, 0, 1);
#if STYLE == 0
    const float e = .0028;
    n = normalize(vec3(height(p - vec2(e, 0)) - height(p + vec2(e, 0)), height(p - vec2(0, e)) - height(p + vec2(0, e)), 2. * e));
#endif
    J = mat2(clamp(hop(c + vec2(px.x, 0), at, n) - p, -.05, .05), clamp(hop(c + vec2(0, px.y), at, n) - p, -.05, .05));
    float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
    int g = gateAt(p);
    vec3 base = ground(p, g);

#if STYLE == 0
    float v = outside(p), h = height(p), on = smoothstep(.012, .030, v), hh = h / tall;
    float shade = shadow(vec3(p, h + .002), jitter), open = openness(p, h, .040);
    if (wall) n = normalize(vec3(n.xy * .2, 1.));
    float below = 0.;
    for (int i = 0; i < LAYERS; i++) if (v > LEVEL[i]) below = float(i + 1);
    vec3 T = tint(mix(hh, (below + .35) / (float(LAYERS) + .6), .45));
    float slope = 1. - n.z, facing = dot(n.xy, normalize(sun.xy)) / max(length(n.xy), 1e-3);
    vec3 lit = mix(vec3(1.09, 1.07, 1.03), vec3(1.22, 1.17, 1.08), dark), dim = mix(vec3(.86, .89, .955), vec3(.50, .56, .70), dark);
    T = mix(T, pow(T, vec3(1.62)), smoothstep(0., .62, slope) * (1. - smoothstep(-.75, .35, facing)) * .72 * (1. - dark));
    vec3 light = mix(vec3(1), mix(dim, lit, smoothstep(-.80, .75, facing)), smoothstep(0., .62, slope));
    light *= mix(vec3(1), mix(vec3(.76, .82, .93), vec3(.55, .61, .74), dark), shade * (1. - .55 * smoothstep(-.2, .8, -facing) * slope) * (1. - .62 * calm * (1. - on)));
    light *= mix(1., open, .55);
    light = mix(light, vec3(1), .22 * calm);
    col = mix(base, T, on) * light;
    col += pow(max(0., dot(reflect(normalize(d), n), sun)), 12.) * (1. - shade) * on * mix(.13, .12, dark) * vec3(1., .98, .94);
    if (wall) col = mix(tint(at.z / tall), board, .10) * .94;
    else {
      // 等高線。混み合うところでは薄くする
      vec2 up = vec2(outside(p + vec2(e, 0)) - outside(p - vec2(e, 0)), outside(p + vec2(0, e)) - outside(p - vec2(0, e))) / (2. * e);
      float f = perPixel(up), ink = 0., half_ = 0.;
      for (int i = 0; i < LAYERS; i++) {
        float m = abs(LEVEL[i] - .5) < .01 ? 1. : 0., w = lineW * (.40 + .42 * m);
        float q = 1. - smoothstep(w, w + 1., abs(v - LEVEL[i]) / f);
        if (q > ink) { ink = q; half_ = m; }
      }
      ink *= 1. - smoothstep(.40, .85, f / max(.10 * sqrt(v), .02));
      col = mix(col, mix(vec3(.10, .13, .17), vec3(1., .97, .90), dark), ink * mix(.34, .40, dark) * (1. + .9 * half_));
    }
#elif STYLE == 1
    float step_ = tall / float(LAYERS), v = outside(p);
    vec2 up = slopeAt(p, .0035);
    float gk = length(up) + 1e-3;
    if (layer > 0) base = wall && !cut ? rimPaper(p, up / gk, layer) : paper(layer, g);
    if (cut) col = base * mix(.90, 1.05, dark);
    else if (wall) {
      float lit = max(0., dot(-up / gk, normalize(sun.xy))) * .55 + .45;
      col = mix(base, dark > .5 ? base * 1.35 + .04 : vec3(1), mix(.42, .55, dark))
        * mix(mix(vec3(.80, .875, 1.), vec3(.74, .84, 1.), dark) * .70, vec3(1.05, 1.005, .955), lit);
    } else {
      float one = .5 * (length(J[0]) + length(J[1]));
      float shade = max(under(p, layer, step_), shadow(vec3(p, at.z + step_ * .6), jitter) * .85);
      float near = layer < LAYERS ? exp(-clamp((LEVEL[layer] - v) / gk, 0., 1.) / (step_ * .55)) : 0.; // 上の層のきわの暗がり
      float rim = layer > 0 ? exp(-max(0., (v - LEVEL[layer - 1]) / gk) / (one * 1.25)) : 0.;          // 紙のふち
      col = base * (1. + .024 * fibre(p * vec2(520, 190)) + .020 * fibre(p * vec2(150, 610)) + .016 * fibre(p * 1300.));
      col *= mix(vec3(1), mix(vec3(.60, .68, .82), vec3(.30, .34, .44), dark), shade * mix(.78, .88, dark) * (layer == 0 ? 1. - .62 * calm : 1.));
      col *= 1. - near * mix(.17, .34, dark);
      col = mix(col, dark > .5 ? col * 1.5 + .06 : vec3(1), rim * mix(.62, .50, dark) * (1. - .6 * shade));
    }
#else
    float shade = shadow(vec3(p, .0005), jitter);
    col = base * mix(vec3(1), mix(vec3(.58, .66, .80), vec3(.30, .35, .46), dark), shade * mix(.52, .16, calm)) * mix(1., openness(p, 0., .05), .62);
#endif

    if (edge > 0. && !(STYLE == 1 && wall)) {
      int who;
      vec2 out_;
      float far = lineAt(p, who, out_) / perPixel(out_), w = lineW * .80;
      if (who > 0) {
        float halo = 1. - smoothstep(w + lineW, w + 2.6 * lineW, far);
        col = mix(col, vec3(mix(1., .04, dark)), halo * .55 * edge * (1. - .8 * smoothstep(.02, .30, 1. - n.z)));
        col = mix(col, lch(mix(tone[who].x * .86, .80, dark), tone[who].y * 1.05, tone[who].z), (1. - smoothstep(w, w + 1., far)) * edge);
      }
    }
  } else {
    // 板の横の面
    float sx = d.x > 0. ? ta.x : tb.x, sy = d.y > 0. ? ta.y : tb.y;
    vec3 p1 = eye + d * sx, p2 = eye + d * sy;
    bool h1 = p1.y >= 0. && p1.y <= 1. && p1.z <= 0. && p1.z >= -thick;
    bool h2 = p2.x >= 0. && p2.x <= 1. && p2.z <= 0. && p2.z >= -thick;
    if (!h1 && !h2) {
      // 机に落ちる影
      vec2 q = abs((eye + d * ((-thick - .004 - eye.z) / d.z)).xy + sun.xy * .010 - .5) - .5;
      float far = length(max(q, 0.)) + min(max(q.x, q.y), 0.);
      float k = pow(1. - clamp((far + fall * .25) / (fall * 1.25), 0., 1.), 2.6) * mix(.30, .75, dark);
      o = vec4(mix(vec3(.10, .15, .24), vec3(0), dark) * k, k);
      gl_FragDepth = .99999;
      return;
    }
    at = h1 ? p1 : p2;
    col = side * mix(1., .88, clamp(-at.z / max(thick, 1e-5), 0., 1.)) * (h1 ? .93 : 1.);
  }
  o = vec4(clamp(col, 0., 1.), 1);
  vec4 q = mvp * vec4(at, 1);
  gl_FragDepth = clamp(q.z / q.w * .5 + .5, 0., 1.);
}`;

/** 1粒 = 1細胞。`solid` が 0 なら、平らな点（いちばん外の線の外にいる細胞）。 */
const BEAD_V = `
layout(location = 0) in vec2 spot;
layout(location = 1) in uint kind;
uniform sampler2D colors;
uniform float size, unit, solid;
out vec3 color;
out float shade;

/** 0〜1 の、番号で決まる散らし。整数で計算する（小数の式は、番号が大きいと値が偏る）。 */
float rnd(int n) {
  uint h = (uint(n) ^ 0x9e3779b9u) * 0x85ebca6bu;
  h = (h ^ (h >> 13)) * 0xc2b2ae35u;
  return float((h ^ (h >> 16)) >> 8) / 16777216.;
}

void main() {
  vec2 p = (spot - map.zw) / map.xy;
  if (any(lessThan(p, vec2(0))) || any(greaterThan(p, vec2(1)))) { gl_Position = vec4(9); return; }
  int id = gl_VertexID;
  float v = outside(p), z = .0015;
  color = texelFetch(colors, ivec2(int(kind), 0), 0).rgb;
  if (solid > .5) {
    const float e = .006;
    z = height(p) * rnd(id) + size * .42;
    vec2 n = normalize(vec3(height(p - vec2(e, 0)) - height(p + vec2(e, 0)), height(p - vec2(0, e)) - height(p + vec2(0, e)), 2. * e)).xy;
    float lit = .87 + .19 * smoothstep(-.75, .8, dot(n, normalize(sun.xy)));
    shade = mix(lit, 1., .45 * calm) * (1. - mix(.20, .10, calm) * shadow(vec3(p, z), .5)) * (.94 + .12 * rnd(id + 1000003));
    // 灰色の粒は、密なところほど濃くする（色の差がないと、山に見えない）
    float grey = 1. - smoothstep(.04, .16, max(color.r, max(color.g, color.b)) - min(color.r, min(color.g, color.b)));
    float dense = smoothstep(.02, .70, v);
    color *= mix(vec3(mix(1.04, .93, dense)),
                 mix(mix(vec3(1.17, 1.17, 1.16), vec3(.62, .64, .68), dark), mix(vec3(.66, .70, .76), vec3(1.55, 1.58, 1.62), dark), dense), grey);
  } else {
    shade = 1. - .3 * shadow(vec3(p, .001), .5);
  }
  gl_Position = mvp * vec4(p, z, 1);
  gl_PointSize = max(1., size * unit / gl_Position.w);
}`;

const BEAD_F = `
in vec3 color;
in float shade;
uniform float solid;
out vec4 o;
void main() {
  vec2 q = (gl_PointCoord - .5) * 2.;
  float r = dot(q, q);
  if (r > 1.) discard;
  if (solid < .5) { o = vec4(color * shade, 1) * .7; return; }
  float l = max(0., dot(vec3(q.x, -q.y, sqrt(1. - r)), vec3(-.52, .46, .72)));
  vec3 c = pow(color, vec3(1. + .55 * (1. - shade))) * shade * (.69 + .47 * l) + vec3(1., .98, .95) * pow(l, 14.) * .22 * shade;
  o = vec4(min(c, 1.), 1);
}`;

const FLAT_V = `
layout(location = 0) in vec3 p;
layout(location = 1) in vec4 c;
uniform mat4 mvp;
out vec4 color;
void main() { color = vec4(c.rgb * c.a, c.a); gl_Position = mvp * vec4(p, 1); }`;

const FLAT_F = `
in vec4 color;
out vec4 o;
void main() { o = color; }`;

const styled = (style: number, code: string) => `${HEAD}#define STYLE ${style}\n${COMMON}${code}`;

export const sceneProgram = (style: number): [string, string] => [HEAD + SCREEN, styled(style, SCENE)];
export const beadProgram = (style: number): [string, string] => [styled(style, BEAD_V), HEAD + BEAD_F];
/** 色の付いた三角形（ゲートに立てる透ける塀と、奥の壁）。 */
export const FLAT_PROGRAM: [string, string] = [HEAD + FLAT_V, HEAD + FLAT_F];
