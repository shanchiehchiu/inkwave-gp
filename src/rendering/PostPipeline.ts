import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from './ToonMaterial'
import type { GameContext } from '../core/Context'

/**
 * 賽璐璐後製管線(完整版)。
 * API 契約:constructor(ctx) / setSize(w, h, pixelRatio) / render(dt)
 *
 * 結構(共 2 個 pass,遠低於 3 個全螢幕 pass 的預算):
 *   1. 場景 → MSAA(4x)WebGLRenderTarget(帶 depthTexture,深度隨 blit 解析)
 *   2. 全螢幕合成 pass:
 *      - Sobel/曲率邊緣偵測(線性深度)+ 由深度重建的螢幕空間法線邊
 *        → 畫「內部墨線」(甲板縫、擋風邊等),與反轉外殼的外輪廓互補。
 *        刻意「不」用 scene.overrideMaterial 預繪法線:水面與描邊都有
 *        自訂頂點位移,override 會畫錯 —— 法線一律由深度重建。
 *      - 大深度落差(外輪廓)被明確排除,避免把反轉外殼描邊加粗成雙重線。
 *      - 閾值與強度隨距離衰減:遠處完全不出線,不會有噪線。
 *      - 輕微暗角 + 輕度飽和/對比曲線(動畫膠片感)。
 *
 * 效能:合成 shader 對「近處且非天空」的像素才做全部取樣(提早分支退出),
 * 海平面遠處與天空只付出一次深度取樣的成本。熱路徑零配置。
 */

/** 內部墨線完全淡出的視距(公尺)。超過此距離交給外殼描邊+距離霧。 */
const LINE_FAR = 150

const POST_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`

const POST_FRAG = /* glsl */ `
precision highp float;

uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform vec2 uTexel;        // 1 / 繪製緩衝尺寸
uniform mat4 uProjInv;      // 相機投影反矩陣(重建視空間座標用)
uniform float uNear;
uniform float uFar;
uniform vec3 uInk;
uniform vec3 uHazeColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uLineFar;     // 內線淡出距離
uniform float uAspect;

varying vec2 vUv;

// ── 透視深度 → 線性視距(正值,公尺)──
float linearZ(float d) {
  float z = d * 2.0 - 1.0;
  return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));
}

float depthAt(vec2 uv) { return texture2D(tDepth, uv).x; }

// ── 由深度重建視空間座標 ──
vec3 viewPos(vec2 uv) {
  float d = depthAt(uv);
  vec4 p = uProjInv * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}

// ── 由深度重建螢幕空間法線(前向差分,3 次取樣)──
vec3 viewNormal(vec2 uv, vec2 texel) {
  vec3 c = viewPos(uv);
  vec3 r = viewPos(uv + vec2(texel.x, 0.0));
  vec3 u = viewPos(uv + vec2(0.0, texel.y));
  return normalize(cross(r - c, u - c));
}

