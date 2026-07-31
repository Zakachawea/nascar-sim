/**
 * Stock car mesh.
 *
 * Built from an extruded plan-view profile rather than an imported model, so a
 * new livery costs one canvas draw and no download. Geometry is created once and
 * shared across the whole field; only the materials and the number decal differ
 * per car.
 *
 * Local axes: +X forward, +Y up, +Z toward the car's left. A yaw of psi in the
 * simulation becomes a rotation of -psi about Y, which lines local +Z up with
 * the track's +N (inside) direction.
 */

import {
  BoxGeometry,
  BufferGeometry,
  CylinderGeometry,
  DoubleSide,
  ExtrudeGeometry,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Quaternion,
  Shape,
  Vector3,
  type Object3D,
} from 'three';
import { CHASSIS } from '../sim/vehicle.ts';
import type { Car } from '../sim/vehicle.ts';
import { numberTexture, sponsorTexture } from './textures.ts';

const XAXIS = new Vector3(1, 0, 0);
const YAXIS = new Vector3(0, 1, 0);
const ZAXIS = new Vector3(0, 0, 1);

function shapeFrom(points: readonly (readonly [number, number])[]): Shape {
  const s = new Shape();
  s.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) s.lineTo(points[i][0], points[i][1]);
  s.closePath();
  return s;
}

/** Plan view of the lower body: tapered nose, full-width flanks, cut-in tail. */
const BODY_OUTLINE = [
  [2.6, 0.72],
  [1.7, 0.95],
  [0.3, 0.975],
  [-1.3, 0.975],
  [-2.35, 0.9],
  [-2.6, 0.62],
  [-2.6, -0.62],
  [-2.35, -0.9],
  [-1.3, -0.975],
  [0.3, -0.975],
  [1.7, -0.95],
  [2.6, -0.72],
] as const;

/** The greenhouse, set in from the body all round. */
const CABIN_OUTLINE = [
  [0.95, 0.6],
  [0.3, 0.78],
  [-0.9, 0.78],
  [-1.45, 0.6],
  [-1.45, -0.6],
  [-0.9, -0.78],
  [0.3, -0.78],
  [0.95, -0.6],
] as const;

interface SharedGeometry {
  body: BufferGeometry;
  cabin: BufferGeometry;
  splitter: BufferGeometry;
  spoiler: BufferGeometry;
  skirt: BufferGeometry;
  tyre: BufferGeometry;
  rim: BufferGeometry;
  glassSide: BufferGeometry;
  glassFront: BufferGeometry;
  decal: BufferGeometry;
  roofDecal: BufferGeometry;
  hood: BufferGeometry;
}

let shared: SharedGeometry | null = null;

function buildShared(): SharedGeometry {
  const body = new ExtrudeGeometry(shapeFrom(BODY_OUTLINE), {
    depth: 0.62,
    bevelEnabled: true,
    bevelSize: 0.06,
    bevelThickness: 0.05,
    bevelSegments: 2,
  });
  // Extrusion runs along +Z; stand it up so it runs along +Y instead.
  body.rotateX(-Math.PI / 2);
  body.translate(0, 0.3, 0);

  const cabin = new ExtrudeGeometry(shapeFrom(CABIN_OUTLINE), {
    depth: 0.4,
    bevelEnabled: true,
    bevelSize: 0.05,
    bevelThickness: 0.04,
    bevelSegments: 2,
  });
  cabin.rotateX(-Math.PI / 2);
  cabin.translate(0, 0.92, 0);

  const splitter = new BoxGeometry(0.62, 0.055, 2.02);
  splitter.translate(2.35, 0.16, 0);

  const spoiler = new BoxGeometry(0.28, 0.22, 1.76);
  spoiler.rotateZ(-0.22);
  spoiler.translate(-2.44, 1.06, 0);

  const skirt = new BoxGeometry(3.9, 0.2, 0.09);
  skirt.translate(-0.2, 0.2, 0);

  // Cylinders default to a Y axis; lay them over so they roll about Z.
  const tyre = new CylinderGeometry(CHASSIS.wheelRadius, CHASSIS.wheelRadius, 0.31, 22);
  tyre.rotateX(Math.PI / 2);
  const rim = new CylinderGeometry(0.2, 0.2, 0.32, 16);
  rim.rotateX(Math.PI / 2);

  const glassSide = new PlaneGeometry(2.3, 0.34);
  const glassFront = new PlaneGeometry(1.3, 0.42);

  const decal = new PlaneGeometry(1.15, 0.52);
  const roofDecal = new PlaneGeometry(0.95, 0.85);
  roofDecal.rotateX(-Math.PI / 2);
  roofDecal.rotateZ(Math.PI / 2);
  const hood = new PlaneGeometry(1.25, 0.95);
  hood.rotateX(-Math.PI / 2);
  hood.rotateZ(Math.PI / 2);

  return { body, cabin, splitter, spoiler, skirt, tyre, rim, glassSide, glassFront, decal, roofDecal, hood };
}

