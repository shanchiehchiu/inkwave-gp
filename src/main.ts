import { Vector3 } from 'three'
import { Game } from './Game'
import { coursePointAt, nearestCourseU } from './core/Course'
import { sampleOceanHeight } from './core/WaveConfig'
import type { CameraMode } from './camera/ChaseCamera'
import type { InputState } from './core/Input'

/**
 * 進入點。
 * URL 參數(供 Playwright 截圖工具與除錯):
 *   ?test=1    測試模式:不自動跑 RAF,由 __GAME__.snap() 驅動;停用音訊
 *   ?seed=N    指定隨機種子(決定性重現)
 *   ?cam=MODE  初始相機模式
 */
const params = new URLSearchParams(location.search)
const testMode = params.get('test') === '1'
const seed = params.get('seed') ? Number(params.get('seed')) : undefined

const game = new Game(document.getElementById('app')!, { seed, testMode })

const initialCam = params.get('cam')
if (initialCam) game.cameraRig.setMode(initialCam as CameraMode)

declare global {
  interface Window {
    __GAME__: {
      /** 決定性快進到指定模擬時間並渲染一幀 */
      snap(opts: { time: number; cam?: CameraMode; input?: Partial<InputState> }): void
      state(): unknown
      courseAhead(x: number, z: number, lead?: number): { x: number; z: number }
      waterAt(x: number, z: number): number
      game: Game
    }
    __GAME_READY__: boolean
  }
}

const _cp = new Vector3()

window.__GAME__ = {
  snap(opts) {
    game.advanceTo(opts.time, opts.input)
    game.renderOnce(opts.cam)
  },
  state() {
    const b = game.ctx.boats.map((b) => ({
      i: b.index,
      x: +b.position.x.toFixed(2),
      y: +b.position.y.toFixed(2),
      z: +b.position.z.toFixed(2),
      speed: +b.speed.toFixed(2),
      lap: b.lap,
      pos: b.racePosition,
      finished: b.finished,
    }))
    return { simTime: +game.ctx.simTime.toFixed(3), phase: game.ctx.race.phase, boats: b }
  },
  /**
   * 給定世界座標,回傳賽道中心線往前 lead(圈比例)的目標點。
   * E2E 需要在頁面內自己算出「前方該往哪」才能自動駕駛跑完三圈 ——
   * 沒有它就測不到圈數計算、完賽結算、結算畫面這整條路徑。
   */
  courseAhead(x, z, lead = 0.02) {
    coursePointAt((nearestCourseU(x, z) + lead) % 1, _cp)
    return { x: _cp.x, z: _cp.z }
  },
  /** 目前模擬時間下該點的海面高度 —— 用來驗證「相機永不入水」這條不變式 */
  waterAt(x, z) {
    return sampleOceanHeight(x, z, game.ctx.simTime)
  },
  game,
}

if (!testMode) {
  let last = performance.now()
  const loop = (now: number) => {
    const dt = (now - last) / 1000
    last = now
    game.frame(dt)
    // R 重來一場(HUD 結算畫面的承諾)。就地重置,不重載頁面 —— 著色器留在 GPU,
    // 按下去就直接是新的一場倒數,沒有重編譯的黑畫面。
    if (game.ctx.input.state.restartPressed) game.restart()
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
}

window.__GAME_READY__ = true
