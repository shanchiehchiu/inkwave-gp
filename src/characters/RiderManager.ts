import * as THREE from 'three'
import { makeToonMaterial, deriveShadeColor } from '../rendering/ToonMaterial'
import { addOutlineToTree } from '../rendering/Outline'
import { PALETTE } from '../core/Palette'
import type { GameContext } from '../core/Context'
import type { BoatState } from '../core/types'

/**
 * 騎手角色系統(完整版)。
 * API 契約:constructor(ctx, boatRoots) / update(dt)
 * 騎手一律掛在 boatRoots[i] 內名為 'riderAnchor' 的節點下。
 *
 * 構成:
 *   - 程序化分段人形:頭盔(含淺色面罩帶與尾鰭)、軀幹(連身賽服=船色、
 *     胸前飾條)、骨盆、上臂/前臂/手套 ×2、大腿/小腿/靴 ×2
 *   - Group 階層即骨架:肩/肘/髖/膝為樞紐;手臂與腿走解析式二骨 IK
 *     (手追把手、腳踩甲板),把手位於 riderAnchor 空間 (±0.18, 0.35, 0.35)
 *   - 程序動畫狀態機:待機呼吸/掃視 → 倒數預備蹲 → 加減速重心 →
 *     轉向傾身(視線領先)→ 漂移壓車 → 滯空收腿 → 落水緩衝回彈 →
 *     完賽慶祝(第 1 名雙拳、2/3 名單拳、最後一名垂肩)
 *   - 所有關節目標經欠阻尼彈簧(有過衝)平滑 —— 關鍵姿勢間快速過渡
 *     加彈性,而非等速插值;快進截圖時彈簧先行收斂(settle)
 */

// ── 身體比例(公尺;動畫式:頭略大、四肢俐落)──
const UPPER_ARM = 0.21
const FOREARM = 0.2
const THIGH = 0.24
const SHIN = 0.23
/** 骨盆原點 → 軀幹樞紐 */
const TORSO_PIVOT = new THREE.Vector3(0, 0.07, 0)
/** 軀幹樞紐 → 肩(左 +X;右取 x 鏡射) */
const SHOULDER_L = new THREE.Vector3(0.16, 0.27, 0.02)
/** 骨盆原點 → 髖(左 +X) */
const HIP_L = new THREE.Vector3(0.09, -0.04, 0)
/** 把手抓握點(riderAnchor 空間;+X = 駕駛者左手側) */
const BAR_L = new THREE.Vector3(0.25, 0.35, 0.4)
const BAR_R = new THREE.Vector3(-0.25, 0.35, 0.4)

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

// ── 共用幾何(全部程序化、四人共享;含描邊約 2200 三角形/人)──
const GEO = (() => {
  const pelvis = new THREE.SphereGeometry(0.115, 12, 8)
  pelvis.scale(1, 0.75, 0.92) // 直接烘進頂點,避免非均勻節點縮放破壞描邊
  return {
    helmet: new THREE.SphereGeometry(0.128, 14, 10),
    // 面罩帶:朝 +Z(臉的方向)的球面帶
    visor: new THREE.SphereGeometry(0.137, 10, 5, Math.PI / 2 - 0.95, 1.9, 1.02, 0.78),
    fin: new THREE.BoxGeometry(0.018, 0.08, 0.14),
    torso: new THREE.CapsuleGeometry(0.125, 0.2, 4, 12),
    stripe: new THREE.BoxGeometry(0.16, 0.08, 0.03),
    pelvis,
    upperArm: new THREE.CapsuleGeometry(0.047, UPPER_ARM * 0.55, 3, 9),
    forearm: new THREE.CapsuleGeometry(0.042, FOREARM * 0.55, 3, 9),
    glove: new THREE.SphereGeometry(0.055, 10, 7),
    thigh: new THREE.CapsuleGeometry(0.062, THIGH * 0.55, 3, 10),
    shin: new THREE.CapsuleGeometry(0.05, SHIN * 0.55, 3, 9),
    boot: new THREE.BoxGeometry(0.085, 0.06, 0.16),
  }
})()

// ── 純量彈簧(半隱式歐拉;ζ<1 給動畫式過衝)──
class Spring {
  x = 0
  v = 0
  target = 0
  constructor(
    private omega: number,
    private zeta: number
  ) {}

