import * as THREE from 'three'
import { sampleOceanHeight } from '../core/WaveConfig'
import type { GameContext } from '../core/Context'

export type CameraMode = 'chase' | 'orbit' | 'results' | 'front' | 'side' | 'top' | 'beauty'

/**
 * 追逐相機(完整版)。
 * API 契約:constructor(ctx) / setMode(mode) / getMode() / update(dt)
 * 截圖工具依賴 setMode() 的固定機位('front'/'side'/'top'/'beauty')。
 *
 * 功能:
 *   - 追逐:彈簧阻尼位置 + 速度預測前瞻(往速度方向看一點,轉彎時畫面自然帶入彎心)
 *   - FOV:58 → 隨速度平滑拉伸,噴射時額外推到 ~70(速度感)
 *   - 漂移:略拉遠 + 往漂移外側偏移,強調側滑姿態
 *   - 落水震動:訂閱 land 事件,依 impact 做指數衰減的位置/轉角噪聲
 *     (噪聲相位在建構時由 ctx.rng 產生 → 決定性)
 *   - countdown 相位:電影感環繞 —— 從船頭側慢推繞到船後
 *   - race-start:快速(但非瞬切)甩回追逐位
 *   - finished 相位:結算慢速環繞
 *   - 相機永不入水
 */
export class ChaseCamera {
  private ctx: GameContext
  private mode: CameraMode = 'chase'
  private pos = new THREE.Vector3()
  private look = new THREE.Vector3()
  private initialized = false

  // ── FOV 平滑狀態 ──
  private fov = 58

  // ── 落水震動狀態 ──
  private shakeAmp = 0
  /** 噪聲相位(建構時以 ctx.rng 產生,保持決定性) */
  private shakePhase: number[] = []

  // ── race-start 甩鏡:短暫提高彈簧勁度 ──
  private snapBoost = 0

  // ── 漂移拉遠的平滑量 ──
  private driftAmount = 0

  constructor(ctx: GameContext) {
    this.ctx = ctx
    // 六個噪聲相位:x/y/z 位移 + 三軸微轉角
    for (let i = 0; i < 6; i++) this.shakePhase.push(ctx.rng.range(0, Math.PI * 2))

    ctx.events.on('land', (payload) => {
      const p = payload as { boat: number; impact: number }
      if (p && p.boat === 0) {
        // 疊加而非覆蓋:連續落水不會互相吃掉,但夾限避免過量
        this.shakeAmp = Math.min(1, this.shakeAmp + p.impact * 0.8)
      }
    })
    ctx.events.on('race-start', () => {
      // 起跑瞬間:1 → 0 的甩鏡係數,約 0.9 秒內收斂回一般彈簧
      this.snapBoost = 1
    })
  }

