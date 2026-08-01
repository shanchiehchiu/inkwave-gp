import * as THREE from 'three'
import { oceanGLSL } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from '../rendering/ToonMaterial'
import type { GameContext } from '../core/Context'

/**
 * 【暫時版】海面 —— 驗證 Gerstner GLSL 同源產生與基本分帶配色。
 * 完整版(水面子系統)將以本 API 為契約重寫:
 *   - 環形重心網格(近密遠疏)+ 無縫跟隨相機
 *   - 波峰泡沫、船體泡沫環、尾流緞帶、水花粒子
 *   - 量化 sparkle 高光
 * API 契約:constructor(ctx) / update(dt) / root 加進場景
 */
export class Ocean {
  readonly root = new THREE.Group()
  private mat: THREE.ShaderMaterial
  private mesh: THREE.Mesh
  private ctx: GameContext

  constructor(ctx: GameContext) {
    this.ctx = ctx
    const size = 900
    const seg = 340
    const geo = new THREE.PlaneGeometry(size, size, seg, seg)
    geo.rotateX(-Math.PI / 2)

    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uDeep: { value: new THREE.Color(PALETTE.waterDeep) },
        uMid: { value: new THREE.Color(PALETTE.waterMid) },
        uCrest: { value: new THREE.Color(PALETTE.waterCrest) },
        uFoam: { value: new THREE.Color(PALETTE.foam) },
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uFogNear: TOON_GLOBALS.uFogNear,
        uFogFar: TOON_GLOBALS.uFogFar,
        uSunDir: TOON_GLOBALS.uSunDir,
      },
      vertexShader: /* glsl */ `
        ${oceanGLSL()}
        uniform float uTime;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vHeight;
        void main() {
          vec3 wp = (modelMatrix * vec4(position, 1.0)).xyz;
          vec3 d = gerstnerDisplace(wp.xz, uTime);
          wp += d;
          vHeight = d.y;
          vNormal = gerstnerNormal(wp.xz - d.xz, uTime);
          vWorldPos = wp;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uDeep;
        uniform vec3 uMid;
        uniform vec3 uCrest;
        uniform vec3 uFoam;
        uniform vec3 uHazeColor;
        uniform vec3 uSunDir;
        uniform float uFogNear;
        uniform float uFogFar;
        varying vec3 vWorldPos;
        varying vec3 vNormal;
        varying float vHeight;
        void main() {
          // 依波高分帶:硬邊界
          float w = fwidth(vHeight) * 1.5 + 1e-4;
          float b1 = smoothstep(0.35 - w, 0.35 + w, vHeight);
          float b2 = smoothstep(-0.45 - w, -0.45 + w, vHeight);
          vec3 col = mix(uDeep, mix(uMid, uCrest, b1), b2);
          // 波峰白沫閾值(暫時版:純高度觸發)
          float foamB = smoothstep(1.05 - w, 1.05 + w, vHeight);
          col = mix(col, uFoam, foamB);
          float dist = distance(cameraPosition, vWorldPos);
          col = mix(col, uHazeColor, smoothstep(uFogNear, uFogFar, dist));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    })
    this.mesh = new THREE.Mesh(geo, this.mat)
    this.mesh.frustumCulled = false
    this.root.add(this.mesh)
  }

  update(_dt: number): void {
    this.mat.uniforms.uTime.value = this.ctx.simTime
    // 跟隨相機(以網格單位對齊,避免頂點取樣點游移)
    const cell = 900 / 340
    this.mesh.position.x = Math.round(this.ctx.camera.position.x / cell) * cell
    this.mesh.position.z = Math.round(this.ctx.camera.position.z / cell) * cell
  }
}
