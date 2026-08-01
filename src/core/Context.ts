import type * as THREE from 'three'
import * as T from 'three'
import type { Input } from './Input'
import type { EventBus } from './Events'
import type { BoatState, RaceInfo } from './types'
import { Rng } from './Rng'
import { HULL_COLORS, RACER_NAMES } from './Palette'
import { startGridPose } from './Course'

/**
 * 遊戲情境物件:所有子系統建構時收到同一份 GameContext。
 * 慣例:
 *   - 船首朝本地 +Z(heading θ → 前向 = (sinθ, 0, cosθ))
 *   - 世界單位 = 公尺,時間單位 = 秒
 *   - 物理以 60Hz 固定步長跑,表演層(水面/相機/HUD)以畫面幀率跑
 */
export interface GameContext {
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  renderer: THREE.WebGLRenderer
  input: Input
  events: EventBus
  rng: Rng
  boats: BoatState[]
  race: RaceInfo
  /** 模擬時間(秒,決定性;所有波形取樣一律用它,不用 performance.now) */
  simTime: number
  /** 測試模式(?test=1):停用音訊自動播放等 */
  testMode: boolean
}

export const TOTAL_LAPS = 3
export const BOAT_COUNT = 4

/** 建立一艘船的初始狀態(index 0 = 玩家) */
export function createBoatState(index: number): BoatState {
  const grid = startGridPose(index)
  const q = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), grid.heading)
  return {
    index,
    isPlayer: index === 0,
    name: RACER_NAMES[index],
    hullColor: HULL_COLORS[index],
    position: grid.position.clone(),
    quaternion: q,
    velocity: new T.Vector3(),
    speed: 0,
    throttle: 0,
    brake: 0,
    steer: 0,
    drift: false,
    drifting: false,
    driftCharge: 0,
    boostTimer: 0,
    airborne: false,
    airTime: 0,
    justLanded: false,
    landImpact: 0,
    slipSpeed: 0,
    lap: 1,
    nextGate: 0,
    totalProgress: 0,
    racePosition: index + 1,
    wrongWay: false,
    finished: false,
    finishTime: 0,
    lapTimes: [],
  }
}
