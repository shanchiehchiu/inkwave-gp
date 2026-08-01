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

/**
 * 重來一場:把既有船況就地改回起跑狀態。
 * 必須就地改 —— 各子系統(船體網格、騎士骨架、尾流)都持有這個物件的參考,
 * 換成新物件它們會繼續更新舊的那顆。
 * 用解構把「三個要 .copy() 的參考欄位」挑掉、其餘純量整包 Object.assign,
 * 這樣日後 BoatState 新增純量欄位會自動被涵蓋,不會漏重置。
 */
export function resetBoatState(b: BoatState): void {
  const { position, quaternion, velocity, lapTimes, ...scalars } = createBoatState(b.index)
  b.position.copy(position)
  b.quaternion.copy(quaternion)
  b.velocity.copy(velocity)
  b.lapTimes.length = 0
  b.lapTimes.push(...lapTimes)
  Object.assign(b, scalars)
}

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
