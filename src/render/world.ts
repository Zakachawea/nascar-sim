/**
 * World geometry.
 *
 * The whole circuit is generated from the same (s, t) track model the physics
 * uses, so what you see is exactly what you drive on — the banking under the
 * car and the banking on screen are the same numbers. Grandstands are placed by
 * looking for the straights rather than being positioned by hand, which means a
 * new track needs no art pass at all.
 */

import {
  AdditiveBlending,
  BackSide,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  ShaderMaterial,
  SphereGeometry,
  type Texture,
} from 'three';
import { DEG, clamp, mod } from '../core/math.ts';
import type { Track, TrackSpec } from '../sim/track.ts';
import {
  asphaltNormal,
  asphaltTexture,
  billboardTexture,
  checkerTexture,
  concreteTexture,
  crowdTexture,
  fenceTexture,
  grassTexture,
  wallTexture,
} from './textures.ts';

export interface WorldQuality {
  /** Vertices across the racing surface. */
  surfaceCols: number;
  crowdDensity: number;
  grandstands: boolean;
  lightTowers: boolean;
  billboards: boolean;
  fence: boolean;
}

export const QUALITY_PRESETS: Record<string, WorldQuality> = {
  low: { surfaceCols: 4, crowdDensity: 0.4, grandstands: true, lightTowers: false, billboards: false, fence: false },
  medium: { surfaceCols: 6, crowdDensity: 0.7, grandstands: true, lightTowers: true, billboards: true, fence: true },
  high: { surfaceCols: 8, crowdDensity: 1, grandstands: true, lightTowers: true, billboards: true, fence: true },
  ultra: { surfaceCols: 12, crowdDensity: 1.3, grandstands: true, lightTowers: true, billboards: true, fence: true },
};

/**
 * Sweep a quad strip along the track between two lateral offsets.
 *
 * `heightA`/`heightB` are measured above the banked road surface, so a wall
 * built this way leans with the banking exactly as a real one does.
 */
function sweep(
  track: Track,
  tA: number,
  heightA: number,
  tB: number,
  heightB: number,
  cols: number,
  repeatU: number,
  repeatV: number,
  sFrom = 0,
  sTo = -1,
): BufferGeometry {
  const full = sTo < 0;
  const start = full ? 0 : sFrom;
  const span = full ? track.length : mod(sTo - sFrom, track.length);
  const rows = full ? track.n : Math.max(2, Math.round(span / track.ds));
  const rowCount = rows + 1;
  const colCount = cols + 1;

  const positions = new Float32Array(rowCount * colCount * 3);
  const uvs = new Float32Array(rowCount * colCount * 2);
  const index: number[] = [];

  let p = 0;
  let q = 0;
  for (let i = 0; i < rowCount; i++) {
    const along = (i / rows) * span;
    const s = track.wrapS(start + along);
    const th = track.headingAt(s);
    const nx = -Math.sin(th);
    const nz = Math.cos(th);
    const c = track.centre(s);
    for (let j = 0; j < colCount; j++) {
      const f = j / cols;
      const t = tA + (tB - tA) * f;
      const h = heightA + (heightB - heightA) * f;
      positions[p++] = c.x + nx * t;
      positions[p++] = track.surfaceHeight(s, t) + h;
      positions[p++] = c.z + nz * t;
      uvs[q++] = f * repeatU;
      uvs[q++] = (along / track.length) * repeatV;
    }
  }

  // Winding matters here. Rows advance along the tangent T and columns advance
  // along the normal N, and T x N points *down* — so the obvious winding gives
  // every horizontal surface a downward normal and the road is backface-culled
  // into invisibility. Wound this way the road faces the sky.
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      const a = i * colCount + j;
      const b = a + 1;
      const c2 = a + colCount;
      const d = c2 + 1;
      index.push(a, b, c2, b, d, c2);
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(positions, 3));
  geo.setAttribute('uv', new BufferAttribute(uvs, 2));
  geo.setIndex(index);
  geo.computeVertexNormals();
  return geo;
}

