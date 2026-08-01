/**
 * 可播種的偽隨機數產生器(mulberry32)。
 * 截圖驗證工具需要「同一種子 → 同一畫面」的決定性,
 * 因此遊戲內所有隨機(AI 失誤、粒子、雲朵配置)一律使用本模組,禁止 Math.random()。
 */
export class Rng {
  private s: number

  constructor(seed: number) {
    this.s = seed >>> 0
  }

  /** [0, 1) */
  next(): number {
    let t = (this.s += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  /** [min, max) */
  range(min: number, max: number): number {
    return min + this.next() * (max - min)
  }

  /** 整數 [0, n) */
  int(n: number): number {
    return Math.floor(this.next() * n)
  }
}
