export interface LodDistanceExtrapolationOptions {
  readonly fallbackBase?: number;
  readonly minRatio?: number;
  readonly minStep?: number;
}

/**
 * Produces exactly `lodCount - 1` strictly increasing distance thresholds.
 * Configured values are used first; missing ones are extrapolated.
 */
export function resolveLodDistances(
  configured: readonly number[],
  lodCount: number,
  extrapolation: LodDistanceExtrapolationOptions = {},
): number[] {
  const needed = Math.max(0, lodCount - 1);
  const distances: number[] = [];
  const fallbackBase = extrapolation.fallbackBase ?? 16;
  const minRatio = extrapolation.minRatio ?? 0.5;
  const minStep = extrapolation.minStep ?? 1;

  for (let i = 0; i < needed; i++) {
    if (i < configured.length) {
      distances.push(configured[i]);
      continue;
    }

    const prev =
      distances[i - 1] ??
      configured[configured.length - 1] ??
      fallbackBase;
    const prevPrev = distances[i - 2] ?? prev * minRatio;
    const step = Math.max(prev - prevPrev, prev * minRatio, minStep);
    distances.push(prev + step);
  }

  for (let i = 1; i < distances.length; i++) {
    if (distances[i] <= distances[i - 1]) {
      distances[i] = distances[i - 1] + minStep;
    }
  }

  return distances;
}