  snap(): void {
    this.x = this.target
    this.v = 0
  }

  step(dt: number): void {
    const o = this.omega
    this.v += (-o * o * (this.x - this.target) - 2 * this.zeta * o * this.v) * dt
    this.x += this.v * dt
  }
}

// ── 向量彈簧(手/腳目標點用)──
const _s3 = new THREE.Vector3()
class Spring3 {
  readonly value = new THREE.Vector3()
  readonly vel = new THREE.Vector3()
  readonly target = new THREE.Vector3()
  constructor(
    private omega: number,
    private zeta: number
  ) {}

  snap(): void {
    this.value.copy(this.target)
    this.vel.set(0, 0, 0)
  }

  step(dt: number): void {
    const o = this.omega
    _s3.subVectors(this.value, this.target).multiplyScalar(-o * o)
    _s3.addScaledVector(this.vel, -2 * this.zeta * o)
    this.vel.addScaledVector(_s3, dt)
    this.value.addScaledVector(this.vel, dt)
  }
}

// ── 二骨 IK(解析式;knee/elbow 彎向 pole 側)──
const _ikDir = new THREE.Vector3()
const _ikN = new THREE.Vector3()
const _ikUp = new THREE.Vector3()
const _ikElbow = new THREE.Vector3()
const _ikTC = new THREE.Vector3()
const _ikX = new THREE.Vector3()
const _ikY = new THREE.Vector3()
const _ikZ = new THREE.Vector3()
const _ikQ = new THREE.Quaternion()
const _ikM = new THREE.Matrix4()

/** 由骨方向 + 鉸鏈軸建姿態(骨局部 -Y 指向骨方向、局部 X = 鉸鏈) */
function boneFrame(boneDir: THREE.Vector3, hinge: THREE.Vector3, outQ: THREE.Quaternion): void {
  _ikY.copy(boneDir).negate()
  _ikZ.crossVectors(hinge, _ikY).normalize()
  _ikX.crossVectors(_ikY, _ikZ)
  _ikM.makeBasis(_ikX, _ikY, _ikZ)
  outQ.setFromRotationMatrix(_ikM)
}

/**
 * root → target 的二骨鏈:回填上骨與下骨的「anchor 空間」四元數。
 * 距離夾限確保永不完全鎖直、也不打結。
 */
function solveTwoBone(
  root: THREE.Vector3,
  target: THREE.Vector3,
  a: number,
  b: number,
  pole: THREE.Vector3,
  qUpper: THREE.Quaternion,
  qLower: THREE.Quaternion
): void {
  _ikDir.subVectors(target, root)
  let d = _ikDir.length()
  const dMin = Math.abs(a - b) + 0.02
  const dMax = (a + b) * 0.995
  d = d < dMin ? dMin : d > dMax ? dMax : d
  _ikDir.normalize()
  _ikN.crossVectors(_ikDir, pole)
  if (_ikN.lengthSq() < 1e-8) _ikN.set(1, 0, 0)
  _ikN.normalize()
  const cosA = clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1)
  _ikQ.setFromAxisAngle(_ikN, Math.acos(cosA))
  _ikUp.copy(_ikDir).applyQuaternion(_ikQ)
  _ikElbow.copy(root).addScaledVector(_ikUp, a)
  _ikTC.copy(root).addScaledVector(_ikDir, d)
  boneFrame(_ikUp, _ikN, qUpper)
  _ikTC.sub(_ikElbow).normalize()
  boneFrame(_ikTC, _ikN, qLower)
}

// ── applyPose 用暫存(熱路徑零配置)──
const _vShoulderBase = new THREE.Vector3()
const _vJoint = new THREE.Vector3()
const _vPole = new THREE.Vector3()
const _qTA = new THREE.Quaternion()
const _qU = new THREE.Quaternion()
const _qL = new THREE.Quaternion()
const _qInv = new THREE.Quaternion()
const _qBoot = new THREE.Quaternion()
const _eBoot = new THREE.Euler()

/** 單一騎手骨架 + 動畫狀態 */
class RiderRig {
  private ctx: GameContext
  private boat: BoatState

  // 骨架節點
  private root = new THREE.Group()
  private pelvis = new THREE.Group()
  private torso = new THREE.Group()
  private head = new THREE.Group()
  private shoulder: THREE.Group[] = [] // [左, 右]
  private elbow: THREE.Group[] = []
  private hip: THREE.Group[] = []
  private knee: THREE.Group[] = []
  private ankle: THREE.Group[] = []

