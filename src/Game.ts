import * as THREE from 'three'
import { Input, type InputState } from './core/Input'
import { EventBus } from './core/Events'
import { Rng } from './core/Rng'
import { createBoatState, BOAT_COUNT, TOTAL_LAPS, type GameContext } from './core/Context'
import type { RaceInfo } from './core/types'
import { Ocean } from './water/Ocean'
import { Sky } from './rendering/Sky'
import { PostPipeline } from './rendering/PostPipeline'
import { BoatManager } from './boats/BoatManager'
import { RaceManager } from './race/RaceManager'
import { RiderManager } from './characters/RiderManager'
import { ChaseCamera, type CameraMode } from './camera/ChaseCamera'
import { HUD } from './ui/HUD'
import { AudioSystem } from './audio/AudioSystem'

/**
 * 遊戲主體:子系統組裝與主迴圈。
 * 時間模型:
 *   - 物理與賽事邏輯:固定 60Hz 步長(決定性,截圖可重現)
 *   - 表演層(水面 uniform、相機、HUD、音效):每畫面幀
 * 每幀順序:input → race(AI 寫輸入)→ 物理 → 騎手姿態 → 水面 → 相機 → HUD → 音效 → 渲染
 */
export class Game {
  readonly ctx: GameContext
  readonly ocean: Ocean
  readonly sky: Sky
  readonly pipeline: PostPipeline
  readonly boats: BoatManager
  readonly race: RaceManager
  readonly riders: RiderManager
  readonly cameraRig: ChaseCamera
  readonly hud: HUD
  readonly audio: AudioSystem

  private accumulator = 0
  private static readonly FIXED_DT = 1 / 60

  // ── 自適應像素比:效能是品質需求 ──
  private pixelRatio: number
  private frameTimes: number[] = []
  private lastFrameStart = 0

  constructor(container: HTMLElement, opts: { seed?: number; testMode?: boolean } = {}) {
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    renderer.outputColorSpace = THREE.SRGBColorSpace
    container.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(58, 1, 0.3, 3200)

    const race: RaceInfo = { phase: 'countdown', countdown: 3, raceTime: 0, totalLaps: TOTAL_LAPS }
    const boats = Array.from({ length: BOAT_COUNT }, (_, i) => createBoatState(i))

    this.ctx = {
      scene,
      camera,
      renderer,
      input: new Input(),
      events: new EventBus(),
      rng: new Rng(opts.seed ?? 20260801),
      boats,
      race,
      simTime: 0,
      testMode: opts.testMode ?? false,
    }

    this.sky = new Sky(this.ctx)
    this.ocean = new Ocean(this.ctx)
    this.boats = new BoatManager(this.ctx)
    this.race = new RaceManager(this.ctx)
    this.riders = new RiderManager(this.ctx, this.boats.boatRoots)
    this.cameraRig = new ChaseCamera(this.ctx)
    this.hud = new HUD(this.ctx)
    this.audio = new AudioSystem(this.ctx)
    this.pipeline = new PostPipeline(this.ctx)

    scene.add(this.sky.root, this.ocean.root)
    for (const r of this.boats.boatRoots) scene.add(r)

    this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    this.onResize()
    window.addEventListener('resize', () => this.onResize())
  }

  private onResize(): void {
    const w = window.innerWidth
    const h = window.innerHeight
    this.ctx.camera.aspect = w / h
    this.ctx.camera.updateProjectionMatrix()
    this.pipeline.setSize(w, h, this.pixelRatio)
  }

  /** 一個模擬步(固定步長)。截圖工具的決定性快進也走這裡。 */
  private simStep(dt: number): void {
    this.ctx.simTime += dt
    // 玩家輸入寫進 0 號船;AI 輸入由 RaceManager 寫入
    const b0 = this.ctx.boats[0]
    const inp = this.ctx.input.state
    if (this.ctx.race.phase === 'racing') {
      b0.throttle = inp.throttle
      b0.brake = inp.brake
      b0.steer = inp.steer
      b0.drift = inp.drift
    } else {
      b0.throttle = 0
      b0.brake = 0
      b0.steer = 0
      b0.drift = false
    }
    this.race.update(Game.FIXED_DT)
    this.boats.fixedUpdate(Game.FIXED_DT)
  }

  /** 每畫面幀。renderDt 用於表演層平滑。 */
  frame(elapsed: number): void {
    // 幀時間量測(供自適應像素比)
    const now = performance.now()
    if (this.lastFrameStart > 0) {
      this.frameTimes.push(now - this.lastFrameStart)
      if (this.frameTimes.length >= 40) this.adaptPixelRatio()
    }
    this.lastFrameStart = now

    const dt = Math.min(elapsed, 0.1) // 背景分頁回來時不要爆衝
    this.ctx.input.update()
    this.accumulator += dt
    while (this.accumulator >= Game.FIXED_DT) {
      this.simStep(Game.FIXED_DT)
      this.accumulator -= Game.FIXED_DT
    }

    this.boats.visualUpdate(dt)
    this.riders.update(dt)
    this.ocean.update(dt)
    this.cameraRig.update(dt)
    this.hud.update(dt)
    this.audio.update(dt)
    this.pipeline.render(dt)
  }

  /** 幀時間中位數超標就降像素比,寬裕就升回 —— 鎖 60fps 優先於解析度 */
  private adaptPixelRatio(): void {
    const sorted = [...this.frameTimes].sort((a, b) => a - b)
    const median = sorted[sorted.length >> 1]
    this.frameTimes.length = 0
    const maxPr = Math.min(window.devicePixelRatio || 1, 2)
    if (median > 17.2 && this.pixelRatio > 1.0) {
      this.pixelRatio = Math.max(1.0, this.pixelRatio - 0.25)
      this.onResize()
    } else if (median < 12.5 && this.pixelRatio < maxPr) {
      this.pixelRatio = Math.min(maxPr, this.pixelRatio + 0.25)
      this.onResize()
    }
  }

  // ── 截圖/測試 API ──

  /** 決定性快進:從目前模擬時間推進到 targetTime(固定步長) */
  advanceTo(targetTime: number, inputOverride?: Partial<InputState>): void {
    this.ctx.input.setOverride(inputOverride ?? null)
    let guard = 0
    while (this.ctx.simTime < targetTime && guard < 60 * 600) {
      this.ctx.input.update()
      this.simStep(Game.FIXED_DT)
      guard++
    }
    this.ctx.input.setOverride(null)
  }

  /** 渲染單一畫面(不推進模擬),供截圖用 */
  renderOnce(camMode?: CameraMode): void {
    if (camMode) this.cameraRig.setMode(camMode)
    this.boats.visualUpdate(Game.FIXED_DT)
    this.riders.update(Game.FIXED_DT)
    this.ocean.update(Game.FIXED_DT)
    // 相機用大 dt 直接吸到目標位
    this.cameraRig.update(10)
    this.hud.update(Game.FIXED_DT)
    this.pipeline.render(Game.FIXED_DT)
  }
}
