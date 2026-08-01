import * as THREE from 'three'
import { courseCurve, COURSE_LENGTH } from '../core/Course'

/**
 * 賽道曲率分析(一次性預計算)。
 * 供 AI 過彎減速、彎道預告牌擺放使用。
 * 符號慣例:正曲率 = 左彎(heading 增加方向),負 = 右彎。
 */

const N = 512
const DS = COURSE_LENGTH / N

/** 帶符號曲率表(1/公尺),索引 i 對應 u = i/N。只在本模組內查表,不對外暴露。 */
const SIGNED_CURVATURE = new Float32Array(N)

// ── 建表:相鄰切線夾角 / 弧長 ──
{
  const t0 = new THREE.Vector3()
  const t1 = new THREE.Vector3()
  const raw = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    courseCurve.getTangentAt(i / N, t0)
    courseCurve.getTangentAt(((i + 1) % N) / N, t1)
    t0.y = 0
    t1.y = 0
    t0.normalize()
    t1.normalize()
    // cross.y > 0 → heading 增加 → 左彎
    const crossY = t0.z * t1.x - t0.x * t1.z
    const dot = THREE.MathUtils.clamp(t0.x * t1.x + t0.z * t1.z, -1, 1)
    raw[i] = Math.atan2(crossY, dot) / DS
  }
  // 兩輪 3 點盒式平滑,濾掉取樣噪音
  const tmp = new Float32Array(N)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < N; i++) {
      tmp[i] = (raw[(i - 1 + N) % N] + raw[i] + raw[(i + 1) % N]) / 3
    }
    raw.set(tmp)
  }
  SIGNED_CURVATURE.set(raw)
}

/**
 * 掃描 [u, u + distMeters] 區間內的最大「絕對」曲率。
 * AI 用它決定進彎目標速度(前瞻煞車)。
 */
export function maxAbsCurvatureAhead(u: number, distMeters: number): number {
  const start = Math.floor((((u % 1) + 1) % 1) * N)
  const steps = Math.min(N, Math.ceil(distMeters / DS))
  let best = 0
  for (let s = 0; s <= steps; s++) {
    const k = Math.abs(SIGNED_CURVATURE[(start + s) % N])
    if (k > best) best = k
  }
  return best
}

export interface SharpCorner {
  /** 彎頂點的賽道參數 */
  u: number
  /** +1 = 左彎,-1 = 右彎 */
  dir: number
  /** 頂點曲率絕對值 */
  k: number
}

/**
 * 找出所有「急彎」:|κ| 連續超過門檻的區段取其峰值。
 * threshold 預設 1/48(半徑 48m 以下視為急彎)。
 */
export function findSharpCorners(threshold = 1 / 48): SharpCorner[] {
  const corners: SharpCorner[] = []
  let inRegion = false
  let peakK = 0
  let peakI = 0
  let regionSign = 0
  const flush = () => {
    if (inRegion) corners.push({ u: peakI / N, dir: regionSign, k: peakK })
    inRegion = false
    peakK = 0
  }
  for (let i = 0; i < N; i++) {
    const k = SIGNED_CURVATURE[i]
    const a = Math.abs(k)
    const sign = Math.sign(k)
    if (a > threshold) {
      // 方向反轉(S 彎)視為新區段
      if (inRegion && sign !== regionSign) flush()
      if (!inRegion) {
        inRegion = true
        regionSign = sign
        peakK = a
        peakI = i
      } else if (a > peakK) {
        peakK = a
        peakI = i
      }
    } else {
      flush()
    }
  }
  flush()
  return corners
}