  // 姿態彈簧(欠阻尼 → 彈性過衝)
  private sPelX = new Spring(9, 0.55)
  private sPelY = new Spring(11, 0.5)
  private sPelZ = new Spring(9, 0.6)
  private sTorP = new Spring(10, 0.62)
  private sTorR = new Spring(9, 0.55)
  private sTorY = new Spring(10, 0.7)
  private sHeadY = new Spring(14, 0.85)
  private sHeadP = new Spring(14, 0.85)
  private sBootP = new Spring(10, 0.8)
  private sHandL = new Spring3(15, 0.7)
  private sHandR = new Spring3(15, 0.7)
  private sFootL = new Spring3(12, 0.6)
  private sFootR = new Spring3(12, 0.6)
  private springs: Spring[]
  private springs3: Spring3[]

  /** 每人相位差(呼吸/掃視/慶祝節奏錯開) */
  private phase: number
  /** 站位前後微錯(個性) */
  private stagger: number

  constructor(ctx: GameContext, boat: BoatState, anchor: THREE.Object3D) {
    this.ctx = ctx
    this.boat = boat
    this.phase = boat.index * 1.9 + 0.7
    this.stagger = (boat.index % 2 === 0 ? 1 : -1) * 0.03
    this.springs = [
      this.sPelX, this.sPelY, this.sPelZ,
      this.sTorP, this.sTorR, this.sTorY,
      this.sHeadY, this.sHeadP, this.sBootP,
    ]
    this.springs3 = [this.sHandL, this.sHandR, this.sFootL, this.sFootR]
    this.build()
    anchor.add(this.root)
    // 初始姿態直接吸附到目標(避免第一幀從 T-pose 彈出)
    this.computeTargets()
    for (const s of this.springs) s.snap()
    for (const s of this.springs3) s.snap()
    this.applyPose()
  }

  /** 建立網格與骨架階層(僅建構時執行一次) */
  private build(): void {
    const hull = new THREE.Color(this.boat.hullColor)
    // 頭盔:船色的色相環偏移 + 大幅提亮 → 亮色頭盔從船體上「跳」出來,四人各自微差
    const helmetCol = hull.clone().offsetHSL(0.055 + this.boat.index * 0.02, -0.08, 0.22)

    const mSuit = makeToonMaterial({ color: this.boat.hullColor, rimStrength: 0.35, specStrength: 0.25, shininess: 24 })
    const mDark = makeToonMaterial({ color: deriveShadeColor(hull, 0.42, 0.08), rimStrength: 0.3 })
    const mTrim = makeToonMaterial({ color: PALETTE.hullTrim, rimStrength: 0.3, specStrength: 0.3, shininess: 30 })
    const mHelmet = makeToonMaterial({ color: helmetCol, rimStrength: 0.55, specStrength: 0.9, shininess: 60 })
    const mVisor = makeToonMaterial({ color: PALETTE.waterSparkle, rimStrength: 0.4, specStrength: 1.1, shininess: 90 })

    // 骨盆(根)
    const pelvisMesh = new THREE.Mesh(GEO.pelvis, mDark)
    this.pelvis.add(pelvisMesh)
    this.root.add(this.pelvis)

    // 軀幹(樞紐在骨盆頂)
    this.torso.position.copy(TORSO_PIVOT)
    const torsoMesh = new THREE.Mesh(GEO.torso, mSuit)
    torsoMesh.position.set(0, 0.16, 0)
    const stripe = new THREE.Mesh(GEO.stripe, mTrim)
    stripe.position.set(0, 0.2, 0.112)
    stripe.userData.noOutline = true
    this.torso.add(torsoMesh, stripe)
    this.pelvis.add(this.torso)

    // 頭(頸樞紐)
    this.head.position.set(0, 0.33, 0.02)
    const helmet = new THREE.Mesh(GEO.helmet, mHelmet)
    helmet.position.set(0, 0.09, 0.01)
    const visor = new THREE.Mesh(GEO.visor, mVisor)
    visor.position.copy(helmet.position)
    visor.userData.noOutline = true
    const fin = new THREE.Mesh(GEO.fin, mHelmet)
    fin.position.set(0, 0.17, -0.03)
    fin.rotation.x = -0.25
    fin.userData.noOutline = true
    this.head.add(helmet, visor, fin)
    this.torso.add(this.head)

    // 手臂 ×2(肩 → 肘 → 手套)
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? 1 : -1
      const shoulder = new THREE.Group()
      shoulder.position.set(SHOULDER_L.x * sign, SHOULDER_L.y, SHOULDER_L.z)
      const upper = new THREE.Mesh(GEO.upperArm, mSuit)
      upper.position.set(0, -UPPER_ARM / 2, 0)
      shoulder.add(upper)
      const elbow = new THREE.Group()
      elbow.position.set(0, -UPPER_ARM, 0)
      // 前臂 = 暖白袖套:握把區的高對比,讓「手在把上」一眼可讀
      const fore = new THREE.Mesh(GEO.forearm, mTrim)
      fore.position.set(0, -FOREARM / 2, 0)
      const glove = new THREE.Mesh(GEO.glove, mDark)
      glove.position.set(0, -FOREARM - 0.01, 0.005)
      elbow.add(fore, glove)
      shoulder.add(elbow)
      this.torso.add(shoulder)
      this.shoulder.push(shoulder)
      this.elbow.push(elbow)
    }

