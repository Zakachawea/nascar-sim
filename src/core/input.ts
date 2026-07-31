/**
 * Driver input from keyboard or gamepad.
 *
 * Gamepad triggers are read as analogue so a controller gives real throttle and
 * brake modulation; the keyboard gets ramped axes so it is not a pure on/off
 * switch. The vehicle applies its own steering rate limit on top.
 */

import { approach, clamp, clamp01 } from './math.ts';
import type { DriverInput } from '../sim/vehicle.ts';

export type Action =
  | 'throttle'
  | 'brake'
  | 'left'
  | 'right'
  | 'shiftUp'
  | 'shiftDown'
  | 'look'
  | 'camera'
  | 'pause'
  | 'reset'
  | 'pit';

const KEY_MAP: Record<string, Action> = {
  KeyW: 'throttle',
  ArrowUp: 'throttle',
  KeyS: 'brake',
  ArrowDown: 'brake',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
  ShiftLeft: 'shiftUp',
  ShiftRight: 'shiftUp',
  ControlLeft: 'shiftDown',
  KeyE: 'shiftUp',
  KeyQ: 'shiftDown',
  KeyC: 'camera',
  KeyR: 'reset',
  KeyP: 'pit',
  Escape: 'pause',
  Space: 'look',
};

export class InputManager {
  private down = new Set<Action>();
  private pressedThisFrame = new Set<Action>();
  private steerAxis = 0;
  private throttleAxis = 0;
  private brakeAxis = 0;
  /** True while a gamepad is providing input. */
  gamepadActive = false;
  enabled = true;

  private onKeyDown = (e: KeyboardEvent): void => {
    const action = KEY_MAP[e.code];
    if (!action) return;
    if (action !== 'pause' && !this.enabled) return;
    if (e.repeat) return;
    // Arrow keys and space scroll the page otherwise.
    if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
    this.down.add(action);
    this.pressedThisFrame.add(action);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const action = KEY_MAP[e.code];
    if (!action) return;
    this.down.delete(action);
  };

  private onBlur = (): void => {
    this.down.clear();
  };

  attach(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  detach(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
  }

  isDown(a: Action): boolean {
    return this.down.has(a);
  }

  /** True only on the frame the action began. Consumed by `endFrame`. */
  pressed(a: Action): boolean {
    return this.pressedThisFrame.has(a);
  }

  endFrame(): void {
    this.pressedThisFrame.clear();
  }

  private pollGamepad(): boolean {
    const pads = navigator.getGamepads?.();
    if (!pads) return false;
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      const steer = pad.axes[0] ?? 0;
      const rt = pad.buttons[7]?.value ?? 0;
      const lt = pad.buttons[6]?.value ?? 0;
      const active = Math.abs(steer) > 0.12 || rt > 0.04 || lt > 0.04;
      if (!active && !this.gamepadActive) continue;

      // Deadzone, then a partly squared curve: finer near centre, still
      // reaching full lock at the stop.
      const dz = 0.1;
      const mag = Math.max(0, (Math.abs(steer) - dz) / (1 - dz));
      this.steerAxis = clamp(Math.sign(steer) * (0.6 * mag * mag + 0.4 * mag), -1, 1);
      this.throttleAxis = clamp01(rt);
      this.brakeAxis = clamp01(lt);

      if (pad.buttons[0]?.pressed) this.pressedThisFrame.add('shiftUp');
      if (pad.buttons[1]?.pressed) this.pressedThisFrame.add('shiftDown');
      return true;
    }
    return false;
  }

  /** Build the driver input for this frame. */
  sample(dt: number, out: DriverInput): DriverInput {
    const pad = this.pollGamepad();
    this.gamepadActive = pad;

    if (pad) {
      out.throttle = this.throttleAxis;
      out.brake = this.brakeAxis;
      out.steer = this.steerAxis;
    } else {
      const target = (this.isDown('right') ? 1 : 0) - (this.isDown('left') ? 1 : 0);
      // Ramp on, snap back to centre — the same shape a driver's hands make.
      const rate = target === 0 ? 5.5 : 3.1;
      this.steerAxis = approach(this.steerAxis, target, rate * dt);
      out.steer = this.steerAxis;
      out.throttle = this.isDown('throttle') ? 1 : 0;
      out.brake = this.isDown('brake') ? 1 : 0;
    }

    out.shiftUp = this.pressed('shiftUp');
    out.shiftDown = this.pressed('shiftDown');
    return out;
  }

  reset(): void {
    this.down.clear();
    this.pressedThisFrame.clear();
    this.steerAxis = 0;
    this.throttleAxis = 0;
    this.brakeAxis = 0;
  }
}
