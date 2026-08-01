import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { makeToonMaterial } from '../rendering/ToonMaterial'

/**
 * 程序化快艇網格 —— 零外部資產,全部由斷面放樣(loft)與基本幾何組合。
 * 造型語言:尖船首(艏柱收攏成一條豎線)、V 型船底(keel→chine 硬折)、
 * 平艉板、帶冠頂的甲板、後掠擋風玻璃、引擎罩、側防濺條、騎乘把手桿。
 * 材質分四色:船殼(hullColor)、甲板/飾條(hullTrim)、玻璃、墨色把手。
 * 每船三角形數 < 900,遠低於 3000 預算。
 */

const _e1 = new THREE.Vector3()
const _e2 = new THREE.Vector3()
const _cr = new THREE.Vector3()

/** 幾何累積器:把多個放樣條帶/基本幾何合併成單一 BufferGeometry(單 draw call) */
class GeoBuilder {
  private pos: number[] = []
  private idx: number[] = []

  private pushTri(flip: boolean, a: number, b: number, c: number): void {
    if (flip) this.idx.push(a, c, b)
    else this.idx.push(a, b, c)
  }

  /**
   * 兩條軌線之間放樣一個條帶。
   * outward 是「朝外」提示向量:自動校正纏繞方向,保證法線朝外
   * (放樣程式最常見的 bug 就是繞向錯誤,這裡用提示向量一勞永逸)。
   */
  addStrip(a: THREE.Vector3[], b: THREE.Vector3[], outward: THREE.Vector3): void {
    const base = this.pos.length / 3
    const n = a.length
    for (const p of a) this.pos.push(p.x, p.y, p.z)
    for (const p of b) this.pos.push(p.x, p.y, p.z)
    // 累積整條帶的面法線與 outward 的內積來判斷繞向
    // (船首收尖處的退化細條法線可能與提示垂直,單看一個三角形會誤判)
    let dot = 0
    for (let i = 0; i < n - 1; i++) {
      _e1.subVectors(b[i], a[i])
      _e2.subVectors(b[i + 1], a[i])
      _cr.crossVectors(_e1, _e2)
      dot += _cr.dot(outward)
    }
    const flip = dot < 0
    for (let i = 0; i < n - 1; i++) {
      const ai = base + i
      const bi = base + n + i
      this.pushTri(flip, ai, bi, bi + 1)
      this.pushTri(flip, ai, bi + 1, ai + 1)
    }
  }

  /** 封閉多邊形的扇形封蓋(艉板用) */
  addFan(ring: THREE.Vector3[], outward: THREE.Vector3): void {
    const base = this.pos.length / 3
    const c = new THREE.Vector3()
    for (const p of ring) c.add(p)
    c.multiplyScalar(1 / ring.length)
    this.pos.push(c.x, c.y, c.z)
    for (const p of ring) this.pos.push(p.x, p.y, p.z)
    _e1.subVectors(ring[0], c)
    _e2.subVectors(ring[1], c)
    _cr.crossVectors(_e1, _e2)
    const flip = _cr.dot(outward) < 0
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length
      this.pushTri(flip, base, base + 1 + i, base + 1 + j)
    }
  }

  /** 合併一個既有幾何(套用變換矩陣) */
  addGeometry(geo: THREE.BufferGeometry, matrix: THREE.Matrix4): void {
    const base = this.pos.length / 3
    const p = geo.getAttribute('position') as THREE.BufferAttribute
    for (let i = 0; i < p.count; i++) {
      _e1.set(p.getX(i), p.getY(i), p.getZ(i)).applyMatrix4(matrix)
      this.pos.push(_e1.x, _e1.y, _e1.z)
    }
    const index = geo.getIndex()
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i))
    } else {
      for (let i = 0; i < p.count; i++) this.idx.push(base + i)
    }
    geo.dispose()
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3))
    g.setIndex(this.idx)
    g.computeVertexNormals()
    return g
  }
}

/**
 * 船殼斷面表(船首 → 船艉)。
 * 每個斷面由三個控制點定義半邊輪廓:龍骨(keel)、舭部折線(chine)、舷緣(gunwale)。
 * 船首斷面寬度為 0:所有軌線收攏到中線,形成銳利的艏柱剪影。
 */