export interface CarView {
  group: Group;
  wheels: Object3D[];
  bodyMat: MeshPhysicalMaterial;
  /** Everything that can be hidden for distant cars. */
  details: Object3D[];
  spinFront: number;
  spinRear: number;
  /** True once the wreck's paint has been burnt off. */
  scorched: boolean;
  dispose: () => void;
}

export function createCarView(car: Car, sponsorIndex: number): CarView {
  if (!shared) shared = buildShared();
  const g = shared;
  const group = new Group();
  const details: Object3D[] = [];

  const bodyMat = new MeshPhysicalMaterial({
    color: car.colors.base,
    roughness: 0.32,
    metalness: 0.15,
    clearcoat: 0.85,
    clearcoatRoughness: 0.16,
  });
  const accentMat = new MeshStandardMaterial({
    color: car.colors.accent,
    roughness: 0.4,
    metalness: 0.2,
  });
  const trimMat = new MeshStandardMaterial({
    color: car.colors.trim,
    roughness: 0.45,
    metalness: 0.3,
  });
  // Plain transparency rather than physical transmission: 40 cars of refracting
  // glass is not worth the frame time.
  const glassMat = new MeshPhysicalMaterial({
    color: 0x0a0d12,
    roughness: 0.12,
    metalness: 0,
    transparent: true,
    opacity: 0.74,
    side: DoubleSide,
  });
  const tyreMat = new MeshStandardMaterial({ color: 0x14161a, roughness: 0.95 });
  const rimMat = new MeshStandardMaterial({ color: 0xb9bec6, roughness: 0.35, metalness: 0.85 });

  const numTex = numberTexture(car.number, car.colors.base, car.colors.accent, car.colors.trim);
  const decalMat = new MeshStandardMaterial({ map: numTex, roughness: 0.4, side: DoubleSide });
  const sponsorTex = sponsorTexture(sponsorIndex, car.colors.base, car.colors.accent);
  const hoodMat = new MeshStandardMaterial({ map: sponsorTex, roughness: 0.4, side: DoubleSide });

  const bodyMesh = new Mesh(g.body, bodyMat);
  bodyMesh.castShadow = true;
  group.add(bodyMesh);

  const cabinMesh = new Mesh(g.cabin, bodyMat);
  cabinMesh.castShadow = true;
  group.add(cabinMesh);

  group.add(new Mesh(g.splitter, trimMat));
  group.add(new Mesh(g.spoiler, accentMat));

  for (const side of [1, -1]) {
    const skirt = new Mesh(g.skirt, accentMat);
    skirt.position.z = side * 0.99;
    group.add(skirt);

    const glass = new Mesh(g.glassSide, glassMat);
    glass.position.set(-0.3, 1.12, side * 0.79);
    glass.rotation.y = side > 0 ? 0 : Math.PI;
    group.add(glass);
    details.push(glass);

    const num = new Mesh(g.decal, decalMat);
    num.position.set(-0.35, 0.66, side * 1.0);
    num.rotation.y = side > 0 ? 0 : Math.PI;
    group.add(num);
    details.push(num);
  }

  // Windscreen and backlight, raked the way a stock car's are.
  const windshield = new Mesh(g.glassFront, glassMat);
  windshield.position.set(0.99, 1.06, 0);
  windshield.rotation.set(0, Math.PI / 2, -0.72);
  group.add(windshield);
  details.push(windshield);

  const backlight = new Mesh(g.glassFront, glassMat);
  backlight.position.set(-1.48, 1.06, 0);
  backlight.rotation.set(0, Math.PI / 2, 0.78);
  group.add(backlight);
  details.push(backlight);

  const roofNum = new Mesh(g.roofDecal, decalMat);
  roofNum.position.set(-0.25, 1.325, 0);
  group.add(roofNum);
  details.push(roofNum);

  const hoodMark = new Mesh(g.hood, hoodMat);
  hoodMark.position.set(1.35, 0.925, 0);
  group.add(hoodMark);
  details.push(hoodMark);

  // Wheels: front pair steer, all four roll.
  const wheels: Object3D[] = [];
  const halfTrack = CHASSIS.trackWidth / 2 + 0.14;
  const halfBase = CHASSIS.wheelbase / 2;
  for (const [ax, az] of [
    [halfBase, halfTrack],
    [halfBase, -halfTrack],
    [-halfBase, halfTrack],
    [-halfBase, -halfTrack],
  ]) {
    const hub = new Group();
    hub.position.set(ax, CHASSIS.wheelRadius, az);
    const roll = new Group();
    const tyreMesh = new Mesh(g.tyre, tyreMat);
    tyreMesh.castShadow = true;
    roll.add(tyreMesh);
    const rimMesh = new Mesh(g.rim, rimMat);
    roll.add(rimMesh);
    hub.add(roll);
    group.add(hub);
    wheels.push(roll);
    // The hub carries the steer angle, the inner group carries the spin.
    hub.userData.isHub = true;
    wheels.push(hub);
  }

  const dispose = () => {
    bodyMat.dispose();
    accentMat.dispose();
    trimMat.dispose();
    glassMat.dispose();
    tyreMat.dispose();
    rimMat.dispose();
    decalMat.dispose();
    hoodMat.dispose();
    numTex.dispose();
    sponsorTex.dispose();
  };

  return { group, wheels, bodyMat, details, spinFront: 0, spinRear: 0, scorched: false, dispose };
}