/** Contiguous stretches of low curvature — in other words, the straights. */
function findStraights(track: Track, minLength = 120): [number, number][] {
  const runs: [number, number][] = [];
  const threshold = 1 / 900;
  let startIdx = -1;
  // Go around twice so a straight spanning the start/finish line is found once.
  for (let k = 0; k < track.n * 2; k++) {
    const i = mod(k, track.n);
    const straight = Math.abs(track.curvature[i]) < threshold;
    if (straight && startIdx < 0) startIdx = k;
    if ((!straight || k === track.n * 2 - 1) && startIdx >= 0) {
      const len = (k - startIdx) * track.ds;
      if (len >= minLength && runs.length < 4) {
        runs.push([mod(startIdx, track.n) * track.ds, len]);
      }
      startIdx = -1;
    }
    if (runs.length && k > track.n && runs.length >= 2) break;
  }
  return runs;
}

function meshOf(geo: BufferGeometry, mat: MeshStandardMaterial | MeshBasicMaterial): Mesh {
  const m = new Mesh(geo, mat);
  m.matrixAutoUpdate = false;
  m.updateMatrix();
  return m;
}

export interface BuiltWorld {
  group: Group;
  sky: Mesh;
  /** Materials that need disposing when the track changes. */
  dispose: () => void;
}