  /**
   * 重來一場:回到追逐模式並清空所有累積狀態。
   * shakePhase 重抽以對齊 rng 資料流(與建構子消耗相同的 6 次抽樣)。
   */
  reset(): void {
    this.mode = 'chase'
    this.initialized = false
    this.fov = 58
    this.shakeAmp = 0
    this.snapBoost = 0
    this.driftAmount = 0
    this.shakePhase.length = 0
    for (let i = 0; i < 6; i++) this.shakePhase.push(this.ctx.rng.range(0, Math.PI * 2))
    // 連相機物件本身也回到剛開機的樣子(原點、無旋轉、fov 58)。
    // 不歸零也不會被看見(initialized=false 讓下一次 update 直接吸到目標位,
    // 而且重置與下次渲染之間沒有夾任何一幀),但留著舊姿態就會讓
    // 「restart 後 == 全新開機」這條不變式破一個洞,以後不好拿來驗證。
    this.pos.set(0, 0, 0)
    this.look.set(0, 0, 0)
    const cam = this.ctx.camera
    cam.position.set(0, 0, 0)
    cam.quaternion.identity()
    cam.fov = 58
    cam.updateProjectionMatrix()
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
    const race = this.ctx.race
    const t = this.ctx.simTime
    const fwd = _f.set(0, 0, 1).applyQuaternion(b.quaternion)
    fwd.y = 0
    fwd.normalize()
    // 左法向(供側偏用)
    const left = _n.set(-fwd.z, 0, fwd.x)

    let targetPos: THREE.Vector3
    let targetLook: THREE.Vector3
    /** 本幀位置彈簧勁度(不同運鏡用不同的跟隨鬆緊) */
    let stiffness = 5.5
    let lookStiffness = 8
    /** 目標 FOV(未平滑) */
    let fovTarget = 58

    // 相位驅動的運鏡:chase 模式下依賽事相位切換演出
    const phaseMode: CameraMode =
      this.mode === 'chase'
        ? race.phase === 'countdown' || race.phase === 'intro'
          ? 'orbit' // 倒數:電影感環繞(下方 orbit 分支特化處理)
          : race.phase === 'finished'
            ? 'results'
            : 'chase'
        : this.mode

    switch (phaseMode) {
      case 'front':
        targetPos = _p.copy(b.position).addScaledVector(fwd, 9).add(_o.set(0, 2.2, 0))
        targetLook = _l.copy(b.position)
        break
      case 'side':
        targetPos = _p.copy(b.position).add(_o.set(-fwd.z * 10, 1.8, fwd.x * 10))
        targetLook = _l.copy(b.position)
        break
      case 'top':
        targetPos = _p.copy(b.position).add(_o.set(0, 60, -0.1))
        targetLook = _l.copy(b.position)
        break
      case 'beauty':
        targetPos = _p.copy(b.position).addScaledVector(fwd, 7.5).add(_o.set(-fwd.z * 5, 2.6, fwd.x * 5))
        targetLook = _l.copy(b.position).addScaledVector(fwd, -3)
        break
      case 'orbit': {
        if (this.mode === 'chase' && (race.phase === 'countdown' || race.phase === 'intro')) {
          // ── 倒數電影感運鏡:從船頭側面慢推,繞到船後方 ──
          // progress 0(倒數開始)→ 1(綠燈):相位角從船頭側 35° 繞到正後方 180°
          const prog = THREE.MathUtils.clamp(1 - race.countdown / 3, 0, 1)
          // easeInOut 讓運鏡頭尾放緩,像有攝影師在操作搖臂
          const e = prog * prog * (3 - 2 * prog)
          // ang 以船後方為 0:從船頭側(~150°)慢慢繞回近船後(~8°),
          // 綠燈時已幾乎在追逐位,甩鏡只需一小段
          const ang = THREE.MathUtils.lerp(2.62, 0.14, e)
          // 半徑同時從近(特寫船身)推到追逐距離
          const radius = THREE.MathUtils.lerp(6.5, 9.0, e)
          const height = THREE.MathUtils.lerp(1.6, 3.0, e)
          // 以船後方為 0°:dir = -fwd 旋出 ang
          const ca = Math.cos(ang)
          const sa = Math.sin(ang)
          // ang=π 時位於船頭側起點、ang→0 收到船後(用 fwd/left 基底組合)
          targetPos = _p
            .copy(b.position)
            .addScaledVector(fwd, -radius * ca)
            .addScaledVector(left, radius * sa * 0.9)
            .add(_o.set(0, height, 0))
          targetLook = _l.copy(b.position).addScaledVector(fwd, 1.5).add(_o2.set(0, 0.9, 0))
          stiffness = 3.2 // 慢速搖臂感
          lookStiffness = 5
          fovTarget = THREE.MathUtils.lerp(50, 58, e) // 特寫略窄 → 推回標準
        } else {
          const a = t * 0.25
          targetPos = _p.copy(b.position).add(_o.set(Math.sin(a) * 11, 3.5, Math.cos(a) * 11))
          targetLook = _l.copy(b.position)
        }
        break
      }
      case 'results': {
        // ── 結算慢速環繞:較遠、較高,像頒獎台巡禮 ──
        const a = t * 0.16
        targetPos = _p.copy(b.position).add(_o.set(Math.sin(a) * 13, 4.5, Math.cos(a) * 13))
        targetLook = _l.copy(b.position).add(_o2.set(0, 0.8, 0))
        stiffness = 2.5
        lookStiffness = 4
        fovTarget = 52
        break
      }
      case 'chase':
      default: {
        // ── 追逐:速度前瞻 + 漂移側偏 ──
        const speedN = THREE.MathUtils.clamp(b.speed / 40, 0, 1) // 40 m/s ≈ 極速
        // 漂移量平滑(進出漂移不跳)
        const driftTarget = b.drifting ? 1 : 0
        this.driftAmount += (driftTarget - this.driftAmount) * (1 - Math.exp(-dt * 6))

        // 距離:速度越快略拉遠;漂移再拉遠一點
        const back = 8.5 + speedN * 1.6 + this.driftAmount * 1.8
        const height = 3.2 + this.driftAmount * 0.5
        // 漂移側偏:往轉向外側移,讓側滑姿態入鏡
        const side = this.driftAmount * b.steer * 2.4

        targetPos = _p
          .copy(b.position)
          .addScaledVector(fwd, -back)
          .addScaledVector(left, side)
          .add(_o.set(0, height, 0))

        // 前瞻:看向船前方 + 速度方向預測(轉彎時鏡頭自然掃向彎心)
        targetLook = _l
          .copy(b.position)
          .addScaledVector(fwd, 6)
          .addScaledVector(_v.copy(b.velocity).setY(0), 0.22)
          .add(_o2.set(0, 1.2, 0))

        // FOV:58 → 速度拉伸;噴射時額外加,最高 ~70
        fovTarget = 58 + speedN * 7 + (b.boostTimer > 0 ? 5 : 0)
        fovTarget = Math.min(fovTarget, 70)
        break
      }
    }

    // ── 相機永不入水 ──
    const minY = sampleOceanHeight(targetPos.x, targetPos.z, t) + 1.2
    if (targetPos.y < minY) targetPos.y = minY

    // ── race-start 甩鏡:snapBoost 期間提高彈簧勁度(快速但不瞬切)──
    if (this.snapBoost > 0) {
      stiffness += this.snapBoost * 9
      lookStiffness += this.snapBoost * 7
      this.snapBoost = Math.max(0, this.snapBoost - dt * 1.1)
    }

    if (!this.initialized) {
      this.pos.copy(targetPos)
      this.look.copy(targetLook)
      this.initialized = true
    } else {
      this.pos.lerp(targetPos, 1 - Math.exp(-dt * stiffness))
      this.look.lerp(targetLook, 1 - Math.exp(-dt * lookStiffness))
    }

    cam.position.copy(this.pos)

    // ── 落水震動:指數衰減 + 多頻正弦噪聲(相位由 rng 種出,決定性)──
    if (this.shakeAmp > 0.002) {
      const s = this.shakeAmp
      const ph = this.shakePhase
      // 位移幅度最大 ~0.22m,刻意收斂:暈鏡是缺陷不是特色
      const a = s * 0.22
      cam.position.x += a * Math.sin(t * 31 + ph[0]) * 0.7
      cam.position.y += a * Math.sin(t * 41 + ph[1])
      cam.position.z += a * Math.sin(t * 27 + ph[2]) * 0.7
      this.shakeAmp *= Math.exp(-dt * 5.2)
    }
    // 震動後仍不得入水
    const camMinY = sampleOceanHeight(cam.position.x, cam.position.z, t) + 1.0
    if (cam.position.y < camMinY) cam.position.y = camMinY

    cam.lookAt(this.look)

    // 微轉角噪聲(roll):落水時畫面輕微傾斜,幅度極小
    if (this.shakeAmp > 0.002) {
      cam.rotateZ(this.shakeAmp * 0.02 * Math.sin(t * 23 + this.shakePhase[3]))
    }

    // ── FOV 平滑 ──
    this.fov += (fovTarget - this.fov) * (1 - Math.exp(-dt * 4))
    if (Math.abs(cam.fov - this.fov) > 0.01) {
      cam.fov = this.fov
      cam.updateProjectionMatrix()
    }
  }
}

// 模組層級暫存(熱路徑零配置)
const _f = new THREE.Vector3()
const _n = new THREE.Vector3()
const _p = new THREE.Vector3()
const _l = new THREE.Vector3()
const _o = new THREE.Vector3()
const _o2 = new THREE.Vector3()
const _v = new THREE.Vector3()
