import * as THREE from 'three'
import { sampleOceanHeight } from '../core/WaveConfig'
import type { GameContext } from '../core/Context'

export type CameraMode = 'chase' | 'orbit' | 'results' | 'front' | 'side' | 'top' | 'beauty'

/**
 * 【暫時版】追逐相機 —— 彈簧阻尼跟隨。
 * 完整版(HUD/相機/音效子系統)契約相同,將加入:
 *   速度 FOV 拉伸、落水震動、倒數環繞運鏡、結算環繞。
 * 截圖工具依賴 setMode() 的固定機位('front'/'side'/'top'/'beauty')。
 */
export class ChaseCamera {
  private ctx: GameContext
  private mode: CameraMode = 'chase'
  private pos = new THREE.Vector3()
  private look = new THREE.Vector3()
  private initialized = false

  constructor(ctx: GameContext) {
    this.ctx = ctx
  }

  setMode(mode: CameraMode): void {
    this.mode = mode
    this.initialized = false
  }

  getMode(): CameraMode {
    return this.mode
  }

  update(dt: number): void {
    const b = this.ctx.boats[0]
    const cam = this.ctx.camera
    const fwd = _f.set(0, 0, 1).applyQuaternion(b.quaternion)
    fwd.y = 0
    fwd.normalize()

    let targetPos: THREE.Vector3
    let targetLook: THREE.Vector3
    switch (this.mode) {
      case 'front':
        targetPos = _p.copy(b.position).addScaledVector(fwd, 9).add(_up.set(0, 2.2, 0))
        targetLook = _l.copy(b.position)
        break
      case 'side':
        targetPos = _p.copy(b.position).add(_up.set(-fwd.z * 10, 1.8, fwd.x * 10))
        targetLook = _l.copy(b.position)
        break
      case 'top':
        targetPos = _p.copy(b.position).add(_up.set(0, 60, -0.1))
        targetLook = _l.copy(b.position)
        break
      case 'beauty':
        targetPos = _p.copy(b.position).addScaledVector(fwd, 7.5).add(_up.set(-fwd.z * 5, 2.6, fwd.x * 5))
        targetLook = _l.copy(b.position).addScaledVector(fwd, -3)
        break
      case 'orbit':
      case 'results': {
        const a = this.ctx.simTime * 0.25
        targetPos = _p.copy(b.position).add(_up.set(Math.sin(a) * 11, 3.5, Math.cos(a) * 11))
        targetLook = _l.copy(b.position)
        break
      }
      case 'chase':
      default:
        targetPos = _p.copy(b.position).addScaledVector(fwd, -8.5).add(_up.set(0, 3.2, 0))
        targetLook = _l.copy(b.position).addScaledVector(fwd, 6).add(_up2.set(0, 1.2, 0))
        break
    }

    // 相機永不入水
    const minY = sampleOceanHeight(targetPos.x, targetPos.z, this.ctx.simTime) + 1.2
    if (targetPos.y < minY) targetPos.y = minY

    if (!this.initialized) {
      this.pos.copy(targetPos)
      this.look.copy(targetLook)
      this.initialized = true
    } else {
      const k = 1 - Math.exp(-dt * 5.5)
      this.pos.lerp(targetPos, k)
      this.look.lerp(targetLook, 1 - Math.exp(-dt * 8))
    }
    cam.position.copy(this.pos)
    cam.lookAt(this.look)
  }
}

const _f = new THREE.Vector3()
const _p = new THREE.Vector3()
const _l = new THREE.Vector3()
const _up = new THREE.Vector3()
const _up2 = new THREE.Vector3()
