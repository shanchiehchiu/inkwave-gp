import { Game } from './Game'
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
      game: Game
    }
    __GAME_READY__: boolean
  }
}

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
  game,
}

if (!testMode) {
  let last = performance.now()
  const loop = (now: number) => {
    const dt = (now - last) / 1000
    last = now
    game.frame(dt)
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
}

window.__GAME_READY__ = true