export function buildWorld(track: Track, spec: TrackSpec, quality: WorldQuality): BuiltWorld {
  const group = new Group();
  const textures: Texture[] = [];
  const materials: (MeshStandardMaterial | MeshBasicMaterial | ShaderMaterial)[] = [];

  const keepTex = <T extends Texture>(t: T): T => {
    textures.push(t);
    return t;
  };
  const keepMat = <T extends MeshStandardMaterial | MeshBasicMaterial | ShaderMaterial>(m: T): T => {
    materials.push(m);
    return m;
  };

  const hw = track.halfWidth;
  const apronEdge = hw + track.apron;
  const outer = track.outerWall;
  const vRepeat = track.length / 14;

  // --- racing surface -----------------------------------------------------
  const asphaltMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(asphaltTexture(spec.mood.asphalt)),
      normalMap: keepTex(asphaltNormal()),
      roughness: 0.93,
      metalness: 0.02,
    }),
  );
  asphaltMat.map!.repeat.set(1, vRepeat);
  const surface = meshOf(
    sweep(track, outer, 0.0, apronEdge, 0.0, quality.surfaceCols + 4, 1, vRepeat),
    asphaltMat,
  );
  surface.receiveShadow = true;
  group.add(surface);

  // --- infield and outfield ground ---------------------------------------
  const grassMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(grassTexture(spec.mood.ground)),
      roughness: 1,
      metalness: 0,
    }),
  );
  grassMat.map!.repeat.set(6, track.length / 22);

  const infield = meshOf(
    sweep(track, apronEdge, -0.12, track.innerWall + 30, -0.12, 4, 6, track.length / 22),
    grassMat,
  );
  infield.receiveShadow = true;
  group.add(infield);

  const outfield = meshOf(
    sweep(track, outer - 0.4, -0.12, outer - 120, -0.12, 4, 6, track.length / 22),
    grassMat,
  );
  group.add(outfield);

  // --- start/finish line --------------------------------------------------
  const checkerMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(checkerTexture()),
      roughness: 0.8,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }),
  );
  checkerMat.map!.repeat.set(10, 1);
  const line = meshOf(
    sweep(track, -hw, 0.012, hw, 0.012, 8, 10, 1, track.wrapS(-1.2), track.wrapS(1.2)),
    checkerMat,
  );
  group.add(line);

  // --- outside wall and catchfence ---------------------------------------
  const wallMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(wallTexture()),
      roughness: 0.7,
      metalness: 0.05,
      side: DoubleSide,
    }),
  );
  wallMat.map!.repeat.set(track.length / 26, 1);
  const wall = meshOf(sweep(track, outer, 0, outer, 1.15, 1, 1, track.length / 26), wallMat);
  wall.castShadow = true;
  group.add(wall);

  if (quality.fence) {
    const fenceMat = keepMat(
      new MeshStandardMaterial({
        map: keepTex(fenceTexture()),
        transparent: true,
        alphaTest: 0.02,
        opacity: 0.65,
        roughness: 0.6,
        metalness: 0.4,
        side: DoubleSide,
        depthWrite: false,
      }),
    );
    fenceMat.map!.repeat.set(track.length / 4, 3);
    const fence = meshOf(sweep(track, outer, 1.15, outer, 5.6, 1, 1, track.length / 4), fenceMat);
    group.add(fence);
  }

  // --- inner pit wall -----------------------------------------------------
  const concreteMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(concreteTexture()),
      roughness: 0.9,
      metalness: 0.02,
      side: DoubleSide,
    }),
  );
  concreteMat.map!.repeat.set(track.length / 18, 1);

  // --- pit road -----------------------------------------------------------
  const pitMat = keepMat(
    new MeshStandardMaterial({
      map: keepTex(concreteTexture()),
      roughness: 0.86,
      metalness: 0.02,
    }),
  );
  pitMat.map!.repeat.set(3, 40);
  const pitLane = meshOf(
    sweep(
      track,
      track.pitLaneT - 4.2,
      0.02,
      track.pitBoxT + 4.2,
      0.02,
      3,
      3,
      40,
      track.pitStart,
      track.pitEnd,
    ),
    pitMat,
  );
  group.add(pitLane);

  const pitWall = meshOf(
    sweep(
      track,
      track.pitLaneT - 4.6,
      0,
      track.pitLaneT - 4.6,
      1.0,
      1,
      1,
      track.length / 22,
      track.pitStart,
      track.pitEnd,
    ),
    concreteMat,
  );
  group.add(pitWall);

  // --- grandstands --------------------------------------------------------
  if (quality.grandstands) {
    const crowdMat = keepMat(
      new MeshStandardMaterial({
        map: keepTex(crowdTexture(quality.crowdDensity)),
        roughness: 1,
        metalness: 0,
        side: DoubleSide,
      }),
    );
    const roofMat = keepMat(
      new MeshStandardMaterial({ color: 0x2b3038, roughness: 0.7, metalness: 0.5, side: DoubleSide }),
    );

    for (const [s0, len] of findStraights(track)) {
      const s1 = track.wrapS(s0 + len);
      const uRep = Math.max(2, Math.round(len / 26));
      const vRep = 1;
      // Front barrier, then the raked seating, then a roof over the back.
      group.add(
        meshOf(sweep(track, outer - 6, 0, outer - 8, 2.6, 1, 1, uRep, s0, s1), concreteMat),
      );
      const seating = sweep(track, outer - 8, 2.6, outer - 30, 20, 3, vRep, uRep, s0, s1);
      group.add(meshOf(seating, crowdMat));
      group.add(
        meshOf(sweep(track, outer - 30, 20.4, outer - 38, 22, 1, 1, uRep, s0, s1), roofMat),
      );
      group.add(
        meshOf(sweep(track, outer - 30, 20, outer - 30, 26, 1, 1, uRep, s0, s1), roofMat),
      );
    }
  }

  // --- billboards ---------------------------------------------------------
  if (quality.billboards) {
    let bi = 0;
    for (let s = 0; s < track.length; s += 165) {
      const t = apronEdge + 16;
      const p = track.position(s, t);
      const mat = keepMat(
        new MeshStandardMaterial({
          map: keepTex(billboardTexture(bi)),
          roughness: 0.8,
          side: DoubleSide,
        }),
      );
      const board = new Mesh(new PlaneGeometry(22, 5.5), mat);
      board.position.set(p.x, p.y + 4.4, p.z);
      board.rotation.y = -track.headingAt(s) + Math.PI / 2;
      group.add(board);

      const legMat = keepMat(new MeshStandardMaterial({ color: 0x3a3f47, roughness: 0.8 }));
      const legs = new Mesh(new BoxGeometry(0.5, 4.4, 0.5), legMat);
      legs.position.set(p.x, p.y + 2.2, p.z);
      group.add(legs);
      bi++;
    }
  }

  // --- light towers -------------------------------------------------------
  if (quality.lightTowers) {
    const poleMat = keepMat(new MeshStandardMaterial({ color: 0x4a5058, roughness: 0.6, metalness: 0.7 }));
    const lampMat = keepMat(
      new MeshBasicMaterial({ color: 0xfff3d0, blending: AdditiveBlending, transparent: true, opacity: 0.9 }),
    );
    const count = 8;
    for (let i = 0; i < count; i++) {
      const s = (i / count) * track.length;
      const p = track.position(s, outer - 46);
      const pole = new Mesh(new BoxGeometry(1.1, 34, 1.1), poleMat);
      pole.position.set(p.x, p.y + 17, p.z);
      group.add(pole);
      const head = new Mesh(new BoxGeometry(9, 2.4, 1.2), lampMat);
      head.position.set(p.x, p.y + 34.5, p.z);
      head.rotation.y = -track.headingAt(s) + Math.PI / 2;
      group.add(head);
    }
  }

  // --- infield garages ----------------------------------------------------
  const garageMat = keepMat(new MeshStandardMaterial({ color: 0xd8dbdf, roughness: 0.85 }));
  const garageRoof = keepMat(new MeshStandardMaterial({ color: 0x8f959d, roughness: 0.7, metalness: 0.3 }));
  for (let i = 0; i < 8; i++) {
    const s = track.wrapS(track.pitStart + 40 + i * 22);
    const p = track.position(s, track.pitBoxT + 26);
    const g = new Mesh(new BoxGeometry(18, 6, 12), garageMat);
    g.position.set(p.x, p.y + 3, p.z);
    g.rotation.y = -track.headingAt(s) + Math.PI / 2;
    g.castShadow = true;
    group.add(g);
    const r = new Mesh(new BoxGeometry(19, 0.5, 13), garageRoof);
    r.position.set(p.x, p.y + 6.3, p.z);
    r.rotation.y = g.rotation.y;
    group.add(r);
  }

  // --- sky ----------------------------------------------------------------
  const sky = buildSky(spec);
  materials.push(sky.material as ShaderMaterial);

  const dispose = () => {
    for (const t of textures) t.dispose();
    for (const m of materials) m.dispose();
    group.traverse((o) => {
      if (o instanceof Mesh) o.geometry.dispose();
    });
    sky.geometry.dispose();
  };

  return { group, sky, dispose };
}

