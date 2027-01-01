// Bounded score selection: same results as a stable descending sort, without
// materialising a full sort of every candidate when the requested count is small.
// Non-finite scores fall back to the plain stable sort so legacy ordering is kept.
export function topScored(values, limit) {
  const count = Math.min(values.length, Math.max(0, Math.trunc(limit) || 0))
  if (count === 0) return []
  if (values.length <= Math.max(64, count * 2) || values.some(value => !Number.isFinite(value.score))) {
    return values.sort((left, right) => right.score - left.score).slice(0, count)
  }
  const compare = (left, right) => values[right].score - values[left].score || left - right
  const heap = []
  for (let index = 0; index < values.length; index += 1) {
    if (heap.length < count) {
      let child = heap.length
      heap.push(index)
      while (child > 0) {
        const parent = (child - 1) >>> 1
        if (compare(heap[parent], index) >= 0) break
        heap[child] = heap[parent]
        child = parent
      }
      heap[child] = index
    } else if (compare(index, heap[0]) < 0) {
      let parent = 0
      while (parent * 2 + 1 < count) {
        let child = parent * 2 + 1
        if (child + 1 < count && compare(heap[child + 1], heap[child]) > 0) child += 1
        if (compare(index, heap[child]) >= 0) break
        heap[parent] = heap[child]
        parent = child
      }
      heap[parent] = index
    }
  }
  return heap.sort(compare).map(index => values[index])
}
