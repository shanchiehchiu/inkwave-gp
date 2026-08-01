import * as THREE from 'three'

/**
 * 賽道定義 —— 開放水域上的封閉環形賽道。
 * 設計意圖(逆時針行駛):
 *   起跑直線(+X 向)→ 寬大右彎 sweeper → 高速段 → 連續 S 彎(chicane)
 *   → 短直線 → 髮夾彎(hairpin)→ 「逆湧浪段」:正對主湧浪方向(-X)行駛,
 *     船會不斷飛出浪頭產生滯空 → 大左彎收回起跑線。
 * 主湧浪方向是 (1, 0.18)(見 WaveConfig),因此 -X 段就是跳浪段。
 */

export const COURSE_POINTS: THREE.Vector3[] = [
  new THREE.Vector3(0, 0, 0), // 起跑線
  new THREE.Vector3(150, 0, 8),
  new THREE.Vector3(255, 0, 42), // 進入寬大右彎
  new THREE.Vector3(330, 0, 130),
  new THREE.Vector3(332, 0, 235),
  new THREE.Vector3(252, 0, 310), // 高速出彎
  new THREE.Vector3(178, 0, 276), // S 彎:先左
  new THREE.Vector3(114, 0, 330), // S 彎:再右
  new THREE.Vector3(30, 0, 372), // 短直線
  new THREE.Vector3(-62, 0, 375), // 髮夾進彎
  new THREE.Vector3(-158, 0, 352), // 髮夾頂點(緊)
  new THREE.Vector3(-132, 0, 268), // 髮夾出彎
  new THREE.Vector3(-210, 0, 180), // 逆湧浪跳浪段(朝 -X 偏)
  new THREE.Vector3(-296, 0, 96),
  new THREE.Vector3(-282, 0, -18), // 大左彎回收
  new THREE.Vector3(-160, 0, -52),
  new THREE.Vector3(-60, 0, -28),
]

/** centripetal Catmull-Rom:避免控制點不均造成的打結與過衝 */
export const courseCurve = new THREE.CatmullRomCurve3(COURSE_POINTS, true, 'centripetal', 0.5)

export const COURSE_LENGTH = courseCurve.getLength()

/** 賽道可行寬度(公尺):偏離中心線超過此值視為離開賽道走壞線 */
export const COURSE_WIDTH = 46

const _tmp = new THREE.Vector3()

export function coursePointAt(u: number, out: THREE.Vector3): THREE.Vector3 {
  courseCurve.getPointAt(((u % 1) + 1) % 1, out)
  return out
}

export function courseTangentAt(u: number, out: THREE.Vector3): THREE.Vector3 {
  courseCurve.getTangentAt(((u % 1) + 1) % 1, out)
  out.y = 0
  return out.normalize()
}

// ── 最近點查詢:512 格粗查表 + 二次細化 ──
const LUT_SIZE = 512
const lut: { x: number; z: number }[] = []
for (let i = 0; i < LUT_SIZE; i++) {
  const p = courseCurve.getPointAt(i / LUT_SIZE, _tmp)
  lut.push({ x: p.x, z: p.z })
}

/**
 * 找出世界座標 (x,z) 最接近的賽道參數 u ∈ [0,1)。
 * hintU 提供上一幀的 u,只在附近搜尋(進度追蹤防止跳圈作弊);
 * 不給 hint 則全域搜尋(初始化、重生用)。
 */
export function nearestCourseU(x: number, z: number, hintU?: number): number {
  let best = 0
  let bestD = Infinity
  if (hintU === undefined) {
    for (let i = 0; i < LUT_SIZE; i++) {
      const dx = lut[i].x - x
      const dz = lut[i].z - z
      const d = dx * dx + dz * dz
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
  } else {
    // 只搜尋 hint 前後 ±24 格(約 ±4.7% 賽道長)
    const center = Math.round(((hintU % 1) + 1) % 1 * LUT_SIZE)
    for (let o = -24; o <= 24; o++) {
      const i = (center + o + LUT_SIZE * 2) % LUT_SIZE
      const dx = lut[i].x - x
      const dz = lut[i].z - z
      const d = dx * dx + dz * dz
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
  }
  // 黃金比例細分兩輪,足夠平滑進度數字
  let lo = (best - 1) / LUT_SIZE
  let hi = (best + 1) / LUT_SIZE
  for (let iter = 0; iter < 12; iter++) {
    const m1 = lo + (hi - lo) * 0.382
    const m2 = lo + (hi - lo) * 0.618
    const p1 = coursePointAt(m1, _tmp)
    const d1 = (p1.x - x) ** 2 + (p1.z - z) ** 2
    const p2 = coursePointAt(m2, _tmp)
    const d2 = (p2.x - x) ** 2 + (p2.z - z) ** 2
    if (d1 < d2) hi = m2
    else lo = m1
  }
  return (((lo + hi) / 2) % 1 + 1) % 1
}

/** 檢查點門的數量與位置(等弧長分布,賽事系統據此擺放實體門) */
export const GATE_COUNT = 14

export function gateU(index: number): number {
  return index / GATE_COUNT
}

/**
 * 起跑格:起跑線後方交錯排列(2-2 梯隊)。
 * 回傳位置與朝向角(繞 Y 軸,0 = +X)。
 */
export function startGridPose(index: number): { position: THREE.Vector3; heading: number } {
  const behind = 14 + Math.floor(index / 2) * 16
  const side = (index % 2 === 0 ? 1 : -1) * 7
  const u = nearestCourseU(0, 0)
  const p = coursePointAt(u, new THREE.Vector3())
  const t = courseTangentAt(u, new THREE.Vector3())
  const n = new THREE.Vector3(-t.z, 0, t.x) // 左法向
  const pos = p.clone().addScaledVector(t, -behind).addScaledVector(n, side)
  return { position: pos, heading: Math.atan2(t.x, t.z) }
}
