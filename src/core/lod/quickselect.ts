/**
 * In-place Hoare Quickselect: partitions `order[0..count-1]` so that the `k`
 * smallest `distSq[order[i]]` elements sit in `order[0..k-1]`. Zero allocations.
 */
export function partitionNearestIndices(
  order: Int32Array,
  distSq: Float32Array,
  count: number,
  k: number,
): void {
  if (k <= 0 || k >= count) return;
  let left = 0;
  let right = count - 1;
  const target = k - 1;

  while (left < right) {
    const mid = (left + right) >>> 1;
    const pivotIdx = order[mid];
    order[mid] = order[left];
    order[left] = pivotIdx;
    const pivot = distSq[pivotIdx];

    let i = left - 1;
    let j = right + 1;
    while (true) {
      do {
        i++;
      } while (distSq[order[i]] < pivot);
      do {
        j--;
      } while (distSq[order[j]] > pivot);
      if (i >= j) break;
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }

    if (j < target) {
      left = j + 1;
    } else {
      right = j;
    }
  }
}