import type { Cue, CueAction } from './protocol'

export function normalizeCueList(cues: Cue[]): Cue[] {
  const seen = new Set<string>()
  const unique: Cue[] = []
  for (const cue of cues) {
    if (seen.has(cue.id)) continue
    seen.add(cue.id)
    unique.push({ ...cue, actions: cue.actions.map(copyAction) })
  }
  const groups = new Set(unique.filter((cue) => cue.role === 'group').map((cue) => cue.id))
  const buckets = new Map<string, Cue[]>()
  const top: Cue[] = []
  for (const cue of unique) {
    if (cue.role === 'group') {
      delete cue.parentId
      cue.actions = []
      top.push(cue)
      continue
    }
    delete cue.role
    if (cue.parentId && groups.has(cue.parentId)) {
      const list = buckets.get(cue.parentId) ?? []
      list.push(cue)
      buckets.set(cue.parentId, list)
      continue
    }
    delete cue.parentId
    top.push(cue)
  }
  const out: Cue[] = []
  const ids = new Set<string>()
  for (const cue of top) {
    out.push(cue)
    ids.add(cue.id)
    if (cue.role !== 'group') continue
    for (const child of buckets.get(cue.id) ?? []) {
      child.parentId = cue.id
      out.push(child)
      ids.add(child.id)
    }
  }
  for (const cue of out) {
    if (cue.loopToCueId && !ids.has(cue.loopToCueId)) delete cue.loopToCueId
    if (cue.followActionId && !cue.actions.some((action) => action.id === cue.followActionId)) delete cue.followActionId
    if (cue.role !== 'group') delete cue.collapsed
    for (const action of cue.actions) {
      if (action.kind !== 'playCue' && action.kind !== 'stopCue') continue
      if (!action.targetCueId || !ids.has(action.targetCueId) || action.targetCueId === cue.id) delete action.targetCueId
    }
  }
  return out
}

/** Plain cues that would land in a new group, including children of a selected group. */
export function groupMembers(cues: Cue[], ids: string[]): string[] {
  const selected = new Set(ids)
  const seen = new Set<string>()
  const members: string[] = []
  for (const cue of cues) {
    if (!selected.has(cue.id)) continue
    if (cue.role === 'group') {
      for (const child of cues) {
        if (child.parentId !== cue.id || seen.has(child.id)) continue
        seen.add(child.id)
        members.push(child.id)
      }
      continue
    }
    if (seen.has(cue.id)) continue
    seen.add(cue.id)
    members.push(cue.id)
  }
  return members
}

export function groupCueIds(cues: Cue[], ids: string[], groupId: string): Cue[] | null {
  const list = normalizeCueList(cues)
  const selected = new Set(ids)
  const remove = new Set<string>()
  const members: Cue[] = []
  const seen = new Set<string>()
  for (const cue of list) {
    if (!selected.has(cue.id)) continue
    if (cue.role === 'group') {
      remove.add(cue.id)
      for (const child of list) {
        if (child.parentId !== cue.id || seen.has(child.id)) continue
        seen.add(child.id)
        members.push(child)
        remove.add(child.id)
      }
      continue
    }
    if (seen.has(cue.id)) continue
    seen.add(cue.id)
    members.push(cue)
    remove.add(cue.id)
  }
  if (members.length < 2) return null
  const at = list.findIndex((cue) => remove.has(cue.id))
  const group: Cue = { id: groupId, name: 'Group', continue: 'manual', role: 'group', actions: [] }
  const adopted = members.map((cue) => {
    const next: Cue = { ...cue, parentId: groupId, actions: cue.actions.map(copyAction) }
    delete next.role
    delete next.collapsed
    return next
  })
  const kept = list.filter((cue) => !remove.has(cue.id))
  let insertAt = 0
  for (let index = 0; index < at; index += 1) {
    if (!remove.has(list[index].id)) insertAt += 1
  }
  kept.splice(insertAt, 0, group, ...adopted)
  return normalizeCueList(kept)
}

