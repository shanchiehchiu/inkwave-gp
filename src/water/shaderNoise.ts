/**
 * 水面系統共用的 GLSL 噪聲程式庫。
 * 只提供 hash 與 value noise —— 波形一律來自 WaveConfig 的 oceanGLSL(),
 * 噪聲僅用於「圖樣」(泡沫碎形、緞帶消散、邊界手繪擾動),不得參與位移。
 */
export const NOISE_GLSL = /* glsl */ `
// 2D → 1D 雜湊(決定性,無取樣紋理)
float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// 值噪聲:雙線性插值的平滑亂數場
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
`
