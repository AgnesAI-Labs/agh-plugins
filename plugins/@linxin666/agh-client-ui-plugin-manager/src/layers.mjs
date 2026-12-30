// Plugin layer comparison: an id is enabled by a true row or by a bundle insert, disabled by a false
// row, and uninstalled when neither layer mentions it. Only real transitions are reported.
const listOf = (value) => (Array.isArray(value) ? value : [])

function snapshotOf(value) {
  const rows = new Map()
  const bundles = new Set()
  let skipped = 0
  for (const row of listOf(value?.rows)) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id.trim() === '') {
      skipped += 1
      continue
    }
    if (typeof row.enabled !== 'boolean') {
      skipped += 1
      continue
    }
    rows.set(row.id, row.enabled)
  }
  for (const bundle of listOf(value?.bundles)) {
    if (typeof bundle !== 'string' || bundle.trim() === '') {
      skipped += 1
      continue
    }
    bundles.add(bundle)
  }
  return { rows, bundles, skipped }
}

function stateOf(snapshot, id) {
  const enabled = snapshot.rows.get(id)
  if (enabled !== undefined) return enabled ? 'enabled' : 'disabled'
  return snapshot.bundles.has(id) ? 'enabled' : 'uninstalled'
}

export function layerRows(input) {
  const before = snapshotOf(input?.before)
  const after = snapshotOf(input?.after)
  const ids = new Set()
  for (const id of before.rows.keys()) ids.add(id)
  for (const id of after.rows.keys()) ids.add(id)
  for (const id of before.bundles) ids.add(id)
  for (const id of after.bundles) ids.add(id)
  const rows = []
  for (const id of ids) {
    const from = stateOf(before, id)
    const to = stateOf(after, id)
    if (from !== to) rows.push({ plugin: id, before: from, after: to })
  }
  rows.sort((left, right) => (left.plugin < right.plugin ? -1 : left.plugin > right.plugin ? 1 : 0))
  const skipped = before.skipped + after.skipped
  return {
    rows,
    note:
      ids.size === 0
        ? 'Both layer snapshots were empty; pass rows with an id and a boolean enabled state, plus the bundle ids the layer inserts.'
        : `${String(rows.length)} of ${String(ids.size)} ids change layer state${skipped > 0 ? `; ${String(skipped)} malformed entries were skipped` : ''}.`,
  }
}