export function ungroupCueIds(cues: Cue[], ids: string[]): Cue[] {
  const drop = new Set(ids)
  const next = cues.flatMap((cue) => {
    if (cue.role === 'group' && drop.has(cue.id)) return []
    const copy: Cue = { ...cue, actions: cue.actions.map(copyAction) }
    if (copy.parentId && drop.has(copy.parentId)) delete copy.parentId
    return [copy]
  })
  return normalizeCueList(next)
}

export function deleteCueIds(cues: Cue[], ids: string[]): Cue[] {
  const drop = new Set(ids)
  for (const cue of cues) {
    if (cue.role !== 'group' || !drop.has(cue.id)) continue
    for (const child of cues) if (child.parentId === cue.id) drop.add(child.id)
  }
  return normalizeCueList(cues.filter((cue) => !drop.has(cue.id)))
}

export function standbyAfterDelete(cues: Cue[], ids: string[], standbyCueId: string | null): string | null {
  const drop = new Set(ids)
  for (const cue of cues) {
    if (cue.role === 'group' && drop.has(cue.id)) {
      for (const child of cues) if (child.parentId === cue.id) drop.add(child.id)
    }
  }
  if (standbyCueId && !drop.has(standbyCueId)) return standbyCueId
  const first = cues.findIndex((cue) => drop.has(cue.id))
  if (first < 0) return standbyCueId
  for (let index = first + 1; index < cues.length; index += 1) {
    if (!drop.has(cues[index].id)) return cues[index].id
  }
  for (let index = first - 1; index >= 0; index -= 1) {
    if (!drop.has(cues[index].id)) return cues[index].id
  }
  return null
}

interface Unit {
  cue: Cue
  children: Cue[]
}

function unitsOf(cues: Cue[]): Unit[] {
  const list = normalizeCueList(cues)
  const units: Unit[] = []
  for (const cue of list) {
    if (cue.parentId) continue
    units.push({
      cue,
      children: cue.role === 'group' ? list.filter((item) => item.parentId === cue.id) : [],
    })
  }
  return units
}

function flatten(units: Unit[]): Cue[] {
  const out: Cue[] = []
  for (const unit of units) {
    const cue: Cue = { ...unit.cue, actions: unit.cue.actions.map(copyAction) }
    delete cue.parentId
    out.push(cue)
    if (cue.role !== 'group') continue
    for (const child of unit.children) {
      const next: Cue = { ...child, parentId: cue.id, actions: child.actions.map(copyAction) }
      delete next.role
      delete next.collapsed
      out.push(next)
    }
  }
  return normalizeCueList(out)
}

function shiftFlags<T>(items: T[], flags: boolean[], direction: 'up' | 'down'): T[] {
  const next = items.slice()
  const selected = flags.map((on, index) => (on ? index : -1)).filter((index) => index >= 0)
  if (selected.length === 0) return next
  const step = direction === 'up' ? -1 : 1
  const order = step < 0 ? selected : [...selected].reverse()
  const on = new Set(selected)
  for (const index of order) {
    const neighbor = index + step
    if (neighbor < 0 || neighbor >= next.length || on.has(neighbor)) continue
    const item = next[index]
    next[index] = next[neighbor]
    next[neighbor] = item
    on.delete(index)
    on.add(neighbor)
  }
  return next
}

export function moveCueIds(cues: Cue[], ids: string[], direction: 'up' | 'down'): Cue[] {
  const list = normalizeCueList(cues)
  const units = unitsOf(list)
  const selected = new Set(ids)
  const onlyChildren =
    ids.length > 0 &&
    ids.every((id) => {
      const cue = list.find((item) => item.id === id)
      return !!cue?.parentId && !selected.has(cue.parentId) && cue.role !== 'group'
    })
  if (onlyChildren) {
    const parentId = list.find((item) => item.id === ids[0])?.parentId
    if (!parentId || ids.some((id) => list.find((item) => item.id === id)?.parentId !== parentId)) return flatten(units)
    const unit = units.find((item) => item.cue.id === parentId)
    if (!unit) return flatten(units)
    unit.children = shiftFlags(
      unit.children,
      unit.children.map((child) => selected.has(child.id)),
      direction,
    )
    return flatten(units)
  }
  const flags = units.map((unit) => selected.has(unit.cue.id))
  if (!flags.some(Boolean)) return flatten(units)
  return flatten(shiftFlags(units, flags, direction))
}

