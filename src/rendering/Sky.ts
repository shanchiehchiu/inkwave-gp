import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from './ToonMaterial'
import type { GameContext } from '../core/Context'

/**
 * 【暫時版】天空 —— 漸層穹頂 + 圖形化太陽。
 * 完整版(渲染子系統)契約相同,將加入:賽璐璐雲(硬邊緣、飄移)、
 * 太陽的圖形化光暈、地平線大氣帶。
 */
export class Sky {
  readonly root = new THREE.Group()
  private ctx: GameContext

  constructor(ctx: GameContext) {
    this.ctx = ctx
    const geo = new THREE.SphereGeometry(1400, 32, 24)
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uZenith: { value: new THREE.Color(PALETTE.skyZenith) },
        uHorizon: { value: new THREE.Color(PALETTE.skyHorizon) },
        uSunCore: { value: new THREE.Color(PALETTE.sunCore) },
        uSunGlow: { value: new THREE.Color(PALETTE.sunGlow) },
        uSunDir: TOON_GLOBALS.uSunDir,
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          // 天空跟著相機平移(不旋轉),永遠包住視點
          vec4 mv = viewMatrix * vec4(position + cameraPosition, 1.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uZenith;
        uniform vec3 uHorizon;
        uniform vec3 uSunCore;
        uniform vec3 uSunGlow;
        uniform vec3 uSunDir;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);
          // 三段式硬邊漸層:地平線帶 → 中天 → 天頂
          float b1 = smoothstep(0.02, 0.05, h);
          float b2 = smoothstep(0.18, 0.34, h);
          vec3 col = mix(uHorizon, mix(mix(uHorizon, uZenith, 0.55), uZenith, b2), b1);
          // 圖形化太陽:硬圓盤 + 一圈光環
          float sunDot = dot(d, normalize(uSunDir));
          float disc = smoothstep(0.9993, 0.9995, sunDot);
          float halo = smoothstep(0.996, 0.9993, sunDot) * 0.55;
          col = mix(col, uSunGlow, halo);
          col = mix(col, uSunCore, disc);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.frustumCulled = false
    mesh.renderOrder = -100
    this.root.add(mesh)
  }

  update(_dt: number): void {
    void this.ctx
  }
}
