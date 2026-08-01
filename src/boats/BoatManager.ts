import * as THREE from 'three'
import { sampleOceanHeight, sampleOceanNormal } from '../core/WaveConfig'
import { makeToonMaterial } from '../rendering/ToonMaterial'
import { addOutlineToTree } from '../rendering/Outline'
import type { GameContext } from '../core/Context'
import type { BoatState } from '../core/types'

/**
 * 【暫時版】船隻管理 —— 簡易浮力盒,可駕駛。
 * 完整版(物理子系統)契約相同,將實作:
 *   - 程序化快艇殼型(船首尖、艉板平、甲板、擋風、引擎罩)
 *   - 5~6 點船體浮力取樣(真俯仰/翻滾/落水衝擊)
 *   - 漂移蓄能 → 噴射、滯空與落水、轉向隨速度增益
 * API 契約:
 *   constructor(ctx) / fixedUpdate(dt)(60Hz 物理步)/ visualUpdate(dt)
 *   boatRoots[i] 為第 i 艘船的視覺根節點;內含名為 'riderAnchor' 的
 *   Object3D(座艙位置),角色系統將騎手掛在該節點下。
 */
export class BoatManager {
  readonly boatRoots: THREE.Group[] = []
  private ctx: GameContext
  private headings: number[] = []

  constructor(ctx: GameContext) {
    this.ctx = ctx
    for (const b of ctx.boats) {
      const root = new THREE.Group()
      root.name = `boat${b.index}`
      const hull = new THREE.Mesh(
        new THREE.BoxGeometry(1.6, 0.7, 3.4),
        makeToonMaterial({ color: b.hullColor, rimStrength: 0.6, specStrength: 0.8 })
      )
      hull.position.y = 0.25
      root.add(hull)
      const anchor = new THREE.Object3D()
      anchor.name = 'riderAnchor'
      anchor.position.set(0, 0.7, -0.4)
      root.add(anchor)
      addOutlineToTree(root, { thickness: 0.02 })
      root.position.copy(b.position)
      root.quaternion.copy(b.quaternion)
      this.boatRoots.push(root)
      // 初始朝向角(繞 Y):由四元數還原
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(b.quaternion)
      this.headings.push(Math.atan2(fwd.x, fwd.z))
    }
  }

  /** 物理步(固定 60Hz)。暫時版:平面運動 + 高度貼波 */
  fixedUpdate(dt: number): void {
    const t = this.ctx.simTime
    for (const b of this.ctx.boats) {
      const accel = b.throttle * 14 - b.brake * 18
      b.speed += (accel - b.speed * 0.35) * dt
      if (b.speed < 0) b.speed *= 0.9
      const turnRate = b.steer * (1.1 + Math.min(b.speed / 30, 1) * 0.9)
      this.headings[b.index] -= turnRate * dt * Math.min(1, b.speed / 6)
      const h = this.headings[b.index]
      b.velocity.set(Math.sin(h) * b.speed, 0, Math.cos(h) * b.speed)
      b.position.x += b.velocity.x * dt
      b.position.z += b.velocity.z * dt
      b.position.y = sampleOceanHeight(b.position.x, b.position.z, t) + 0.32
      // 姿態:船首朝向 + 貼合水面法線
      const n = sampleOceanNormal(b.position.x, b.position.z, t, _n)
      _quat.setFromUnitVectors(_up, n)
      _quat2.setFromAxisAngle(_up, h)
      b.quaternion.copy(_quat).multiply(_quat2)
    }
  }

  /** 表演步(每畫面幀):把狀態寫回視覺節點 */
  visualUpdate(_dt: number): void {
    for (const b of this.ctx.boats) {
      const root = this.boatRoots[b.index]
      root.position.copy(b.position)
      root.quaternion.copy(b.quaternion)
    }
  }
}

const _n = new THREE.Vector3()
const _up = new THREE.Vector3(0, 1, 0)
const _quat = new THREE.Quaternion()
const _quat2 = new THREE.Quaternion()