export type CuePlacement = 'before' | 'after' | 'into'

type Chunk = { kind: 'unit'; unit: Unit } | { kind: 'child'; cue: Cue }

function takeChunks(units: Unit[], ids: string[]): { remaining: Unit[]; chunks: Chunk[] } {
  const selected = new Set(ids)
  const chunks: Chunk[] = []
  const remaining: Unit[] = []
  for (const unit of units) {
    if (selected.has(unit.cue.id)) {
      chunks.push({ kind: 'unit', unit: { cue: unit.cue, children: unit.children.slice() } })
      continue
    }
    if (unit.cue.role === 'group') {
      const kept: Cue[] = []
      for (const child of unit.children) {
        if (selected.has(child.id)) chunks.push({ kind: 'child', cue: child })
        else kept.push(child)
      }
      remaining.push({ cue: unit.cue, children: kept })
      continue
    }
    remaining.push(unit)
  }
  return { remaining, chunks }
}

function chunkAsChild(chunk: Chunk): Cue | null {
  if (chunk.kind === 'child') {
    const next: Cue = { ...chunk.cue, actions: chunk.cue.actions.map(copyAction) }
    delete next.role
    delete next.collapsed
    return next
  }
  if (chunk.unit.cue.role === 'group') return null
  const next: Cue = { ...chunk.unit.cue, actions: chunk.unit.cue.actions.map(copyAction) }
  delete next.role
  delete next.collapsed
  delete next.parentId
  return next
}

function chunkAsUnit(chunk: Chunk): Unit {
  if (chunk.kind === 'unit') {
    return {
      cue: { ...chunk.unit.cue, actions: chunk.unit.cue.actions.map(copyAction) },
      children: chunk.unit.children.map((child) => {
        const next: Cue = { ...child, actions: child.actions.map(copyAction) }
        delete next.role
        delete next.collapsed
        return next
      }),
    }
  }
  const cue: Cue = { ...chunk.cue, actions: chunk.cue.actions.map(copyAction) }
  delete cue.role
  delete cue.collapsed
  delete cue.parentId
  return { cue, children: [] }
}

/** Drop selected cues before/after a target, or into a group. */
export function placeCueIds(cues: Cue[], ids: string[], targetId: string, placement: CuePlacement): Cue[] {
  const list = normalizeCueList(cues)
  const units = unitsOf(list)
  const target = list.find((cue) => cue.id === targetId)
  if (!target || ids.length === 0) return flatten(units)

  const selected = new Set(ids)
  if (selected.has(targetId) && placement !== 'into') return flatten(units)

  const { remaining, chunks } = takeChunks(units, ids)
  if (chunks.length === 0) return flatten(units)
  if (chunks.some((chunk) => chunk.kind === 'unit' && chunk.unit.cue.id === targetId)) return flatten(units)

  const movingGroups = chunks.some((chunk) => chunk.kind === 'unit' && chunk.unit.cue.role === 'group')
  let place: CuePlacement = placement
  let focus = target

  if (place === 'into') {
    if (focus.role !== 'group' || movingGroups) return flatten(units)
  } else if (focus.parentId && movingGroups) {
    const host = remaining.find((unit) => unit.cue.id === focus.parentId) ?? units.find((unit) => unit.cue.id === focus.parentId)
    if (!host) return flatten(units)
    focus = host.cue
  }

  if (place === 'into') {
    const host = remaining.find((unit) => unit.cue.id === focus.id)
    if (!host || host.cue.role !== 'group') return flatten(units)
    const adopted: Cue[] = []
    for (const chunk of chunks) {
      const child = chunkAsChild(chunk)
      if (!child) return flatten(units)
      child.parentId = host.cue.id
      adopted.push(child)
    }
    host.children = [...host.children, ...adopted]
    return flatten(remaining)
  }

  if (focus.parentId) {
    const host = remaining.find((unit) => unit.cue.id === focus.parentId)
    if (!host || host.cue.role !== 'group') return flatten(units)
    const adopted: Cue[] = []
    for (const chunk of chunks) {
      const child = chunkAsChild(chunk)
      if (!child) return flatten(units)
      child.parentId = host.cue.id
      adopted.push(child)
    }
    const at = host.children.findIndex((child) => child.id === focus.id)
    if (at < 0) return flatten(units)
    const insertAt = place === 'before' ? at : at + 1
    host.children = [...host.children.slice(0, insertAt), ...adopted, ...host.children.slice(insertAt)]
    return flatten(remaining)
  }

  const at = remaining.findIndex((unit) => unit.cue.id === focus.id)
  if (at < 0) return flatten(units)
  const insertAt = place === 'before' ? at : at + 1
  const block = chunks.map(chunkAsUnit)
  return flatten([...remaining.slice(0, insertAt), ...block, ...remaining.slice(insertAt)])
}