interface HullSection {
  z: number
  keelY: number
  chineX: number
  chineY: number
  gunX: number
  gunY: number
}

const SECTIONS: HullSection[] = [
  { z: 1.95, keelY: 0.3, chineX: 0.0, chineY: 0.36, gunX: 0.0, gunY: 0.56 }, // 艏柱尖端
  { z: 1.55, keelY: 0.06, chineX: 0.2, chineY: 0.17, gunX: 0.3, gunY: 0.5 },
  { z: 1.05, keelY: -0.1, chineX: 0.4, chineY: 0.04, gunX: 0.52, gunY: 0.44 },
  { z: 0.45, keelY: -0.16, chineX: 0.54, chineY: -0.02, gunX: 0.64, gunY: 0.4 },
  { z: -0.15, keelY: -0.18, chineX: 0.58, chineY: -0.03, gunX: 0.67, gunY: 0.38 },
  { z: -0.75, keelY: -0.18, chineX: 0.58, chineY: -0.03, gunX: 0.66, gunY: 0.37 },
  { z: -1.25, keelY: -0.16, chineX: 0.55, chineY: -0.02, gunX: 0.62, gunY: 0.37 },
  { z: -1.55, keelY: -0.15, chineX: 0.52, chineY: -0.01, gunX: 0.58, gunY: 0.38 }, // 平艉板
]

/** 甲板中脊比舷緣高出的冠頂量(讓甲板有微微弧度的剪影) */
const DECK_CROWN = 0.07

export interface BoatMeshResult {
  group: THREE.Group
  riderAnchor: THREE.Object3D
}

const _q = new THREE.Quaternion()
const _s = new THREE.Vector3(1, 1, 1)
const _p = new THREE.Vector3()
const _eu = new THREE.Euler()

function composeMatrix(px: number, py: number, pz: number, rx = 0, ry = 0, rz = 0): THREE.Matrix4 {
  _eu.set(rx, ry, rz)
  _q.setFromEuler(_eu)
  _p.set(px, py, pz)
  return new THREE.Matrix4().compose(_p, _q, _s)
}

/**
 * 建一艘快艇。回傳視覺根群組與 riderAnchor(騎手站位,位於中後段甲板上)。
 * 描邊由呼叫端統一以 addOutlineToTree 加上。
 */
