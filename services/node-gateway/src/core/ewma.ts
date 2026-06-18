/**
 * Exponentially-weighted moving average. We track each endpoint's latency and
 * error-rate this way rather than a simple average because an EWMA reacts to a
 * provider degrading *now* without being permanently anchored by a long history
 * of good samples — exactly what you want for routing decisions.
 *
 * `alpha` ∈ (0,1] is the weight of the newest sample: higher = more reactive,
 * lower = smoother. 0.2 (~last 5 samples dominate) is a sensible latency default.
 */
export class Ewma {
  private _value: number;
  private initialised: boolean;

  constructor(
    private readonly alpha: number,
    initial?: number,
  ) {
    this._value = initial ?? 0;
    this.initialised = initial !== undefined;
  }

  get value(): number {
    return this._value;
  }

  update(sample: number): number {
    // The first real sample seeds the average so we don't drag a synthetic 0
    // through the early decisions.
    this._value = this.initialised ? this.alpha * sample + (1 - this.alpha) * this._value : sample;
    this.initialised = true;
    return this._value;
  }
}
