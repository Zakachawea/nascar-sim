/**
 * Explosions and wreck smoke.
 *
 * Four layers, all procedural: an additive fireball that expands and dies fast,
 * tumbling debris under gravity, a smoke column that outlives both, and a point
 * light flash so the explosion actually illuminates the cars around it.
 *
 * Sprites carry their own cloned materials because opacity is a material
 * property in Three — that is the cost of per-particle fading. Bursts are
 * capped and fully disposed when they finish, so nothing accumulates over a
 * long race.
 */

import {
  AdditiveBlending,
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  PointLight,
  Sprite,
  SpriteMaterial,
  type Texture,
} from 'three';
import { clamp01, mulberry32, randRange } from '../core/math.ts';
import { glowTexture, smokeTexture } from './textures.ts';

interface Particle {
  sprite: Sprite;
  mat: SpriteMaterial;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  scale0: number;
  scale1: number;
  alpha: number;
}

interface Debris {
  mesh: Mesh;
  mat: MeshStandardMaterial;
  vx: number;
  vy: number;
  vz: number;
  spin: [number, number, number];
  age: number;
  life: number;
}

interface Burst {
  age: number;
  life: number;
  ground: number;
  fire: Particle[];
  smoke: Particle[];
  debris: Debris[];
  light: PointLight;
}

/** More than this on screen at once is a slideshow, not a spectacle. */
const MAX_BURSTS = 5;
const GRAVITY = 9.80665;

export class Effects {
  readonly group = new Group();
  private bursts: Burst[] = [];
  private glow: Texture;
  private smoke: Texture;
  private debrisGeo = new BoxGeometry(0.34, 0.16, 0.5);
  private rng = mulberry32(90210);
  /** Throttles the lingering smoke column so it does not emit per frame. */
  private smokeClock = new Map<string, number>();

  constructor() {
    this.glow = glowTexture();
    this.smoke = smokeTexture();
    this.group.frustumCulled = false;
  }

  private makeParticle(
    tex: Texture,
    colour: number,
    x: number,
    y: number,
    z: number,
    opts: {
      speed: number;
      rise: number;
      life: number;
      scale0: number;
      scale1: number;
      alpha: number;
      additive: boolean;
    },
  ): Particle {
    const r = this.rng;
    const mat = new SpriteMaterial({
      map: tex,
      color: colour,
      transparent: true,
      depthWrite: false,
      opacity: opts.alpha,
      blending: opts.additive ? AdditiveBlending : undefined,
    });
    const sprite = new Sprite(mat);
    sprite.position.set(x, y, z);
    sprite.scale.setScalar(opts.scale0);
    this.group.add(sprite);

    // Random direction on a hemisphere, biased upward.
    const a = r() * Math.PI * 2;
    const up = r();
    const flat = Math.sqrt(1 - up * up);
    return {
      sprite,
      mat,
      vx: Math.cos(a) * flat * opts.speed,
      vy: up * opts.speed + opts.rise,
      vz: Math.sin(a) * flat * opts.speed,
      age: 0,
      life: opts.life,
      scale0: opts.scale0,
      scale1: opts.scale1,
      alpha: opts.alpha,
    };
  }

  /** Blow a car up at this position. */
  explode(x: number, y: number, z: number, ground: number): void {
    if (this.bursts.length >= MAX_BURSTS) this.retire(this.bursts.shift()!);
    const r = this.rng;

    const fire: Particle[] = [];
    for (let i = 0; i < 14; i++) {
      const hot = i < 5;
      fire.push(
        this.makeParticle(
          this.glow,
          hot ? 0xfff0c0 : i < 10 ? 0xff9a2e : 0xe8451c,
          x + randRange(r, -0.7, 0.7),
          y + randRange(r, -0.3, 0.6),
          z + randRange(r, -0.7, 0.7),
          {
            speed: randRange(r, 2.5, 9),
            rise: randRange(r, 1.5, 4.5),
            life: hot ? randRange(r, 0.28, 0.45) : randRange(r, 0.5, 0.9),
            scale0: hot ? 2.2 : 1.4,
            scale1: hot ? 6.5 : 8.5,
            alpha: 1,
            additive: true,
          },
        ),
      );
    }

    const smoke: Particle[] = [];
    for (let i = 0; i < 18; i++) {
      smoke.push(
        this.makeParticle(
          this.smoke,
          i % 3 === 0 ? 0x2a2a2c : 0x16171a,
          x + randRange(r, -1, 1),
          y + randRange(r, 0, 1),
          z + randRange(r, -1, 1),
          {
            speed: randRange(r, 1, 4.5),
            rise: randRange(r, 1.2, 3.4),
            life: randRange(r, 2.2, 4.4),
            scale0: randRange(r, 1.6, 3),
            scale1: randRange(r, 9, 16),
            alpha: 0.78,
            additive: false,
          },
        ),
      );
    }

    const debris: Debris[] = [];
    for (let i = 0; i < 12; i++) {
      const mat = new MeshStandardMaterial({
        color: i % 3 === 0 ? 0x2b2d31 : 0x6b7078,
        roughness: 0.85,
        metalness: 0.5,
      });
      const mesh = new Mesh(this.debrisGeo, mat);
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      this.group.add(mesh);
      const a = r() * Math.PI * 2;
      const sp = randRange(r, 5, 17);
      debris.push({
        mesh,
        mat,
        vx: Math.cos(a) * sp,
        vy: randRange(r, 4, 13),
        vz: Math.sin(a) * sp,
        spin: [randRange(r, -14, 14), randRange(r, -14, 14), randRange(r, -14, 14)],
        age: 0,
        life: randRange(r, 2.4, 4),
      });
    }

    const light = new PointLight(0xffb257, 900, 90, 2);
    light.position.set(x, y + 1.4, z);
    this.group.add(light);

    this.bursts.push({ age: 0, life: 5, ground, fire, smoke, debris, light });
  }

