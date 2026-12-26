#version 300 es
// Upright sheets of acrylic on a studio floor, one per bar, ray traced.
// Each scene function is called from one place and loops start at Z (always 0): ANGLE's D3D compiler
// inlines every call site and unrolls every fixed loop, which costs seconds.
precision highp float;
precision highp int;
out vec4 outColor;

uniform vec2 R;            // canvas, device px
uniform vec2 J;            // sub-pixel jitter and picture shift, device px
uniform vec2 Q;            // jitter of the light, for soft shadows
uniform vec3 ro, U, V, W;  // camera
uniform float HALF, GRAY;  // half the row, how stale
uniform float DARK;        // 1 in the dark theme
uniform int COUNT;
uniform vec4 PR;           // the dates on the floor: centre, half size
uniform float ZM;
uniform int Z;
uniform highp sampler2D D; // three texels per sheet: four cumulative tops, four more, then x, height off the floor, glow, own height as a part of HT
uniform sampler2D PRINT;
uniform float TH, DZ, HT;  // half thickness, half depth, height of a sheet
uniform vec3 PERSON[8];
uniform vec3 WALL, FLOOR, INK;
uniform int HOLES;         // stretches nothing is known about
uniform vec2 HOLE[8];

const float RADIUS = 0.085;
const vec3 CLEAR = vec3(0.80, 0.80, 0.84);

// What fills a sheet at height y (0..1): colour, and 0 in alpha where it is clear.
vec4 segment(float y, vec4 a, vec4 b) {
  int k = y < a.x ? 0 : y < a.y ? 1 : y < a.z ? 2 : y < a.w ? 3 : y < b.x ? 4 : y < b.y ? 5 : y < b.z ? 6 : y < b.w ? 7 : 8;
  if (k == 8) return vec4(CLEAR, 0.0);
  return vec4(PERSON[k], 1.0);
}