export function remapCues(cues: Cue[], newId: () => string): Cue[] {
  const idMap = new Map(cues.map((cue) => [cue.id, newId()]))
  return cues.map((cue) => {
    const actions = cue.actions.map((action) => {
      const copy = { ...copyAction(action), id: newId() }
      const mapped = copy.targetCueId ? idMap.get(copy.targetCueId) : undefined
      if (mapped) copy.targetCueId = mapped
      return copy
    })
    const actionMap = new Map(cue.actions.map((action, index) => [action.id, actions[index].id]))
    const next: Cue = { ...cue, id: idMap.get(cue.id) ?? newId(), actions }
    if (cue.parentId && idMap.has(cue.parentId)) next.parentId = idMap.get(cue.parentId)
    else delete next.parentId
    if (cue.loopToCueId && idMap.has(cue.loopToCueId)) next.loopToCueId = idMap.get(cue.loopToCueId)
    if (cue.followActionId) {
      const mapped = actionMap.get(cue.followActionId)
      if (mapped) next.followActionId = mapped
      else delete next.followActionId
    }
    return next
  })
}

export function pasteCueList(
  cues: Cue[],
  afterCueId: string | null,
  incoming: Cue[],
  newId: () => string,
): { cues: Cue[]; ids: string[] } {
  const list = normalizeCueList(cues)
  const block = normalizeCueList(remapCues(incoming, newId))
  if (block.length === 0) return { cues: list, ids: [] }
  let insertAt = list.length
  const after = afterCueId ? list.find((cue) => cue.id === afterCueId) : undefined
  if (after) {
    insertAt = list.findIndex((cue) => cue.id === after.id) + 1
    const host = after.role === 'group' ? after.id : after.parentId
    if (host) {
      for (const cue of block) {
        if (cue.role === 'group' || cue.parentId) continue
        cue.parentId = host
      }
    }
  }
  const next = list.slice()
  next.splice(insertAt, 0, ...block)
  return { cues: normalizeCueList(next), ids: block.map((cue) => cue.id) }
}

/** Cue numbers as the controller prints them. Children are `1.1`, `1.2`. */
export function cueNumbers(cues: Cue[]): Map<string, string> {
  const map = new Map<string, string>()
  let top = 0
  const counts = new Map<string, number>()
  for (const cue of cues) {
    if (cue.parentId) {
      const count = (counts.get(cue.parentId) ?? 0) + 1
      counts.set(cue.parentId, count)
      map.set(cue.id, `${map.get(cue.parentId) ?? '?'}.${count}`)
      continue
    }
    top += 1
    map.set(cue.id, String(top))
  }
  return map
}

/** Match a cue id, its printed number, or its name. Name match ignores case. */
export function cueByOscToken(cues: Cue[], token: string): Cue | null {
  const text = token.trim()
  if (!text) return null
  const byId = cues.find((cue) => cue.id === text)
  if (byId) return byId
  const numbers = cueNumbers(cues)
  for (const cue of cues) {
    if (numbers.get(cue.id) === text) return cue
  }
  const lower = text.toLowerCase()
  return cues.find((cue) => cue.name.toLowerCase() === lower) ?? null
}

function copyAction(action: CueAction): CueAction {
  return { ...action, oscArgs: action.oscArgs?.map((arg) => ({ ...arg })) }
}