void main() {
  vec3 col = texture2D(tColor, vUv).rgb;

  // 中心線性深度:天空(遠平面)與遠景直接跳過所有邊緣偵測
  float zC = linearZ(depthAt(vUv));
  float fade = 1.0 - smoothstep(uLineFar * 0.45, uLineFar, zC);

  if (fade > 0.003) {
    vec2 t = uTexel;

    // ── 3x3 線性深度 ──
    float zL = linearZ(depthAt(vUv + vec2(-t.x, 0.0)));
    float zR = linearZ(depthAt(vUv + vec2( t.x, 0.0)));
    float zU = linearZ(depthAt(vUv + vec2(0.0,  t.y)));
    float zD = linearZ(depthAt(vUv + vec2(0.0, -t.y)));
    float zLU = linearZ(depthAt(vUv + vec2(-t.x,  t.y)));
    float zRU = linearZ(depthAt(vUv + vec2( t.x,  t.y)));
    float zLD = linearZ(depthAt(vUv + vec2(-t.x, -t.y)));
    float zRD = linearZ(depthAt(vUv + vec2( t.x, -t.y)));

    // 外輪廓判定(絕對公尺):落差大 = 反轉外殼已經畫過的輪廓,
    // 這裡完全讓開,免得把墨線加粗成兩倍;波峰互相遮擋的中等落差也在此被排除
    float gap = max(max(abs(zL - zC), abs(zR - zC)), max(abs(zU - zC), abs(zD - zC)));
    float silhouette = smoothstep(0.3, 0.8, gap);

    // 一階梯度:掠射角表面(遠處水面)的相鄰像素深度差很大,
    // MSAA 深度解析在這種地方會產生混合值 → 用梯度自動抬高閾值,徹底壓掉噪線
    float grad = 0.5 * (abs(zR - zL) + abs(zU - zD));
    float grazing = 1.0 - smoothstep(0.006, 0.02, grad / zC);

    // ── 深度「曲率」邊(二階差分):平面為 0,只有階差/摺痕產生尖峰 ──
    float curv = abs(zL + zR - 2.0 * zC) + abs(zU + zD - 2.0 * zC)
               + 0.5 * (abs(zLU + zRD - 2.0 * zC) + abs(zRU + zLD - 2.0 * zC));
    // 閾值 = 基礎項 + 絕對距離項(遠處大幅放寬)+ 梯度項(掠射補償)
    float depthEdge = smoothstep(1.0, 1.9, curv / (0.05 + 0.014 * zC + grad));

    // ── 螢幕空間法線邊(左右/上下重建法線的夾角)──
    vec3 nL = viewNormal(vUv + vec2(-t.x, 0.0), t);
    vec3 nR = viewNormal(vUv + vec2( t.x, 0.0), t);
    vec3 nU = viewNormal(vUv + vec2(0.0,  t.y), t);
    vec3 nD = viewNormal(vUv + vec2(0.0, -t.y), t);
    float nEdge = max(1.0 - dot(nL, nR), 1.0 - dot(nU, nD));
    // 閾值高:只抓 60° 以上的硬摺痕(甲板縫、擋風邊),
    // 波面那種連續起伏完全不觸發;掠射角處一律抑制
    float normalEdge = smoothstep(0.55, 0.95, nEdge) * grazing;

    // 外輪廓處全部讓開;其餘取兩者最大
    float edge = max(depthEdge, normalEdge) * (1.0 - silhouette) * fade;

    // 墨線也要吃距離霧(與 Outline.ts 同一語言)
    float fogF = smoothstep(uFogNear, uFogFar, zC);
    vec3 inkCol = mix(uInk, uHazeColor, fogF);
    col = mix(col, inkCol, edge * 0.85);
  }

  // ── 輕度飽和 + 對比曲線:動畫膠片感,刻意收斂不過度 ──
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, 1.07);
  col = (col - 0.5) * 1.035 + 0.5;

  // ── 輕微暗角:只吃到最角落 ──
  vec2 vc = (vUv - 0.5) * vec2(uAspect, 1.0);
  float vig = smoothstep(0.62, 1.18, length(vc));
  col *= 1.0 - vig * 0.14;

  gl_FragColor = vec4(col, 1.0);
}
`

export class PostPipeline {
  private ctx: GameContext
  private sceneRT: THREE.WebGLRenderTarget
  private postScene = new THREE.Scene()
  private postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  private postMat: THREE.ShaderMaterial

  constructor(ctx: GameContext) {
    this.ctx = ctx

    // 場景 RT:MSAA 4x + 深度貼圖(three 於解析時把深度一併 blit 出來)
    const depthTexture = new THREE.DepthTexture(2, 2)
    depthTexture.type = THREE.UnsignedIntType
    this.sceneRT = new THREE.WebGLRenderTarget(2, 2, {
      samples: 4,
      depthBuffer: true,
      depthTexture,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
    })

    this.postMat = new THREE.ShaderMaterial({
      vertexShader: POST_VERT,
      fragmentShader: POST_FRAG,
      uniforms: {
        tColor: { value: this.sceneRT.texture },
        tDepth: { value: depthTexture },
        uTexel: { value: new THREE.Vector2(1 / 2, 1 / 2) },
        // 直接持有相機的反投影矩陣參照:零每幀配置
        uProjInv: { value: ctx.camera.projectionMatrixInverse },
        uNear: { value: ctx.camera.near },
        uFar: { value: ctx.camera.far },
        uInk: { value: new THREE.Color(PALETTE.ink) },
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uFogNear: TOON_GLOBALS.uFogNear,
        uFogFar: TOON_GLOBALS.uFogFar,
        uLineFar: { value: LINE_FAR },
        uAspect: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
    })

    // 全螢幕四邊形(位置直接是 NDC)
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMat)
    quad.frustumCulled = false
    this.postScene.add(quad)
  }

  setSize(w: number, h: number, pixelRatio: number): void {
    const r = this.ctx.renderer
    r.setPixelRatio(pixelRatio)
    r.setSize(w, h, false)
    const bw = Math.max(2, Math.round(w * pixelRatio))
    const bh = Math.max(2, Math.round(h * pixelRatio))
    this.sceneRT.setSize(bw, bh)
    const u = this.postMat.uniforms
    ;(u.uTexel.value as THREE.Vector2).set(1 / bw, 1 / bh)
    u.uAspect.value = bw / bh
  }

  render(_dt: number): void {
    const r = this.ctx.renderer
    const cam = this.ctx.camera
    // 相機裁剪面若被整合者調整,同步到重建參數(純讀取,零配置)
    const u = this.postMat.uniforms
    u.uNear.value = cam.near
    u.uFar.value = cam.far

    // Pass 1:場景 → MSAA RT(深度隨解析寫入 depthTexture)
    r.setRenderTarget(this.sceneRT)
    r.render(this.ctx.scene, cam)

    // Pass 2:全螢幕合成(內部墨線 + 調色 + 暗角)→ 畫布
    r.setRenderTarget(null)
    r.render(this.postScene, this.postCam)
  }
}
