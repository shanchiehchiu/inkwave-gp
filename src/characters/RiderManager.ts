import * as THREE from 'three'
import { makeToonMaterial } from '../rendering/ToonMaterial'
import { addOutlineToTree } from '../rendering/Outline'
import type { GameContext } from '../core/Context'

/**
 * 【暫時版】騎手 —— 座艙上的簡易人形占位。
 * 完整版(角色子系統)契約相同,將實作:
 *   - 程序化分段人形(頭、軀幹、上下臂、手、大小腿,動畫式比例)
 *   - 程式骨架動畫:入彎傾身、加減速重心、漂移壓車、跳躍收腿、
 *     落水緩衝、待機隨波呼吸、完賽慶祝
 * API 契約:constructor(ctx, boatRoots) / update(dt)
 * 騎手一律掛在 boatRoots[i] 內名為 'riderAnchor' 的節點下。
 */
export class RiderManager {
  private ctx: GameContext

  constructor(ctx: GameContext, boatRoots: THREE.Group[]) {
    this.ctx = ctx
    for (let i = 0; i < boatRoots.length; i++) {
      const anchor = boatRoots[i].getObjectByName('riderAnchor')
      if (!anchor) continue
      const g = new THREE.Group()
      const body = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.16, 0.4, 4, 8),
        makeToonMaterial({ color: '#3A4A6B', rimStrength: 0.5 })
      )
      body.position.y = 0.4
      const head = new THREE.Mesh(
        new THREE.SphereGeometry(0.13, 12, 10),
        makeToonMaterial({ color: '#FFD9B8', rimStrength: 0.5 })
      )
      head.position.y = 0.82
      g.add(body, head)
      addOutlineToTree(g, { thickness: 0.012 })
      anchor.add(g)
    }
  }

  update(_dt: number): void {
    void this.ctx
  }
}
