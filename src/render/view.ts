/**
 * Renderer, cameras and post-processing.
 *
 * ACES tone mapping over physically-lit PBR materials, a shadow frustum that
 * tracks the player rather than trying to cover the whole circuit, and a post
 * chain whose speed-driven radial blur is wired to actual road speed. The
 * camera's up vector rolls with the banking, which is most of why a 31-degree
 * corner reads as steep instead of flat.
 */

import {
  ACESFilmicToneMapping,
  Color,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  PCFShadowMap,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

import { clamp, clamp01, damp, lerp } from '../core/math.ts';
import type { Car } from '../sim/vehicle.ts';
import type { Track, TrackSpec } from '../sim/track.ts';
import { QUALITY_PRESETS, ambientFor, buildWorld, sunDirection, type BuiltWorld } from './world.ts';

export type CameraMode = 'chase' | 'bumper' | 'cockpit' | 'tv';
export const CAMERA_MODES: CameraMode[] = ['chase', 'bumper', 'cockpit', 'tv'];
export type QualityName = 'low' | 'medium' | 'high' | 'ultra';

/** Screen-space finish: speed blur, chromatic fringing, vignette, grain. */
const FinishShader = {
  uniforms: {
    tDiffuse: { value: null as unknown },
    uSpeed: { value: 0 },
    uTime: { value: 0 },
    uShake: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uSpeed;
    uniform float uTime;
    uniform float uShake;
    varying vec2 vUv;

    void main() {
      vec2 center = vec2(0.5);
      vec2 dir = vUv - center;
      float dist = length(dir);
      float edge = smoothstep(0.12, 0.72, dist);

      // Radial blur, weighted to the edges so the middle of the screen stays
      // readable at 300 km/h.
      float amount = uSpeed * 0.055 * edge;
      vec3 col = vec3(0.0);
      float total = 0.0;
      for (int i = 0; i < 6; i++) {
        float t = float(i) / 5.0;
        vec2 suv = center + dir * (1.0 - amount * t);
        float w = 1.0 - t * 0.55;
        col += texture2D(tDiffuse, suv).rgb * w;
        total += w;
      }
      col /= total;

      // Chromatic fringing, again only toward the edges.
      float ca = (0.0009 + uSpeed * 0.0022) * edge;
      col.r = texture2D(tDiffuse, center + dir * (1.0 + ca)).r;
      col.b = texture2D(tDiffuse, center + dir * (1.0 - ca)).b;

      // Vignette.
      col *= 1.0 - dist * dist * 0.55;

      // A whisper of grain keeps flat sky from banding.
      float g = fract(sin(dot(vUv * (1.0 + uTime * 0.001), vec2(12.9898, 78.233))) * 43758.5453);
      col += (g - 0.5) * (0.015 + uShake * 0.03);

      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

const UP = new Vector3(0, 1, 0);
const tmpQ = new Quaternion();
const tmpV = new Vector3();
const tmpV2 = new Vector3();

export class GameView {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  private composer: EffectComposer;
  private finish: ShaderPass;
  private bloom: UnrealBloomPass;
  private sun: DirectionalLight;
  private hemi: HemisphereLight;
  private world: BuiltWorld | null = null;
  readonly carRoot = new Group();

  private camPos = new Vector3();
  private camLook = new Vector3();
  private camUp = new Vector3(0, 1, 0);
  /** Reused so the per-frame ground lookup allocates nothing. */
  private camProj = { s: 0, t: 0, index: 0 };
  private camHint = -1;
  private shake = 0;
  private tvIndex = -1;
  private tvPos = new Vector3();
  private initialised = false;

  mode: CameraMode = 'chase';
  quality: QualityName = 'high';
  usePost = true;

  constructor(container: HTMLElement) {
    this.renderer = new WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    // PCFSoft was deprecated in three 0.185 and silently falls back to PCF.
    this.renderer.shadowMap.type = PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    this.camera = new PerspectiveCamera(64, container.clientWidth / container.clientHeight, 0.35, 9000);
    this.scene.add(this.carRoot);

    this.sun = new DirectionalLight(0xfff2dd, 3.1);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 260;
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 0.04;
    const cam = this.sun.shadow.camera;
    cam.left = -55;
    cam.right = 55;
    cam.top = 55;
    cam.bottom = -55;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    this.hemi = new HemisphereLight(0x9fc4e8, 0x4b5a35, 1.4);
    this.scene.add(this.hemi);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(
      new Vector2(container.clientWidth, container.clientHeight),
      0.42,
      0.72,
      0.86,
    );
    this.composer.addPass(this.bloom);
    this.finish = new ShaderPass(FinishShader);
    this.composer.addPass(this.finish);
    this.composer.addPass(new OutputPass());

    this.applyQuality(this.quality);
  }

  applyQuality(q: QualityName): void {
    this.quality = q;
    const dpr = window.devicePixelRatio || 1;
    const cap = q === 'ultra' ? 2 : q === 'high' ? 1.65 : q === 'medium' ? 1.25 : 1;
    this.renderer.setPixelRatio(Math.min(dpr, cap));
    this.renderer.shadowMap.enabled = q !== 'low';
    this.sun.castShadow = q !== 'low';
    this.sun.shadow.mapSize.set(q === 'ultra' ? 3072 : q === 'high' ? 2048 : 1024, q === 'ultra' ? 3072 : q === 'high' ? 2048 : 1024);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
    this.bloom.enabled = q !== 'low';
    this.usePost = q !== 'low';
    this.resize();
  }

  /** Swap in a new circuit, disposing whatever was there before. */
  loadTrack(track: Track, spec: TrackSpec): void {
    if (this.world) {
      this.scene.remove(this.world.group);
      this.scene.remove(this.world.sky);
      this.world.dispose();
    }
    this.world = buildWorld(track, spec, QUALITY_PRESETS[this.quality]);
    this.scene.add(this.world.group);
    this.scene.add(this.world.sky);

    const [sx, sy, sz] = sunDirection(spec);
    this.sun.position.set(sx * 180, sy * 180 + 40, sz * 180);
    const amb = ambientFor(spec);
    this.hemi.color = new Color(amb.sky);
    this.hemi.groundColor = new Color(amb.ground);
    this.hemi.intensity = amb.intensity;
    this.sun.intensity = lerp(1.6, 3.4, clamp01(spec.mood.sunElevation / 55));

    const fogColor = new Color(spec.mood.sky).lerp(new Color(0xffffff), 0.15);
    this.scene.fog = new Fog(fogColor.getHex(), 320, 3400);
    this.initialised = false;
    this.camHint = -1;
  }

  resize(): void {
    const el = this.renderer.domElement.parentElement;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.bloom.setSize(w, h);
  }

  cycleCamera(): CameraMode {
    const i = CAMERA_MODES.indexOf(this.mode);
    this.mode = CAMERA_MODES[(i + 1) % CAMERA_MODES.length];
    this.initialised = false;
    // The ground lookup searches near its previous result; after a jump cut
    // that hint is meaningless, so force a full scan next frame.
    this.camHint = -1;
    return this.mode;
  }

  /** Local-space camera offset for each view, in the car's own axes. */
  private offsetFor(mode: CameraMode): Vector3 {
    switch (mode) {
      case 'bumper':
        return tmpV.set(2.35, 0.62, 0);
      case 'cockpit':
        return tmpV.set(-0.15, 1.16, 0.34);
      case 'chase':
      default:
        return tmpV.set(-8.6, 3.05, 0);
    }
  }

  private updateCamera(car: Car, track: Track, dt: number, simTime: number): void {
    const speed = car.speed;
    tmpQ.setFromAxisAngle(UP, -car.yaw);

    if (this.mode === 'tv') {
      // Trackside cameras, switched as the car passes each one.
      const spacing = Math.max(180, track.length / 10);
      const idx = Math.floor(car.s / spacing);
      if (idx !== this.tvIndex) {
        this.tvIndex = idx;
        const camS = track.wrapS((idx + 0.62) * spacing);
        const p = track.position(camS, track.outerWall - 26);
        this.tvPos.set(p.x, p.y + 13, p.z);
      }
      this.camPos.copy(this.tvPos);
      this.camLook.lerp(tmpV2.set(car.x, car.y + 0.8, car.z), 1 - Math.exp(-9 * dt));
      this.camUp.lerp(UP, 1 - Math.exp(-6 * dt));
      this.camera.fov = clamp(30 - speed * 0.05, 16, 30);
    } else {
      const off = this.offsetFor(this.mode).applyQuaternion(tmpQ);
      // Bank the offset so the chase camera sits over the banked surface.
      const bankQ = new Quaternion().setFromAxisAngle(
        tmpV2.set(Math.cos(car.yaw), 0, Math.sin(car.yaw)),
        car.bodyBank,
      );
      off.applyQuaternion(bankQ);

      const desired = tmpV2.set(car.x + off.x, car.y + off.y, car.z + off.z);
      if (!this.initialised) {
        this.camPos.copy(desired);
        this.initialised = true;
      }
      // The chase camera lags; the fixed ones are rigid to the car.
      const rate = this.mode === 'chase' ? 11 : 60;
      this.camPos.x = damp(this.camPos.x, desired.x, rate, dt);
      this.camPos.y = damp(this.camPos.y, desired.y, rate, dt);
      this.camPos.z = damp(this.camPos.z, desired.z, rate, dt);

      const ahead = this.mode === 'chase' ? 13 : 26;
      const look = tmpV
        .set(ahead, this.mode === 'chase' ? 1.1 : 0.55, 0)
        .applyQuaternion(tmpQ)
        .add(tmpV2.set(car.x, car.y, car.z));
      this.camLook.lerp(look, 1 - Math.exp(-(this.mode === 'chase' ? 14 : 40) * dt));

      // Roll the horizon with the banking — this is what sells the steepness.
      const rollAmount = this.mode === 'chase' ? 0.55 : 1;
      const upTarget = tmpV
        .set(0, 1, 0)
        .applyAxisAngle(
          tmpV2.set(Math.cos(car.yaw), 0, Math.sin(car.yaw)),
          (car.bodyBank + car.roll) * rollAmount,
        );
      this.camUp.lerp(upTarget, 1 - Math.exp(-7 * dt));

      this.camera.fov = clamp(62 + speed * 0.22, 62, 88);
    }

    // Shake from real chassis loads plus any impact that just happened.
    const load = Math.hypot(car.accelLong, car.accelLat) / 9.80665;
    const target = clamp01(load * 0.09 + car.slipNoise * 0.25 + car.lastImpact * 1.5 + speed * 0.0016);
    this.shake = damp(this.shake, target, 8, dt);
    const amp = this.shake * (this.mode === 'cockpit' || this.mode === 'bumper' ? 0.055 : 0.03);
    this.camPos.x += Math.sin(simTime * 47.3) * amp;
    this.camPos.y += Math.sin(simTime * 61.7) * amp;
    this.camPos.z += Math.cos(simTime * 53.1) * amp;

    // Never let the camera sink through the road.
    //
    // Three separate things push it under: the chase offset is rotated by the
    // bank angle, so on 31 degrees it swings well below horizontal; the
    // positional damping lags behind a car climbing the banking; and the shake
    // adds a few more centimetres. Clamping against the surface height at the
    // camera's own (s, t) handles all of them at once, and works just as well
    // out in the infield as it does on the banking.
    track.project(this.camPos.x, this.camPos.z, this.camHint, this.camProj);
    this.camHint = this.camProj.index;
    const rideHeight = this.mode === 'cockpit' || this.mode === 'bumper' ? 0.28 : 1.15;
    const floor = track.surfaceHeight(this.camProj.s, this.camProj.t) + rideHeight;
    if (this.camPos.y < floor) this.camPos.y = floor;

    this.camera.up.copy(this.camUp);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.camera.updateProjectionMatrix();

    // Keep the shadow frustum tight around the player, and the sky centred.
    this.sun.target.position.set(car.x, car.y, car.z);
    const [sx, sy, sz] = [this.sun.position.x, this.sun.position.y, this.sun.position.z];
    const len = Math.hypot(sx, sy, sz) || 1;
    this.sun.position.set(
      car.x + (sx / len) * 150,
      car.y + (sy / len) * 150,
      car.z + (sz / len) * 150,
    );
    if (this.world) this.world.sky.position.set(car.x, 0, car.z);
  }

  render(car: Car, track: Track, dt: number, simTime: number): void {
    this.updateCamera(car, track, dt, simTime);
    this.finish.uniforms.uSpeed.value = clamp01((car.speed - 12) / 78);
    this.finish.uniforms.uTime.value = simTime;
    this.finish.uniforms.uShake.value = this.shake;
    if (this.usePost) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.world?.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
