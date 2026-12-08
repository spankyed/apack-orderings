// Shared differential fuzz generator for wakeup-tree DPOR vs unreduced exploration.
// Generates nested (up to depth 3) randomized concurrent programs covering register reads/writes/multi-writes,
// data-dependent branching (dynamic access expansion/shrinking and conditional spawns), dynamically allocated
// resources, clock.now()/monotonic(), clockControl (waiting/suspend/resume/close), nested clock.after()/clock.until() +
// multi-slot cancellation, nested clock.sleep() + multi-controller AbortSignal aborts, dynamic lanes, cancellable
// shared lanes, work()/breaks() microtask attribution, tracked/untracked mixes, schedule.does(), and
// onRun/failure/replay parity. Every piece of shared mutable state is reported via schedule.resource().
import { ClockClosedError, type Explored, type ExploreOptions, type RunRecord, type Scenario } from '../../src/index.ts'

type Op =
  | { readonly k: 'read'; readonly id: number; readonly r: number }
  | { readonly k: 'write'; readonly r: number; readonly v: number }
  | { readonly k: 'write2'; readonly r1: number; readonly r2: number; readonly v: number }
  | { readonly k: 'inc'; readonly r: number }
  | { readonly k: 'if'; readonly r: number; readonly eq: number; readonly thenOps: readonly Op[]; readonly elseOps: readonly Op[] }
  | { readonly k: 'dynRes'; readonly id: number; readonly tracked: boolean; readonly writeFirst: boolean; readonly writeSecond: boolean }
  | { readonly k: 'now'; readonly id: number }
  | { readonly k: 'monotonic'; readonly id: number }
  | { readonly k: 'waiting'; readonly id: number }
  | { readonly k: 'suspend' }
  | { readonly k: 'resume' }
  | { readonly k: 'close' }
  | { readonly k: 'after'; readonly ms: number; readonly slot: number; readonly body: readonly Op[] }
  | { readonly k: 'until'; readonly time: number; readonly slot: number; readonly body: readonly Op[] }
  | { readonly k: 'cancel'; readonly slot: number }
  | { readonly k: 'sleep'; readonly id: number; readonly ms: number; readonly ac: number; readonly ok: readonly Op[]; readonly bad: readonly Op[] }
  | { readonly k: 'abort'; readonly ac: number }
  | { readonly k: 'spawn'; readonly label: string; readonly tracked: boolean; readonly body: readonly Op[] }
  | { readonly k: 'shared'; readonly lane: number; readonly slot: number; readonly tracked: boolean; readonly body: readonly Op[] }
  | { readonly k: 'cancelLater'; readonly slot: number }
  | { readonly k: 'work'; readonly tracked: boolean; readonly body: readonly Op[] }
  | { readonly k: 'breaks'; readonly tracked: boolean; readonly body: readonly Op[] }
  | { readonly k: 'does'; readonly label: string; readonly tracked: boolean; readonly steps: ReadonlyArray<readonly Op[]> }

export type FuzzProfile = 'mixed' | 'all' | 'timers' | 'branching'

export interface FuzzSummary {
  readonly programs: number
  readonly totalUnreduced: number
  readonly totalReduced: number
}

interface Program {
  readonly regs: number
  readonly slots: number
  readonly acs: number
  readonly shared: number
  readonly setup: readonly Op[]
  readonly lanes: ReadonlyArray<{ readonly tracked: boolean; readonly steps: ReadonlyArray<readonly Op[]> }>
}

type ReplayFn = (scenario: Scenario, choices: readonly number[]) => Promise<{ taken: readonly string[]; error?: unknown }>