    // 腿 ×2(髖 → 膝 → 踝/靴)
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? 1 : -1
      const hip = new THREE.Group()
      hip.position.set(HIP_L.x * sign, HIP_L.y, HIP_L.z)
      const thigh = new THREE.Mesh(GEO.thigh, mSuit)
      thigh.position.set(0, -THIGH / 2, 0)
      hip.add(thigh)
      const knee = new THREE.Group()
      knee.position.set(0, -THIGH, 0)
      const shin = new THREE.Mesh(GEO.shin, mDark)
      shin.position.set(0, -SHIN / 2, 0)
      knee.add(shin)
      const ankle = new THREE.Group()
      ankle.position.set(0, -SHIN, 0)
      // 靴子 = 暖白:深色甲板上腳的位置一眼可讀
      const boot = new THREE.Mesh(GEO.boot, mTrim)
      boot.position.set(0, -0.04, 0.03)
      ankle.add(boot)
      knee.add(ankle)
      hip.add(knee)
      this.pelvis.add(hip)
      this.hip.push(hip)
      this.knee.push(knee)
      this.ankle.push(ankle)
    }

    addOutlineToTree(this.root, { thickness: 0.009 })
  }

  /** 依船況與賽事相位計算所有彈簧目標(狀態機本體) */
  computeTargets(): void {
    const b = this.boat
    const race = this.ctx.race
    const t = this.ctx.simTime
    const ph = this.phase
    const sf = clamp(b.speed / 26, 0, 1) // 速度係數

    // 預設站騎姿(手在把手、腳踩甲板、微蹲)
    let pelX = 0
    let pelY = 0.42
    let pelZ = -0.02
    let torP = 0.68
    let torR = 0
    let torY = 0
    let headY = 0
    let headP = 0.05
    let bootP = 0
    this.sHandL.target.copy(BAR_L)
    this.sHandR.target.copy(BAR_R)
    this.sFootL.target.set(0.14, 0.06, 0.05 + this.stagger)
    this.sFootR.target.set(-0.14, 0.06, -0.04 - this.stagger)

    if (b.finished) {
      // ── 完賽 ──
      const isLast = b.racePosition >= this.ctx.boats.length
      if (isLast) {
        // 輸家:垂肩駝背、頭低、緩慢搖頭
        pelY = 0.37
        torP = 0.95
        headP = 0.5
        headY = Math.sin(t * 1.3 + ph) * 0.15
      } else {
        // 慶祝:軀幹挺直、拳頭上舉循環(彈簧自帶過衝 → 打拳有「甩」感)
        const win = b.racePosition === 1
        const cyc = t * 2.6 + ph
        pelY = 0.44 + Math.sin(cyc) * 0.012
        torP = 0.18
        headP = -0.15
        torR = Math.sin(cyc * 0.5) * 0.1
        const raiseR = 0.98 + 0.1 * Math.sin(cyc)
        this.sHandR.target.set(-0.24, raiseR, 0.02)
        if (win) {
          // 第 1 名:雙拳交替猛揮
          const raiseL = 0.98 + 0.1 * Math.sin(cyc + Math.PI)
          this.sHandL.target.set(0.24, raiseL, 0.02)
        }
      }
    } else if (race.phase === 'countdown' || race.phase === 'intro') {
      // ── 待機:站得較高、隨船呼吸 + 頭部微掃視(剪影要高過擋風玻璃)──
      pelY = 0.44 + Math.sin(t * 1.7 + ph) * 0.012
      pelZ = 0.07
      torP = 0.58 + Math.sin(t * 1.7 + ph + 0.6) * 0.05
      headY = Math.sin(t * 0.55 + ph * 2.1) * 0.38
      headP = 0.08 + Math.sin(t * 1.1 + ph) * 0.04
      if (race.phase === 'countdown' && race.countdown <= 1.1) {
        // 綠燈前的預備蹲:壓低、盯前方(起跑瞬間彈簧回彈 = 發射感)
        pelY = 0.375
        torP = 0.86
        headY = 0
        headP = -0.06
      }
    } else {
      // ── 行駛中 ──
      const steer = b.steer
      const driftMul = b.drifting ? 1.55 : 1
      // 轉向傾身(街機式誇張;速度越快傾越多、漂移再放大)
      torR = clamp(steer * (0.3 + 0.5 * sf) * driftMul, -0.95, 0.95)
      pelX = clamp(-steer * (0.05 + 0.08 * sf) * driftMul, -0.17, 0.17)
      torY = -steer * (0.18 + 0.15 * sf)
      // 視線領先:頭先看向彎內
      headY = clamp(-steer * (0.45 + 0.25 * sf), -0.85, 0.85)
      headP = 0.02

      // 加速重心後移 / 煞車重心前壓
      const launch = b.throttle * (1 - sf * 0.55)
      pelZ = -0.02 - launch * 0.09 + b.brake * 0.12
      torP = 0.72 - launch * 0.2 + b.brake * 0.3
      pelY = 0.41 - b.brake * 0.03

      if (b.drifting) {
        // 漂移:深蹲壓車、外側腳外撐、內側腳跟微抬
        pelY -= 0.09
        torP += 0.12
        if (steer > 0.05) {
          this.sFootL.target.x += 0.06 // 右轉 → 左腳(外側)外撐
          this.sFootR.target.y += 0.03
        } else if (steer < -0.05) {
          this.sFootR.target.x -= 0.06
          this.sFootL.target.y += 0.03
        }
      }
      if (b.boostTimer > 0) {
        // 噴射:壓低成速度蹲姿
        pelY -= 0.045
        torP += 0.1
        headP += 0.05
      }
      if (b.airborne) {
        // 滯空:收腿蹲姿、身體前傾、腳尖下壓
        pelY -= 0.085
        torP += 0.22
        headP = 0.12
        bootP = 0.55
        this.sFootL.target.y += 0.17
        this.sFootR.target.y += 0.17
        this.sFootL.target.z -= 0.04
        this.sFootR.target.z -= 0.04
      }
      if (b.justLanded) {
        // 落水:向骨盆彈簧注入向下速度 → 膝蓋深壓緩衝再自然回彈
        this.sPelY.v -= b.landImpact * 1.6
      }
      // 把手隨轉向微轉(暗示把手轉動,手黏在把上)
      this.sHandL.target.z += steer * 0.05
      this.sHandR.target.z -= steer * 0.05
    }

    this.sPelX.target = pelX
    this.sPelY.target = pelY
    this.sPelZ.target = pelZ
    this.sTorP.target = torP
    this.sTorR.target = torR
    this.sTorY.target = torY
    this.sHeadY.target = headY
    this.sHeadP.target = headP
    this.sBootP.target = bootP
  }

  /** 推進所有彈簧(dt 大時自動分段,保持穩定) */
  stepSprings(dt: number): void {
    const n = dt > 1 / 45 ? Math.min(4, Math.ceil(dt * 60)) : 1
    const h = dt / n
    for (let k = 0; k < n; k++) {
      for (const s of this.springs) s.step(h)
      for (const s of this.springs3) s.step(h)
    }
  }

  /** 快進(截圖)後讓彈簧收斂到穩態,避免拍到未收斂的中間姿勢 */
  settle(): void {
    for (let k = 0; k < 48; k++) {
      for (const s of this.springs) s.step(1 / 30)
      for (const s of this.springs3) s.step(1 / 30)
    }
  }

  /** 把彈簧值寫進骨架(含手臂/腿 IK) */
  applyPose(): void {
    const pelvis = this.pelvis
    const roll = this.sTorR.x
    const yaw = this.sTorY.x

    // 骨盆:位移 + 部分跟隨傾身
    pelvis.position.set(this.sPelX.x, this.sPelY.x, this.sPelZ.x)
    pelvis.rotation.set(0, yaw * 0.35, roll * 0.4)
    // 軀幹:俯仰 + 傾身主體
    this.torso.rotation.set(this.sTorP.x, yaw * 0.65, roll * 0.6)
    // 頭:視線 + 反向滾轉(保持頭接近水平 → 生動)
    this.head.rotation.set(this.sHeadP.x, this.sHeadY.x, -roll * 0.55)

    const qP = pelvis.quaternion
    _qTA.multiplyQuaternions(qP, this.torso.quaternion)

    // ── 手臂 IK(肩 → 把手/拳頭目標)──
    _vShoulderBase.copy(TORSO_PIVOT).applyQuaternion(qP).add(pelvis.position)
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? 1 : -1
      _vJoint.set(SHOULDER_L.x * sign, SHOULDER_L.y, SHOULDER_L.z).applyQuaternion(_qTA).add(_vShoulderBase)
      _vPole.set(0.9 * sign, -0.15, -0.35)
      const hand = s === 0 ? this.sHandL.value : this.sHandR.value
      solveTwoBone(_vJoint, hand, UPPER_ARM, FOREARM, _vPole, _qU, _qL)
      _qInv.copy(_qTA).invert()
      this.shoulder[s].quaternion.multiplyQuaternions(_qInv, _qU)
      _qInv.copy(_qU).invert()
      this.elbow[s].quaternion.multiplyQuaternions(_qInv, _qL)
    }

    // ── 腿 IK(髖 → 腳踝目標;膝蓋朝前偏外)──
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? 1 : -1
      _vJoint.set(HIP_L.x * sign, HIP_L.y, HIP_L.z).applyQuaternion(qP).add(pelvis.position)
      _vPole.set(0.25 * sign, 0, 1)
      const foot = s === 0 ? this.sFootL.value : this.sFootR.value
      solveTwoBone(_vJoint, foot, THIGH, SHIN, _vPole, _qU, _qL)
      _qInv.copy(qP).invert()
      this.hip[s].quaternion.multiplyQuaternions(_qInv, _qU)
      _qInv.copy(_qU).invert()
      this.knee[s].quaternion.multiplyQuaternions(_qInv, _qL)
      // 靴子保持貼甲板(滯空時腳尖下壓)
      _eBoot.set(this.sBootP.x, 0.08 * sign, 0)
      _qBoot.setFromEuler(_eBoot)
      _qInv.copy(_qL).invert()
      this.ankle[s].quaternion.multiplyQuaternions(_qInv, _qBoot)
    }
  }
}

