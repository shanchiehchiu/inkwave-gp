import * as THREE from 'three'
import { coursePointAt, courseTangentAt, COURSE_LENGTH } from '../core/Course'
import { sampleOceanHeight } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { makeToonMaterial } from '../rendering/ToonMaterial'
import { addOutline } from '../rendering/Outline'
import { findSharpCorners } from './CourseAnalysis'

/**
 * 彎道預告牌:分析賽道曲率找出急彎,於進彎前約 60m 的彎道「外側」
 * 放置浮動箭頭牌(三重 chevron,發光黃),面向來車、指示轉向方向。
 * toon 材質 + 墨線描邊;隨波浮沉搖擺。
 */

/** 預告距離(公尺) */
const WARN_DIST = 60
/** 急彎門檻:半徑 46m 以下 */
const CORNER_THRESHOLD = 1 / 46

interface SignEntry {
  group: THREE.Group
  x: number
  z: number
  phase: number
}

/** chevron 箭頭形狀(尖端朝 +X 的 V 形帶) */
function chevronPoly(offsetX: number): THREE.Shape {
  const w = 0.32
  const h = 0.6
  const d = 0.5
  const pts = [
    new THREE.Vector2(offsetX - d, h),
    new THREE.Vector2(offsetX - d + w, h),
    new THREE.Vector2(offsetX + w, 0),
    new THREE.Vector2(offsetX - d + w, -h),
    new THREE.Vector2(offsetX - d, -h),
    new THREE.Vector2(offsetX, 0),
  ]
  return new THREE.Shape(pts)
}

export class CornerSigns {
  readonly root: THREE.Group
  private signs: SignEntry[] = []

  constructor() {
    this.root = new THREE.Group()
    this.root.name = 'cornerSigns'

    const corners = findSharpCorners(CORNER_THRESHOLD)
    const p = new THREE.Vector3()
    const t = new THREE.Vector3()

    // 共用幾何與材質(降低配置)
    const poleGeo = new THREE.CylinderGeometry(0.16, 0.28, 4.6, 10)
    const poleMat = makeToonMaterial({ color: PALETTE.buoyB, rimStrength: 0.35 })
    const boardGeo = new THREE.BoxGeometry(2.7, 1.8, 0.18)
    const boardMat = makeToonMaterial({ color: PALETTE.ink, rimStrength: 0.5, rimColor: PALETTE.haze })
    const chevGeo = new THREE.ExtrudeGeometry(
      [chevronPoly(-0.75), chevronPoly(0), chevronPoly(0.75)],
      { depth: 0.1, bevelEnabled: false }
    )
    const chevMat = makeToonMaterial({
      color: PALETTE.gateGlow,
      emissive: PALETTE.gateGlow,
      emissiveStrength: 0.6,
      rimStrength: 0,
    })

    for (const c of corners) {
      // 進彎前 WARN_DIST 公尺處
      const u = (((c.u - WARN_DIST / COURSE_LENGTH) % 1) + 1) % 1
      coursePointAt(u, p)
      courseTangentAt(u, t)
      // 左法向;彎道外側 = 轉向方向的反側
      const lx = t.z
      const lz = -t.x
      const side = -c.dir // 左彎(dir=+1)→ 放右側(-左法向)
      const ox = p.x + lx * side * 15
      const oz = p.z + lz * side * 15

      const group = new THREE.Group()
      group.name = 'cornerSign'
      const pole = new THREE.Mesh(poleGeo, poleMat)
      pole.position.y = 4.6 / 2 - 1.0
      addOutline(pole, { thickness: 0.03 })
      const board = new THREE.Mesh(boardGeo, boardMat)
      board.position.y = 3.6
      addOutline(board, { thickness: 0.035 })
      const chev = new THREE.Mesh(chevGeo, chevMat)
      chev.userData.noOutline = true
      chev.position.set(0, 3.6, 0.12)
      // 預設尖端朝 +X(牌面本地座標);左彎需鏡射
      chev.scale.x = c.dir > 0 ? -1 : 1
      board.add(chev)
      group.add(pole, board)

      // 牌面面向來車(-切線方向)
      group.rotation.y = Math.atan2(-t.x, -t.z)
      group.position.set(ox, 0, oz)

      this.root.add(group)
      this.signs.push({ group, x: ox, z: oz, phase: u * 37 })
    }
  }

  /** 每模擬步:隨波浮沉 + 輕微搖擺 */
  update(time: number): void {
    for (let i = 0; i < this.signs.length; i++) {
      const s = this.signs[i]
      s.group.position.y = sampleOceanHeight(s.x, s.z, time)
      s.group.rotation.z = Math.sin(time * 0.9 + s.phase) * 0.05
      s.group.rotation.x = Math.sin(time * 1.13 + s.phase * 1.7) * 0.04
    }
  }
}