export async function runDifferentialFuzz(
  exploreFn: (scenario: Scenario, options?: ExploreOptions) => Promise<Explored>,
  options: {
    readonly seed: number
    readonly programs: number
    readonly maxFull?: number
    readonly profile?: FuzzProfile
    readonly replayFn?: ReplayFn
  },
): Promise<FuzzSummary> {
  let prng = options.seed >>> 0
  const next = (): number => {
    prng = (prng + 0x6d2b79f5) >>> 0
    let t = prng
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number): number => Math.floor(next() * n)
  const maxFull = options.maxFull ?? 2_500
  const profile: FuzzProfile = options.profile ?? 'mixed'
  const trackedBias = profile === 'all' || profile === 'branching' ? 1 : 0.85

  const generateProgram = (): Program => {
    let ids = 0
    let labels = 0
    const regs = profile === 'branching' ? 2 + int(2) : 1 + int(3)
    const slots = 1 + int(2)
    const acs = 1 + int(2)
    const shared = 1 + int(2)
    const tr = (): boolean => next() < trackedBias

    const makeOps = (depth: number, max: number): Op[] => Array.from({ length: 1 + int(max) }, () => makeOp(depth))
    const makeOp = (depth: number): Op => {
      const leaf = depth >= 3
      if (profile === 'branching') {
        const r = int(leaf ? 4 : 14)
        if (r === 0) return { k: 'read', id: ids++, r: int(regs) }
        if (r === 1) return { k: 'write', r: int(regs), v: 1 + int(2) }
        if (r === 2) return { k: 'inc', r: int(regs) }
        if (r === 3) return { k: 'write2', r1: int(regs), r2: int(regs), v: 1 + int(2) }
        if (r < 9) {
          return {
            k: 'if',
            r: int(regs),
            eq: int(2),
            thenOps: makeOps(depth + 1, depth === 0 ? 2 : 1),
            elseOps: int(2) === 0 ? makeOps(depth + 1, 1) : [],
          }
        }
        if (r === 9) return { k: 'dynRes', id: ids++, tracked: tr(), writeFirst: int(2) === 0, writeSecond: int(2) === 0 }
        if (r === 10) return { k: 'spawn', label: `sp${labels++}`, tracked: tr(), body: makeOps(depth + 1, 1) }
        if (r === 11) return { k: 'shared', lane: int(shared), slot: int(slots), tracked: tr(), body: makeOps(depth + 1, 1) }
        if (r === 12) return { k: 'work', tracked: tr(), body: makeOps(depth + 1, 1) }
        return { k: 'does', label: `d${labels++}`, tracked: tr(), steps: [makeOps(depth + 1, 1), makeOps(depth + 1, 1)] }
      }
      if (profile === 'timers') {
        const r = int(23)
        if (r < 2) return { k: 'write', r: int(regs), v: 1 + int(4) }
        if (r === 2) return { k: 'now', id: ids++ }
        if (r === 3) return { k: 'monotonic', id: ids++ }
        if (r === 4) return { k: 'waiting', id: ids++ }
        if (r === 5) return { k: 'suspend' }
        if (r === 6) return { k: 'resume' }
        if (r === 7) return { k: 'close' }
        if (r < 11 && !leaf) return { k: 'after', ms: int(3) * 10, slot: int(slots), body: makeOps(depth + 1, 1) }
        if (r < 13 && !leaf) return { k: 'until', time: int(4) * 10, slot: int(slots), body: makeOps(depth + 1, 1) }
        if (r < 15) return { k: 'cancel', slot: int(slots) }
        if (r < 17 && !leaf) return { k: 'sleep', id: ids++, ms: int(3) * 10, ac: int(acs + 1) - 1, ok: makeOps(depth + 1, 1), bad: makeOps(depth + 1, 1) }
        if (r < 19) return { k: 'abort', ac: int(acs) }
        if (r < 21 && !leaf) return { k: 'if', r: int(regs), eq: int(2), thenOps: makeOps(depth + 1, 1), elseOps: [] }
        return { k: 'read', id: ids++, r: int(regs) }
      }
      const r = int(35)
      if (r < 3) return { k: 'read', id: ids++, r: int(regs) }
      if (r < 6) return { k: 'write', r: int(regs), v: 1 + int(4) }
      if (r === 6) return { k: 'write2', r1: int(regs), r2: int(regs), v: 1 + int(4) }
      if (r < 9) return { k: 'inc', r: int(regs) }
      if (r === 9) return { k: 'now', id: ids++ }
      if (r === 10) return { k: 'monotonic', id: ids++ }
      if (r === 11) return { k: 'waiting', id: ids++ }
      if (r === 12) return { k: 'suspend' }
      if (r === 13) return { k: 'resume' }
      if (r === 14) return { k: 'close' }
      if (r < 17) return { k: 'cancel', slot: int(slots) }
      if (r === 17) return { k: 'cancelLater', slot: int(slots) }
      if (r === 18) return { k: 'abort', ac: int(acs) }
      if (leaf) return { k: 'write', r: int(regs), v: 1 + int(4) }
      if (r < 21) return { k: 'after', ms: int(3) * 10, slot: int(slots), body: makeOps(depth + 1, 1) }
      if (r < 23) return { k: 'until', time: int(4) * 10, slot: int(slots), body: makeOps(depth + 1, 1) }
      if (r < 25) return { k: 'sleep', id: ids++, ms: int(3) * 10, ac: int(acs + 1) - 1, ok: makeOps(depth + 1, 1), bad: makeOps(depth + 1, 1) }
      if (r === 25) return { k: 'spawn', label: `sp${labels++}`, tracked: tr(), body: makeOps(depth + 1, 1) }
      if (r < 28) return { k: 'shared', lane: int(shared), slot: int(slots), tracked: tr(), body: makeOps(depth + 1, 1) }
      if (r === 28) return { k: 'work', tracked: tr(), body: makeOps(depth + 1, 1) }
      if (r === 29) return { k: 'breaks', tracked: tr(), body: makeOps(depth + 1, 1) }
      if (r < 33) return { k: 'if', r: int(regs), eq: int(2), thenOps: makeOps(depth + 1, 1), elseOps: int(2) === 0 ? makeOps(depth + 1, 1) : [] }
      if (r === 33) return { k: 'dynRes', id: ids++, tracked: tr(), writeFirst: int(2) === 0, writeSecond: int(2) === 0 }
      return { k: 'does', label: `d${labels++}`, tracked: tr(), steps: [makeOps(depth + 1, 1), makeOps(depth + 1, 1)] }
    }

    const setup = int(2) === 0
      ? makeOps(1, 2).filter((op) => op.k === 'after' || op.k === 'until' || op.k === 'sleep' || op.k === 'shared' || op.k === 'suspend')
      : []
    const numLanes = profile === 'branching' ? 3 : 2 + int(2)
    const lanes = Array.from({ length: numLanes }, () => ({
      tracked: tr(),
      steps: Array.from({ length: 1 + int(2) }, () => makeOps(0, 2)),
    }))
    return { regs, slots, acs, shared, setup, lanes }
  }

  const makeScenario = (program: Program, states: Set<string>, failOnState?: string): Scenario => (schedule) => {
    const regTok = Array.from({ length: program.regs }, (_, i) => schedule.resource(`r${i}`))
    const regs = Array<number>(program.regs).fill(0)
    const slotTok = Array.from({ length: program.slots }, (_, i) => schedule.resource(`slot${i}`))
    const slots: Array<(() => void) | undefined> = Array(program.slots).fill(undefined)
    const laterSlotTok = Array.from({ length: program.slots }, (_, i) => schedule.resource(`lslot${i}`))
    const laterSlots: Array<(() => void) | undefined> = Array(program.slots).fill(undefined)
    const acTok = Array.from({ length: program.acs }, (_, i) => schedule.resource(`ac${i}`))
    const acs = Array.from({ length: program.acs }, () => new AbortController())
    const sharedLanes = Array.from({ length: program.shared }, (_, i) => ({ label: `shared${i}` }))
    const obs = new Map<string, string>()

    const runAll = (body: readonly Op[]): void => { for (const op of body) runOp(op) }
    const runOp = (op: Op): void => {
      switch (op.k) {
        case 'read':
          schedule.read(regTok[op.r]!)
          obs.set(`r${op.id}`, String(regs[op.r]))
          return
        case 'write':
          schedule.write(regTok[op.r]!)
          regs[op.r] = op.v
          return
        case 'write2':
          schedule.write(regTok[op.r1]!)
          schedule.write(regTok[op.r2]!)
          regs[op.r1] = op.v
          regs[op.r2] = op.v + 10
          return
        case 'inc':
          schedule.read(regTok[op.r]!)
          schedule.write(regTok[op.r]!)
          regs[op.r] = regs[op.r]! + 1
          return
        case 'if':
          schedule.read(regTok[op.r]!)
          if (regs[op.r] === op.eq) runAll(op.thenOps)
          else runAll(op.elseOps)
          return
        case 'dynRes': {
          const idx = op.id
          const tok = schedule.resource(`dyn${idx}`)
          let val = 0
          schedule.later({ label: `drA${idx}` }, () => {
            if (op.writeFirst) { schedule.write(tok); val = 1 }
            else { schedule.read(tok); obs.set(`drA${idx}`, String(val)) }
          }, { tracked: op.tracked })
          schedule.later({ label: `drB${idx}` }, () => {
            if (op.writeSecond) { schedule.write(tok); val = 2 }
            else { schedule.read(tok); obs.set(`drB${idx}`, String(val)) }
          }, { tracked: op.tracked })
          return
        }
        case 'now':
          obs.set(`now${op.id}`, String(schedule.clock.now()))
          return
        case 'monotonic':
          obs.set(`mono${op.id}`, String(schedule.clock.monotonic()))
          return
        case 'waiting':
          obs.set(`wait${op.id}`, String(schedule.clockControl.waiting()))
          return
        case 'suspend':
          schedule.clockControl.suspend()
          return
        case 'resume':
          schedule.clockControl.resume()
          return
        case 'close':
          schedule.clockControl.close()
          return
        case 'after': {
          try {
            const cancel = schedule.clock.after(op.ms, () => runAll(op.body))
            schedule.write(slotTok[op.slot]!)
            slots[op.slot] = cancel
          } catch (error) {
            if (!(error instanceof ClockClosedError)) throw error
          }
          return
        }
        case 'until': {
          try {
            const cancel = schedule.clock.until(op.time, () => runAll(op.body))
            schedule.write(slotTok[op.slot]!)
            slots[op.slot] = cancel
          } catch (error) {
            if (!(error instanceof ClockClosedError)) throw error
          }
          return
        }
        case 'cancel':
          schedule.read(slotTok[op.slot]!)
          slots[op.slot]?.()
          return
        case 'sleep': {
          const signal = op.ac < 0 ? undefined : acs[op.ac]!.signal
          if (op.ac >= 0) schedule.read(acTok[op.ac]!)
          void schedule.clock.sleep(op.ms, signal ? { signal } : undefined).then(
            () => { obs.set(`sl${op.id}`, 'ok'); runAll(op.ok) },
            (error) => { obs.set(`sl${op.id}`, error instanceof ClockClosedError ? 'closed' : 'aborted'); runAll(op.bad) },
          )
          return
        }
        case 'abort':
          schedule.write(acTok[op.ac]!)
          acs[op.ac]!.abort(new Error('abort'))
          return
        case 'spawn':
          schedule.later({ label: op.label }, () => runAll(op.body), { tracked: op.tracked })
          return
        case 'shared': {
          const cancel = schedule.later(sharedLanes[op.lane]!, () => runAll(op.body), { tracked: op.tracked })
          schedule.write(laterSlotTok[op.slot]!)
          laterSlots[op.slot] = cancel
          return
        }
        case 'cancelLater':
          schedule.read(laterSlotTok[op.slot]!)
          laterSlots[op.slot]?.()
          return
        case 'work':
          void schedule.work('w', 1, { tracked: op.tracked }).then(() => runAll(op.body))
          return
        case 'breaks':
          void schedule.breaks('b', new Error('fail'), { tracked: op.tracked }).catch(() => runAll(op.body))
          return
        case 'does':
          schedule.does(
            op.tracked ? { label: op.label, tracked: true } : op.label,
            ...op.steps.map((step, i) => [`s${i}`, () => runAll(step)] as const),
          )
          return
      }
    }

    runAll(program.setup)
    program.lanes.forEach((lane, l) => {
      const laneObj = { label: `lane${l}` }
      for (const step of lane.steps) {
        schedule.later(laneObj, () => runAll(step), { tracked: lane.tracked })
      }
    })

    return () => {
      const observed = [...obs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(',')
      const state = `${regs.join(',')}|w=${schedule.clockControl.waiting()}|${observed}`
      states.add(state)
      if (failOnState !== undefined && state === failOnState) {
        throw new Error(`target state reached: ${state}`)
      }
    }
  }

  let totalUnreduced = 0
  let totalReduced = 0
  let completed = 0

  for (let attempt = 0; completed < options.programs; attempt++) {
    const program = generateProgram()

    const fullStates = new Set<string>()
    const full = await exploreFn(makeScenario(program, fullStates), { reduce: false, limit: maxFull })
    if (!full.complete) continue

    const dporStates = new Set<string>()
    const recordedRuns: RunRecord[] = []
    const checkOnRun = options.replayFn !== undefined && completed % 25 === 0
    const dpor = await exploreFn(makeScenario(program, dporStates), {
      reduce: true,
      limit: maxFull,
      ...(checkOnRun ? { onRun: (run) => { recordedRuns.push(run) } } : {}),
    })
    if (dpor.failure || !dpor.complete) {
      throw new Error(
        `Fuzz program #${completed} (profile=${profile}, seed=${options.seed}, attempt=${attempt}) failed/incomplete under DPOR (full=${full.orderings}, failure=${String(dpor.failure?.error)})`,
      )
    }
    if (dpor.orderings > full.orderings) {
      throw new Error(
        `Fuzz program #${completed} (profile=${profile}, seed=${options.seed}, attempt=${attempt}) ran MORE orderings under DPOR (${dpor.orderings}) than unreduced (${full.orderings})`,
      )
    }
    const fullSorted = [...fullStates].sort()
    const dporSorted = [...dporStates].sort()
    if (fullSorted.length !== dporSorted.length || fullSorted.some((s, i) => s !== dporSorted[i])) {
      throw new Error(
        `Fuzz program #${completed} (profile=${profile}, seed=${options.seed}, attempt=${attempt}) state mismatch!\n`
        + `full (${full.orderings} orderings): ${JSON.stringify(fullSorted)}\n`
        + `dpor (${dpor.orderings} orderings): ${JSON.stringify(dporSorted)}`,
      )
    }

    // Periodically verify onRun passing-trace replay parity and failure detection + replay() reproduction.
    if (checkOnRun && options.replayFn) {
      if (recordedRuns.length !== dpor.orderings || recordedRuns.some((r, idx) => r.ordering !== idx + 1 || 'error' in r)) {
        throw new Error(`Fuzz program #${completed} onRun count/indexing mismatch (got ${recordedRuns.length}, expected ${dpor.orderings})`)
      }
      const samplePass = recordedRuns[recordedRuns.length - 1]!
      const replayedPass = await options.replayFn(makeScenario(program, new Set()), samplePass.choices)
      if ('error' in replayedPass || JSON.stringify(replayedPass.taken) !== JSON.stringify(samplePass.taken)) {
        throw new Error(`Fuzz program #${completed} replay() did not reproduce onRun passing trace`)
      }
    }
    if (options.replayFn && fullSorted.length > 1 && completed % 25 === 0) {
      const target = fullSorted[fullSorted.length - 1]!
      const failed = await exploreFn(makeScenario(program, new Set(), target), { reduce: true, limit: maxFull })
      if (!failed.failure) {
        throw new Error(`Fuzz program #${completed} failed to catch target state "${target}" under DPOR`)
      }
      const replayed = await options.replayFn(makeScenario(program, new Set(), target), failed.failure.choices)
      if (!('error' in replayed) || JSON.stringify(replayed.taken) !== JSON.stringify(failed.failure.taken)) {
        throw new Error(`Fuzz program #${completed} replay() did not reproduce DPOR failure trace`)
      }
    }

    totalUnreduced += full.orderings
    totalReduced += dpor.orderings
    completed++
  }

  return { programs: completed, totalUnreduced, totalReduced }
}