export function buildBoatMesh(hullColor: string): BoatMeshResult {
  const group = new THREE.Group()

  // ── 軌線(由斷面表展開)──
  const keel: THREE.Vector3[] = []
  const chineP: THREE.Vector3[] = [] // 港側(+X)
  const chineS: THREE.Vector3[] = [] // 右舷(-X)
  const gunP: THREE.Vector3[] = []
  const gunS: THREE.Vector3[] = []
  const deckC: THREE.Vector3[] = []
  for (const s of SECTIONS) {
    keel.push(new THREE.Vector3(0, s.keelY, s.z))
    chineP.push(new THREE.Vector3(s.chineX, s.chineY, s.z))
    chineS.push(new THREE.Vector3(-s.chineX, s.chineY, s.z))
    gunP.push(new THREE.Vector3(s.gunX, s.gunY, s.z))
    gunS.push(new THREE.Vector3(-s.gunX, s.gunY, s.z))
    deckC.push(new THREE.Vector3(0, s.gunY + DECK_CROWN, s.z))
  }

  // ── 船殼(V 型船底 + 舷側 + 艉板 + 引擎罩):同色一次合併 ──
  const hullB = new GeoBuilder()
  hullB.addStrip(keel, chineP, new THREE.Vector3(0.5, -1, 0)) // 左船底
  hullB.addStrip(keel, chineS, new THREE.Vector3(-0.5, -1, 0)) // 右船底
  hullB.addStrip(chineP, gunP, new THREE.Vector3(1, 0.15, 0)) // 左舷側
  hullB.addStrip(chineS, gunS, new THREE.Vector3(-1, 0.15, 0)) // 右舷側
  const last = SECTIONS.length - 1
  hullB.addFan(
    [keel[last], chineS[last], gunS[last], deckC[last], gunP[last], chineP[last]],
    new THREE.Vector3(0, 0, -1)
  ) // 平艉板
  // 引擎罩:艉部甲板上的梯形罩(用縮放盒 + 微前傾)
  hullB.addGeometry(new THREE.BoxGeometry(0.86, 0.26, 0.92), composeMatrix(0, 0.5, -1.02, -0.06))
  const hullMesh = new THREE.Mesh(
    hullB.build(),
    makeToonMaterial({ color: hullColor, rimStrength: 0.55, specStrength: 0.9, shininess: 48 })
  )
  hullMesh.name = 'hull'
  group.add(hullMesh)

  // ── 甲板 + 飾件(hullTrim 暖白):冠頂甲板、防濺條、引擎罩飾帶、把手握把 ──
  const trimB = new GeoBuilder()
  trimB.addStrip(gunP, deckC, new THREE.Vector3(0, 1, 0))
  trimB.addStrip(deckC, gunS, new THREE.Vector3(0, 1, 0))
  // 側防濺條:沿舭部折線的細長條,貼合船殼向艉收窄的角度(不得凸出艉板)
  trimB.addGeometry(new THREE.BoxGeometry(0.07, 0.06, 1.8), composeMatrix(0.56, 0.01, -0.25, 0, 0.05, 0))
  trimB.addGeometry(new THREE.BoxGeometry(0.07, 0.06, 1.8), composeMatrix(-0.56, 0.01, -0.25, 0, -0.05, 0))
  // 引擎罩飾帶(速度條紋)
  trimB.addGeometry(new THREE.BoxGeometry(0.34, 0.05, 0.98), composeMatrix(0, 0.62, -1.02, -0.06))
  // 把手左右握把
  trimB.addGeometry(
    new THREE.CylinderGeometry(0.045, 0.045, 0.14, 8),
    composeMatrix(0.26, 0.82, -0.14, 0, 0, Math.PI / 2)
  )
  trimB.addGeometry(
    new THREE.CylinderGeometry(0.045, 0.045, 0.14, 8),
    composeMatrix(-0.26, 0.82, -0.14, 0, 0, Math.PI / 2)
  )
  const trimMesh = new THREE.Mesh(
    trimB.build(),
    makeToonMaterial({ color: PALETTE.hullTrim, rimStrength: 0.35, specStrength: 0.45, shininess: 26 })
  )
  trimMesh.name = 'trim'
  group.add(trimMesh)

  // ── 擋風玻璃:後掠薄板(頂邊朝艉傾),底邊沉入甲板 ──
  const glassB = new GeoBuilder()
  glassB.addGeometry(new THREE.BoxGeometry(0.72, 0.3, 0.05), composeMatrix(0, 0.5, 0.52, -0.6))
  const glassMesh = new THREE.Mesh(
    glassB.build(),
    makeToonMaterial({
      color: PALETTE.skyHorizon,
      rimStrength: 0.8,
      specStrength: 1.1,
      shininess: 90,
    })
  )
  glassMesh.name = 'windshield'
  group.add(glassMesh)

  // ── 把手桿(墨色):前傾立柱 + 橫桿,位於 riderAnchor 前方 +0.35、高 +0.35 ──
  const barB = new GeoBuilder()
  barB.addGeometry(new THREE.CylinderGeometry(0.035, 0.05, 0.44, 10), composeMatrix(0, 0.6, -0.21, 0.3))
  barB.addGeometry(
    new THREE.CylinderGeometry(0.03, 0.03, 0.54, 10),
    composeMatrix(0, 0.82, -0.14, 0, 0, Math.PI / 2)
  )
  const barMesh = new THREE.Mesh(
    barB.build(),
    makeToonMaterial({ color: PALETTE.ink, rimStrength: 0.4, specStrength: 0.6, shininess: 40 })
  )
  barMesh.name = 'handlebar'
  group.add(barMesh)

  // ── 騎手站位:中後段甲板上 ──
  const riderAnchor = new THREE.Object3D()
  riderAnchor.name = 'riderAnchor'
  riderAnchor.position.set(0, 0.47, -0.55)
  group.add(riderAnchor)

  return { group, riderAnchor }
}
