import * as THREE from 'three'
import { addOutlineToTree } from '../rendering/Outline'
import type { GameContext } from '../core/Context'
import { buildBoatMesh } from './BoatMesh'
import { BoatPhysics, resolveBoatCollisions } from './BoatPhysics'

/**
 * 船隻管理 —— 程序化快艇網格 + 街機船體物理。
 * API 契約(不可變更):
 *   constructor(ctx) / fixedUpdate(dt)(60Hz 物理步)/ visualUpdate(dt)
 *   boatRoots[i] 為第 i 艘船的視覺根節點;內含名為 'riderAnchor' 的
 *   Object3D(騎手站位),角色系統將騎手掛在該節點下。
 * 分工:
 *   BoatMesh.ts    程序化快艇造型(斷面放樣 + 基本幾何合併)
 *   BoatPhysics.ts 五點浮力、漂移-噴射、滯空-落水、船體碰撞
 * 物理本體全部在 fixedUpdate 內決定性完成;visualUpdate 僅把狀態
 * 寫回視覺節點(不引入不確定性)。
 */
export class BoatManager {
  readonly boatRoots: THREE.Group[] = []
  private ctx: GameContext
  private phys: BoatPhysics[] = []

  constructor(ctx: GameContext) {
    this.ctx = ctx
    for (const b of ctx.boats) {
      const { group } = buildBoatMesh(b.hullColor)
      group.name = `boat${b.index}`
      addOutlineToTree(group, { thickness: 0.022 })
      // 物理實例會把初始位置放上水面
      this.phys.push(new BoatPhysics(ctx, b))
      group.position.copy(b.position)
      group.quaternion.copy(b.quaternion)
      this.boatRoots.push(group)
    }
  }

  /**
   * 重來一場:重建物理實例。
   * BoatPhysics 只持有純量狀態(航向/俯仰/翻滾/角速度/舵平滑),無 GPU 資源,
   * 重建比逐欄位歸零更不易漏;建構子也會把船重新放回水面高度。
   * 呼叫前 ctx.boats 必須已重置為起跑格狀態。
   */
  reset(): void {
    this.phys = this.ctx.boats.map((b) => new BoatPhysics(this.ctx, b))
    this.visualUpdate(0)
  }

  /** 物理步(固定 60Hz):逐船積分,再解船體間碰撞 */
  fixedUpdate(dt: number): void {
    const boats = this.ctx.boats
    for (let i = 0; i < boats.length; i++) this.phys[i].step(boats[i], dt)
    resolveBoatCollisions(boats)
  }

  /** 表演步(每畫面幀):把物理狀態寫回視覺節點 */
  visualUpdate(_dt: number): void {
    for (const b of this.ctx.boats) {
      const root = this.boatRoots[b.index]
      root.position.copy(b.position)
      root.quaternion.copy(b.quaternion)
    }
  }
}