float roundRect(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// The first sheet standing at x or further along: they are in order, but not evenly spaced.
int seek(float x) {
  int a = 0, b = COUNT;
  for (int n = Z; n < 8; n++) {
    if (a >= b) break;
    int m = (a + b) / 2;
    if (texelFetch(D, ivec2(m, 2), 0).x < x) a = m + 1; else b = m;
  }
  return a;
}

// Which sheets a ray can touch: x = first, y = last, or y < x for none.
ivec2 span(vec3 p, vec3 d) {
  vec3 b = vec3(HALF + 0.5, HT * 0.5 + 0.35, DZ + 0.01);
  vec3 c = p - vec3(0.0, HT * 0.5 + 0.35, 0.0);
  vec3 iv = 1.0 / d;
  vec3 a = -c * iv, k = abs(iv) * b;
  vec3 u = a - k, v = a + k;
  float n = max(max(u.x, max(u.y, u.z)), 0.0), f = min(v.x, min(v.y, v.z));
  if (n > f) return ivec2(1, 0);
  float g = p.x + d.x * n, h = p.x + d.x * f;
  return ivec2(seek(min(g, h) - TH - 0.02), seek(max(g, h) + TH + 0.02) - 1);
}

// The light that gets from p to the lamp through the coloured sheets.
vec3 light(vec3 p, vec3 l) {
  vec3 through = vec3(1.0);
  ivec2 s = span(p, l);
  for (int i = s.x; i <= s.y; i++) {
    vec4 at = texelFetch(D, ivec2(i, 2), 0);
    float t = (at.x - p.x) / l.x;
    if (t < 0.0) continue;
    vec3 q = p + l * t;
    float hh = HT * 0.5 * at.w;
    float d = roundRect(vec2(q.y - at.y - hh, q.z), vec2(hh, DZ), min(RADIUS, hh));
    if (d > 0.0) continue;
    vec4 c = segment((q.y - at.y) / HT, texelFetch(D, ivec2(i, 0), 0), texelFetch(D, ivec2(i, 1), 0));
    float edge = smoothstep(-0.045, 0.0, d);
    through *= mix(mix(vec3(0.975), mix(vec3(1.0), c.rgb * 1.1 + 0.10, 0.62), c.a), vec3(0.72), edge * 0.5);
  }
  return max(through, vec3(0.05));
}

float print(sampler2D s, vec2 p, vec2 extent) {
  float ink = texture(s, p / extent * 0.5 + 0.5).a;
  return any(greaterThan(abs(p), extent)) ? 0.0 : ink;
}

vec3 floorColor(vec3 p) {
  vec3 l = normalize(vec3(0.62 + Q.x * 0.05, 1.15, -0.52 + Q.y * 0.05));
  vec3 lit = light(p + vec3(0.0, 0.002, 0.0), l);
  vec2 q = abs(p.xz) - vec2(HALF, DZ);
  float ao = 1.0 - 0.18 * exp(-max(max(q.x, q.y), 0.0) * 3.0);
  vec3 base = FLOOR * (lit * 0.86 + 0.14) * ao;
  // In the dark, a shadow hardly shows. The sheets throw a little of their colour on the floor instead.
  if (DARK > 0.5) base = FLOOR * ao + (vec3(1.0) - lit) * 0.002 + (lit - vec3(min(lit.r, min(lit.g, lit.b)))) * 0.045;
  for (int i = Z; i < HOLES; i++) {
    if (p.x > HOLE[i].x && p.x < HOLE[i].y && abs(p.z) < DZ) {
      float stripe = step(0.62, fract((p.x + p.z) * 3.2));
      base = mix(base, INK, mix(0.035, 0.015, DARK) + stripe * mix(0.14, 0.05, DARK));
    }
  }
  return mix(base, INK, print(PRINT, p.xz - PR.xy, PR.zw) * 0.86);
}

void main() {
  vec2 uv = (2.0 * (gl_FragCoord.xy + J) - R) * ZM / R.y;
  vec3 rd = normalize(uv.x * U + uv.y * V + 3.6 * W);
  vec3 through = vec3(1.0), c = vec3(0.0);
  float floorAt = rd.y < 0.0 ? -ro.y / rd.y : 1e9;

  ivec2 sp = span(ro, rd);
  for (int n = 0; n <= sp.y - sp.x; n++) {
    int i = rd.x > 0.0 ? sp.x + n : sp.y - n;
    vec4 da = texelFetch(D, ivec2(i, 0), 0), db = texelFetch(D, ivec2(i, 1), 0), at = texelFetch(D, ivec2(i, 2), 0);
    float hh = HT * 0.5 * at.w;
    vec3 b = vec3(TH, hh, DZ), oo = ro - vec3(at.x, hh + at.y, 0.0);
    vec3 iv = 1.0 / rd, a = -oo * iv, k = abs(iv) * b, t1 = a - k, t2 = a + k;
    float tn = max(t1.x, max(t1.y, t1.z)), tf = min(t2.x, min(t2.y, t2.z));
    if (tn > tf || tf < 0.0 || tn > floorAt) continue;
    tf = min(tf, floorAt);
    vec3 m = oo + rd * (tn + tf) * 0.5;
    float d = roundRect(m.yz, b.yz, min(RADIUS, hh));
    if (d > 0.0) continue;
    float len = min((tf - tn) / (2.0 * TH), 7.0);
    bool side = t1.x >= max(t1.y, t1.z);
    float y = min((m.y + hh) / HT, at.w - 1e-4);
    vec4 s = segment(y, da, db);
    float edge = side ? smoothstep(-0.050, -0.005, d) : 1.0;
    vec3 tint = exp(-(1.0 - mix(s.rgb, s.rgb * 0.93 + 0.05, s.a)) * mix(0.055, 0.34, s.a) * len * 1.25);
    vec3 glow = mix(mix(vec3(0.012), vec3(0.002), DARK), s.rgb * (0.10 + 0.05 * y), s.a);
    float fresnel = 0.035 + 0.9 * pow(1.0 - abs(rd.x), 6.0);
    vec3 rf = reflect(rd, vec3(-sign(rd.x), 0.0, 0.0));
    float sky = (0.75 + 0.5 * smoothstep(0.0, 0.9, rf.y) + 1.1 * smoothstep(0.10, 0.0, abs(rf.z * 0.9 + rf.y * 0.35 - 0.05) - 0.05)) * mix(1.0, 0.12, DARK);
    vec3 cc = glow + (side ? fresnel * sky * mix(0.55, 1.0, s.a) * (1.0 - s.a * 0.5 * DARK) * vec3(0.95, 0.96, 1.0) : vec3(0.0));
    // The engraved scale: a tick each 10%, longer at the half, near the front edge; and a line where colours meet.
    if (side) {
      float g = abs(fract(y * 10.0 + 0.5) - 0.5) * HT * 0.1, tickLen = abs(y - 0.5) < 0.05 ? 0.30 : 0.16;
      float tick = smoothstep(0.010, 0.004, g) * step(DZ - tickLen, m.z) * step(m.z, DZ - 0.07) * step(0.05, y) * step(y, 0.95);
      cc += tick * mix(0.30, 0.05, DARK) * mix(0.25, 1.0, s.a);
      vec4 e = abs(da - y), f = abs(db - y);
      float line = min(min(min(e.x, e.y), min(e.z, e.w)), min(min(f.x, f.y), min(f.z, f.w))) * HT;
      cc += smoothstep(0.014, 0.004, line) * mix(0.22, 0.06, DARK) * step(0.01, db.w);
    }
    // Against a dark room, coloured acrylic has to hold its own light to read as that colour.
    // In the light, a little of the same keeps a pane on its own from looking washed out.
    float solid = s.a * mix(0.30, 0.62, DARK);
    if (solid > 0.0) {
      vec3 hc = s.rgb * (side ? 0.80 + 0.22 * y : t1.y > t1.z ? 1.25 : 0.95);
      c += through * hc * solid;
      through *= 1.0 - solid;
    }
    if (edge > 0.0) {
      vec3 ec = mix(mix(vec3(0.93, 0.94, 0.97), vec3(0.085, 0.09, 0.115), DARK), mix(s.rgb, vec3(1.0), 0.10) * 1.12, s.a);
      float al = edge * mix(mix(0.24, 0.40, DARK), 0.92, s.a);
      if (!side && t1.y > t1.z) ec *= 1.12;
      c += through * ec * al;
      through *= 1.0 - al;
    }
    c += through * cc * (1.0 + at.z);
    through *= tint * (1.0 - fresnel * mix(0.5, 0.15, DARK));
    if (max(through.x, max(through.y, through.z)) < 0.02) break;
  }

  vec3 back = WALL;
  if (rd.y < 0.0) {
    vec3 p = ro + rd * (-ro.y / rd.y);
    back = mix(floorColor(p), WALL, smoothstep(9.0, 24.0, length(p.xz)));
  }
  c += through * back;
  c = c / (1.0 + max(c - 1.0, 0.0) * 0.6);
  c = mix(c, vec3(dot(c, vec3(0.3, 0.59, 0.11))), GRAY);
  outColor = vec4(pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.05)), 1.0);
}