export class RiderManager {
  private ctx: GameContext
  private rigs: RiderRig[] = []
  private lastSim: number

  constructor(ctx: GameContext, boatRoots: THREE.Group[]) {
    this.ctx = ctx
    this.lastSim = ctx.simTime
    for (let i = 0; i < boatRoots.length; i++) {
      const anchor = boatRoots[i].getObjectByName('riderAnchor')
      const state = ctx.boats[i]
      if (!anchor || !state) continue
      this.rigs.push(new RiderRig(ctx, state, anchor))
    }
  }

  /** 重來一場:姿態直接吸附到起跑目標(與建構時同一條路徑,避免從舊姿態彈回) */
  reset(): void {
    this.lastSim = this.ctx.simTime
    for (const rig of this.rigs) {
      rig.computeTargets()
      rig.settle()
      rig.applyPose()
    }
  }

  update(dt: number): void {
    const sim = this.ctx.simTime
    const jump = sim - this.lastSim
    this.lastSim = sim
    const d = clamp(dt, 1 / 240, 1 / 20)
    for (const rig of this.rigs) {
      rig.computeTargets()
      // 截圖工具的決定性快進不會逐幀呼叫本系統 → 偵測時間跳躍後先收斂
      if (jump > 0.4) rig.settle()
      rig.stepSprings(d)
      rig.applyPose()
    }
  }
}
