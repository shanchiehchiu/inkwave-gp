import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from './ToonMaterial'

/**
 * 反轉外殼描邊(inverted-hull outline)。
 * 原理:複製網格、沿「平滑後的法線」外推、翻面(BackSide)、上墨色。
 *
 * 兩個關鍵細節:
 * 1. 程序化硬邊幾何(方塊、擠出)的頂點法線是分裂的,直接外推會在稜角裂開。
 *    因此先以「位置」為鍵把共位頂點的法線平均,存進 aOutlineNormal。
 * 2. 線寬要在螢幕空間近似恆定:外推量隨視距線性縮放,並上下夾限,
 *    近處不會變成粗黑膠邊,遠處也不會細到消失。
 */

/** 以位置為鍵平均共位頂點法線,寫入 aOutlineNormal 屬性 */
export function computeSmoothedNormals(geometry: THREE.BufferGeometry): void {
  if (geometry.getAttribute('aOutlineNormal')) return
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute
  const nrm = geometry.getAttribute('normal') as THREE.BufferAttribute
  const count = pos.count
  const map = new Map<string, [number, number, number]>()
  const keys: string[] = new Array(count)

  for (let i = 0; i < count; i++) {
    // 量化到 1/10000 公尺,避免浮點誤差把同一點拆開
    const key = `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`
    keys[i] = key
    const acc = map.get(key)
    if (acc) {
      acc[0] += nrm.getX(i)
      acc[1] += nrm.getY(i)
      acc[2] += nrm.getZ(i)
    } else {
      map.set(key, [nrm.getX(i), nrm.getY(i), nrm.getZ(i)])
    }
  }

  const out = new Float32Array(count * 3)
  const v = new THREE.Vector3()
  for (let i = 0; i < count; i++) {
    const acc = map.get(keys[i])!
    v.set(acc[0], acc[1], acc[2]).normalize()
    out[i * 3] = v.x
    out[i * 3 + 1] = v.y
    out[i * 3 + 2] = v.z
  }
  geometry.setAttribute('aOutlineNormal', new THREE.BufferAttribute(out, 3))
}

const OUTLINE_VERT = /* glsl */ `
attribute vec3 aOutlineNormal;
uniform float uThickness;
varying vec3 vWorldPos;

void main() {
  #ifdef USE_INSTANCING
    mat4 m = modelMatrix * instanceMatrix;
  #else
    mat4 m = modelMatrix;
  #endif
  vec3 wp = (m * vec4(position, 1.0)).xyz;
  vec3 wn = normalize(mat3(m) * aOutlineNormal);
  // 視距補償:10m 為基準距離,線寬隨距離縮放後夾限,
  // 讓墨線在螢幕空間近似等寬
  float dist = distance(wp, cameraPosition);
  float scale = clamp(dist / 10.0, 0.4, 4.5);
  wp += wn * uThickness * scale;
  vWorldPos = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`

const OUTLINE_FRAG = /* glsl */ `
uniform vec3 uInk;
uniform vec3 uHazeColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec3 vWorldPos;

void main() {
  // 墨線也要吃距離霧,否則遠處會出現突兀的黑點
  float dist = distance(cameraPosition, vWorldPos);
  float fogF = smoothstep(uFogNear, uFogFar, dist);
  gl_FragColor = vec4(mix(uInk, uHazeColor, fogF), 1.0);
}
`

export interface OutlineOptions {
  /** 世界單位線寬(於 10m 視距時),船類約 0.02~0.035 */
  thickness?: number
  color?: THREE.ColorRepresentation
}

export function makeOutlineMaterial(opts: OutlineOptions = {}): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: OUTLINE_VERT,
    fragmentShader: OUTLINE_FRAG,
    uniforms: {
      uThickness: { value: opts.thickness ?? 0.025 },
      uInk: { value: new THREE.Color(opts.color ?? PALETTE.ink) },
      uHazeColor: TOON_GLOBALS.uHazeColor,
      uFogNear: TOON_GLOBALS.uFogNear,
      uFogFar: TOON_GLOBALS.uFogFar,
    },
    side: THREE.BackSide,
  })
}

/**
 * 為網格加上描邊子網格(共用幾何,免額外記憶體)。
 * 回傳描邊網格;它已被加為 mesh 的子物件,會自動跟隨變換。
 */
export function addOutline(mesh: THREE.Mesh, opts: OutlineOptions = {}): THREE.Mesh {
  computeSmoothedNormals(mesh.geometry)
  const outline = new THREE.Mesh(mesh.geometry, makeOutlineMaterial(opts))
  outline.name = `${mesh.name}__outline`
  outline.frustumCulled = mesh.frustumCulled
  mesh.add(outline)
  return outline
}

/** 對整個物件樹的所有 Mesh 加描邊(跳過已是描邊者與明確排除者) */
export function addOutlineToTree(root: THREE.Object3D, opts: OutlineOptions = {}): void {
  const targets: THREE.Mesh[] = []
  root.traverse((o) => {
    const m = o as THREE.Mesh
    if (m.isMesh && !m.name.endsWith('__outline') && !m.userData.noOutline) targets.push(m)
  })
  for (const m of targets) addOutline(m, opts)
}
