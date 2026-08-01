import * as THREE from 'three'

/**
 * INKWAVE GP 全域調色盤 —— 唯一的顏色來源。
 * 藝術方向:正午熱帶海面的高飽和賽璐璐動畫。
 * 水、天空、船殼、UI 全部從這裡取色;任何模組不得自行發明顏色。
 * 墨線不用純黑,而是深藍墨色(#16214A),讓畫面像「上了墨的動畫原畫」。
 */
export const PALETTE = {
  // ── 水面(依波高分帶:深槽 → 中段 → 浪峰)──
  waterDeep: '#1B3FA8',
  waterMid: '#2E7BE8',
  waterCrest: '#5FC9F5',
  waterSparkle: '#EAFBFF',
  foam: '#F6FDFF',
  foamShade: '#9FD8F0',

  // ── 天空與大氣 ──
  skyZenith: '#3E8FE8',
  skyHorizon: '#D9F3FF',
  cloud: '#FFFFFF',
  cloudShade: '#B9DCF6',
  sunCore: '#FFF9E0',
  sunGlow: '#FFD95C',
  haze: '#BFE9FA', // 距離霧色:物體遠去時融入的顏色

  // ── 墨線 ──
  ink: '#16214A',

  // ── 船殼(四位參賽者)──
  hullPlayer: '#FF4757',
  hullAmber: '#FFB300',
  hullTeal: '#12CBC4',
  hullViolet: '#9B59F5',
  hullTrim: '#FFF4D6', // 甲板與飾條共用的暖白

  // ── 賽道元素 ──
  raceLine: '#3DF08C', // 發光賽道線
  gateGlow: '#FFE14D',
  buoyA: '#FF6B4A',
  buoyB: '#FFFFFF',

  // ── HUD ──
  hudInk: '#16214A',
  hudPaper: '#FFF9EC',
  hudAccent: '#FFE14D',
  hudDanger: '#FF4757',
  hudGood: '#3DF08C',
} as const

export type PaletteKey = keyof typeof PALETTE

/** 取得 THREE.Color(每次回傳新實例,呼叫端可安心改動) */
export function color(key: PaletteKey): THREE.Color {
  return new THREE.Color(PALETTE[key])
}

/**
 * 全域太陽方向(世界空間、指向太陽)。
 * 固定光向是刻意的藝術決策:賽璐璐渲染的陰影帶要穩定可讀,
 * 太陽偏側前上方,讓船殼的亮暗帶在轉向時有戲劇性變化。
 */
export const SUN_DIRECTION = new THREE.Vector3(0.55, 0.72, 0.42).normalize()

/** 四位參賽者的船殼配色(索引 0 = 玩家) */
export const HULL_COLORS: readonly string[] = [
  PALETTE.hullPlayer,
  PALETTE.hullAmber,
  PALETTE.hullTeal,
  PALETTE.hullViolet,
]

export const RACER_NAMES: readonly string[] = ['YOU', 'KAI', 'MIRA', 'REX']