/**
 * Gradient sky with a sun disc and horizon haze. Cheaper than a physical sky
 * model and easier to art-direct per venue — the twilight short track and the
 * midday superspeedway are the same shader with different numbers.
 */
export function buildSky(spec: TrackSpec): Mesh {
  const el = spec.mood.sunElevation * DEG;
  const az = spec.mood.sunAzimuth * DEG;
  const sun = new Color().setHSL(0.1, 0.6, 0.5);
  const top = new Color(spec.mood.sky).multiplyScalar(0.72);
  const horizon = new Color(spec.mood.sky).lerp(new Color(0xffd9a8), 0.55);

  const material = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uTop: { value: top },
      uHorizon: { value: horizon },
      uSunColor: { value: sun },
      uSunDir: {
        value: [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)],
      },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uTop;
      uniform vec3 uHorizon;
      uniform vec3 uSunColor;
      uniform vec3 uSunDir;
      varying vec3 vDir;

      void main() {
        vec3 dir = normalize(vDir);
        float h = clamp(dir.y, -1.0, 1.0);
        // Tight near the horizon, broad overhead.
        float t = pow(clamp(h, 0.0, 1.0), 0.42);
        vec3 col = mix(uHorizon, uTop, t);

        // Ground haze below the horizon so the dome never shows a hard seam.
        col = mix(col * 0.55, col, smoothstep(-0.25, 0.02, h));

        float sd = max(dot(dir, normalize(uSunDir)), 0.0);
        col += uSunColor * pow(sd, 900.0) * 6.0;      // disc
        col += uSunColor * pow(sd, 12.0) * 0.30;      // bloom around it
        col += uSunColor * pow(sd, 3.0) * 0.06;       // wide scatter

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new Mesh(new SphereGeometry(6000, 32, 20), material);
  mesh.frustumCulled = false;
  return mesh;
}

/** Direction of the sun for this venue, as a unit vector. */
export function sunDirection(spec: TrackSpec): [number, number, number] {
  const el = spec.mood.sunElevation * DEG;
  const az = spec.mood.sunAzimuth * DEG;
  return [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
}

/** Ambient tint that suits the venue's time of day. */
export function ambientFor(spec: TrackSpec): { sky: number; ground: number; intensity: number } {
  const low = clamp(1 - spec.mood.sunElevation / 40, 0, 1);
  return {
    sky: spec.mood.sky,
    ground: spec.mood.ground,
    intensity: 1.5 - low * 0.55,
  };
}