const qYaw = new Quaternion();
const qBank = new Quaternion();
const qPitch = new Quaternion();

/**
 * Push a car's simulation state onto its mesh. `steer` is the road wheel angle
 * in radians; `dt` advances the wheel spin.
 */
export function updateCarView(view: CarView, car: Car, dt: number, detailLevel: number): void {
  view.group.position.set(car.x, car.y, car.z);

  // Yaw about world Y, then bank+roll about the car's own forward axis, then
  // pitch. Composed as quaternions so the order is unambiguous.
  qYaw.setFromAxisAngle(YAXIS, -car.yaw);
  qBank.setFromAxisAngle(XAXIS, car.bodyBank + car.roll);
  qPitch.setFromAxisAngle(ZAXIS, car.pitch);
  view.group.quaternion.copy(qYaw).multiply(qBank).multiply(qPitch);

  // Front and rear axle speeds are tracked separately by the simulation, so a
  // locked front wheel visibly stops while the rears keep turning.
  const TAU = Math.PI * 2;
  view.spinFront = (view.spinFront + car.omegaFront * dt) % TAU;
  view.spinRear = (view.spinRear + car.omegaRear * dt) % TAU;
  const steer = car.steerAngleVisual;
  for (let i = 0; i < view.wheels.length; i += 2) {
    const roll = view.wheels[i];
    const hub = view.wheels[i + 1];
    const front = i < 4;
    roll.rotation.z = -(front ? view.spinFront : view.spinRear);
    hub.rotation.y = front ? -steer : 0;
  }

  const showDetail = detailLevel > 0;
  for (const d of view.details) d.visible = showDetail;

  // Damage darkens and dulls the paint — a beaten car looks beaten.
  const dmg = car.damage;
  view.bodyMat.clearcoat = 0.85 * (1 - dmg * 0.8);
  view.bodyMat.roughness = 0.32 + dmg * 0.4;

  // A car that has blown up is burnt to bare, sooty metal. Done once, then the
  // flag stops us fighting the material every frame.
  if (car.destroyed && !view.scorched) {
    view.scorched = true;
    view.bodyMat.color.set(0x1a1614);
    view.bodyMat.clearcoat = 0;
    view.bodyMat.roughness = 1;
    view.bodyMat.metalness = 0.45;
    for (const d of view.details) d.visible = false;
  } else if (!car.destroyed && view.scorched) {
    view.scorched = false;
    view.bodyMat.color.set(car.colors.base);
    view.bodyMat.metalness = 0.15;
  }
}