  /**
   * Ongoing smoke from a wreck. Called every frame while a car is destroyed;
   * emits on its own schedule rather than per frame.
   */
  emitSmoke(id: string, x: number, y: number, z: number, dt: number): void {
    const next = (this.smokeClock.get(id) ?? 0) - dt;
    if (next > 0) {
      this.smokeClock.set(id, next);
      return;
    }
    this.smokeClock.set(id, 0.14);
    const r = this.rng;

    const smoke = this.makeParticle(
      this.smoke,
      0x1b1c1f,
      x + randRange(r, -0.4, 0.4),
      y + randRange(r, 0, 0.4),
      z + randRange(r, -0.4, 0.4),
      {
        speed: randRange(r, 0.3, 1.4),
        rise: randRange(r, 1.4, 2.6),
        life: randRange(r, 2.4, 4.2),
        scale0: randRange(r, 1, 1.8),
        scale1: randRange(r, 7, 12),
        alpha: 0.6,
        additive: false,
      },
    );
    // Ride along on the newest burst so it gets cleaned up with everything else.
    const host = this.bursts[this.bursts.length - 1];
    if (host) {
      host.smoke.push(smoke);
      host.life = Math.max(host.life, host.age + smoke.life + 0.2);
    } else {
      this.bursts.push({
        age: 0,
        life: smoke.life + 0.2,
        ground: y - 1,
        fire: [],
        smoke: [smoke],
        debris: [],
        light: new PointLight(0x000000, 0, 1),
      });
    }
  }

  private stepParticle(p: Particle, dt: number): boolean {
    p.age += dt;
    const t = p.age / p.life;
    if (t >= 1) return false;
    // Air drag, so particles slow as they expand.
    const drag = Math.exp(-1.7 * dt);
    p.vx *= drag;
    p.vz *= drag;
    p.vy = p.vy * drag + 0.6 * dt;
    p.sprite.position.x += p.vx * dt;
    p.sprite.position.y += p.vy * dt;
    p.sprite.position.z += p.vz * dt;
    p.sprite.scale.setScalar(p.scale0 + (p.scale1 - p.scale0) * Math.sqrt(t));
    // Hold briefly, then fade — an instant linear fade reads as a pop.
    p.mat.opacity = p.alpha * clamp01(1 - t * t);
    return true;
  }

  update(dt: number): void {
    const step = Math.min(dt, 0.05);
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const b = this.bursts[i];
      b.age += step;

      for (let k = b.fire.length - 1; k >= 0; k--) {
        if (!this.stepParticle(b.fire[k], step)) {
          this.group.remove(b.fire[k].sprite);
          b.fire[k].mat.dispose();
          b.fire.splice(k, 1);
        }
      }
      for (let k = b.smoke.length - 1; k >= 0; k--) {
        if (!this.stepParticle(b.smoke[k], step)) {
          this.group.remove(b.smoke[k].sprite);
          b.smoke[k].mat.dispose();
          b.smoke.splice(k, 1);
        }
      }
      for (let k = b.debris.length - 1; k >= 0; k--) {
        const d = b.debris[k];
        d.age += step;
        d.vy -= GRAVITY * step;
        d.mesh.position.x += d.vx * step;
        d.mesh.position.y += d.vy * step;
        d.mesh.position.z += d.vz * step;
        if (d.mesh.position.y < b.ground + 0.08) {
          // Bounce, losing most of the energy, then skitter to a stop.
          d.mesh.position.y = b.ground + 0.08;
          d.vy = Math.abs(d.vy) * 0.32;
          d.vx *= 0.6;
          d.vz *= 0.6;
          d.spin[0] *= 0.5;
          d.spin[2] *= 0.5;
        }
        d.mesh.rotation.x += d.spin[0] * step;
        d.mesh.rotation.y += d.spin[1] * step;
        d.mesh.rotation.z += d.spin[2] * step;
        if (d.age > d.life) {
          this.group.remove(d.mesh);
          d.mat.dispose();
          b.debris.splice(k, 1);
        }
      }

      // The flash is brief and violent.
      b.light.intensity = 900 * Math.max(0, 1 - b.age / 0.42) ** 2;

      if (b.age > b.life && b.fire.length === 0 && b.smoke.length === 0 && b.debris.length === 0) {
        this.retire(b);
        this.bursts.splice(i, 1);
      }
    }
  }

  private retire(b: Burst): void {
    for (const p of b.fire) {
      this.group.remove(p.sprite);
      p.mat.dispose();
    }
    for (const p of b.smoke) {
      this.group.remove(p.sprite);
      p.mat.dispose();
    }
    for (const d of b.debris) {
      this.group.remove(d.mesh);
      d.mat.dispose();
    }
    this.group.remove(b.light);
  }

  /** Drop everything — called when a session ends. */
  clear(): void {
    for (const b of this.bursts) this.retire(b);
    this.bursts.length = 0;
    this.smokeClock.clear();
  }

  dispose(): void {
    this.clear();
    this.glow.dispose();
    this.smoke.dispose();
    this.debrisGeo.dispose();
  }
}
