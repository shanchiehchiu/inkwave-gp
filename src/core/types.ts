import type * as THREE from 'three'

/**
 * 跨子系統共享的資料契約。
 * 物理系統「寫入」BoatState;賽事、角色、水面、HUD、音效系統「讀取」它。
 * 除了 BoatPhysics 之外,任何系統不得改動位置/速度欄位。
 */
export interface BoatState {
  index: number
  isPlayer: boolean
  name: string
  hullColor: string

  // ── 剛體狀態(物理系統擁有)──
  position: THREE.Vector3
  quaternion: THREE.Quaternion
  velocity: THREE.Vector3
  /** 沿船首方向的純量速度 m/s(可為負) */
  speed: number

  // ── 目前輸入(玩家由 Input、AI 由 AIController 寫入)──
  throttle: number
  brake: number
  steer: number
  drift: boolean

  // ── 衍生狀態(物理系統寫入,供表演系統讀取)──
  /** 漂移進行中 */
  drifting: boolean
  /** 漂移蓄能 0~1,放開時轉為 boost */
  driftCharge: number
  /** 剩餘加速時間(秒),> 0 表示噴射中 */
  boostTimer: number
  /** 空中狀態 */
  airborne: boolean
  airTime: number
  /** 剛落水的那一幀為 true,landImpact 為落水衝擊強度 0~1 */
  justLanded: boolean
  landImpact: number
  /** 船體相對水面的側滑速率(供尾流寬度、音效使用) */
  slipSpeed: number

  // ── 賽事狀態(RaceManager 擁有)──
  lap: number
  nextGate: number
  /** 沿賽道的總進度(圈數 + 圈內比例),用於名次排序 */
  totalProgress: number
  racePosition: number
  wrongWay: boolean
  finished: boolean
  finishTime: number
  lapTimes: number[]
}

export type RacePhase = 'intro' | 'countdown' | 'racing' | 'finished'

export interface RaceInfo {
  phase: RacePhase
  /** 倒數剩餘秒數(countdown 階段) */
  countdown: number
  /** 賽事計時(綠燈起算) */
  raceTime: number
  totalLaps: number
}

/** AI 個性參數(賽事代理定義三種個性 + 玩家) */
export interface AIPersonality {
  /** 目標速度倍率 */
  aggression: number
  /** 走線精準度(越低越常吃到壞線) */
  precision: number
  /** 每分鐘犯錯次數的期望值 */
  errorRate: number
}
