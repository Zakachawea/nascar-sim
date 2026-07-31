/**
 * Fixed-timestep game loop.
 *
 * Physics runs at a constant rate no matter what the display is doing, and the
 * renderer is handed an interpolation factor so motion stays smooth on a 144 Hz
 * panel and a 30 fps laptop alike. Vehicle dynamics with real wheel inertia are
 * stiff enough that feeding them a variable dt makes the car behave differently
 * on different machines — which is unacceptable when lap times are compared.
 */

export type StepFn = (dt: number, simTime: number) => void;
export type RenderFn = (alpha: number, frameDt: number) => void;

export class FixedLoop {
  readonly hz: number;
  readonly dt: number;
  private step: StepFn;
  private render: RenderFn;
  private raf = 0;
  private last = 0;
  private accumulator = 0;
  private running = false;

  simTime = 0;
  /** Smoothed frames per second, for the debug readout. */
  fps = 0;
  /** Physics steps executed in the last frame. */
  lastSteps = 0;

  constructor(hz: number, step: StepFn, render: RenderFn) {
    this.hz = hz;
    this.dt = 1 / hz;
    this.step = step;
    this.render = render;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.accumulator = 0;
    const frame = (now: number) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(frame);

      let frameDt = (now - this.last) / 1000;
      this.last = now;
      // A tab that was backgrounded should not try to catch up on 40 seconds
      // of physics in one frame.
      if (frameDt > 0.25) frameDt = 0.25;
      this.fps += (1 / Math.max(frameDt, 1e-4) - this.fps) * 0.08;

      this.accumulator += frameDt;
      let steps = 0;
      while (this.accumulator >= this.dt && steps < 6) {
        this.step(this.dt, this.simTime);
        this.simTime += this.dt;
        this.accumulator -= this.dt;
        steps++;
      }
      // If we still cannot keep up, drop the backlog rather than spiral.
      if (this.accumulator > this.dt * 6) this.accumulator = 0;
      this.lastSteps = steps;

      this.render(this.accumulator / this.dt, frameDt);
    };
    this.raf = requestAnimationFrame(frame);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }
}
