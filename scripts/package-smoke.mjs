// The package as a consumer gets it: packed, installed into a project of its own, imported by its name, typechecked
// against TS 5.7 under browser ES2023+DOM (`types: []`), WebWorker ES2023 (`types: []`), and Node ES2023
// (`apack-link`/`apack-state` shape) with `skipLibCheck: false`, and the README's example run there. Removes what it
// made either way.
//
//   node scripts/package-smoke.mjs [tarball]   (without one, packs this checkout: `prepack` builds dist/ first)
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (args, cwd) => execFileSync(npm, args.map((arg) => (process.platform === 'win32' && /\s/.test(arg) ? `"${arg}"` : arg)), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' })
const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-orderings-consumer-'))
try {
  let tarball = process.argv[2] && path.resolve(process.argv[2])
  if (!tarball) {
    const [packed] = JSON.parse(run(['pack', '--json', '--pack-destination', consumer], root))
    tarball = path.join(consumer, packed.filename)
  }
  if (!fs.existsSync(tarball)) throw new Error(`No tarball at ${tarball}`)
  fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }))
  run(['install', '--no-audit', '--no-fund', '--no-package-lock', tarball], consumer)
  fs.writeFileSync(path.join(consumer, 'entries.mjs'), `
import * as orderings from '@apackdev/orderings'
for (const name of ['ClockClosedError', 'auditIndependence', 'everyOrder', 'explore', 'replay', 'sample']) if (typeof orderings[name] !== 'function') throw new Error('@apackdev/orderings has no ' + name)
const count = await orderings.everyOrder((schedule) => {
  let woke = 0
  let reached = 0
  schedule.clock.after(10, () => { woke = schedule.clock.monotonic() })
  schedule.clock.until(25, () => { reached = schedule.clock.now() })
  return () => {
    if (woke !== 10 || reached !== 25 || schedule.clockControl.waiting() !== 0) {
      throw new Error('expected woke=10, reached=25, waiting=0; got ' + woke + ',' + reached)
    }
  }
})
if (count !== 1) throw new Error('expected 1 ordering, got ' + count)
`)
  execFileSync(process.execPath, ['entries.mjs'], { cwd: consumer, stdio: 'inherit' })
  fs.writeFileSync(path.join(consumer, 'consumer.ts'), `
import {
  ClockClosedError,
  auditIndependence,
  everyOrder,
  explore,
  replay,
  sample,
  type AuditOptions,
  type AuditResult,
  type Clock,
  type ClockControl,
  type Explored,
  type ExploreOptions,
  type Lane,
  type Resource,
  type RunRecord,
  type Scenario,
  type Schedule,
  type TaskOptions,
} from '@apackdev/orderings'

// Verify structural compatibility with both @apackdev/clock (4-method Clock) and @apackdev/clock/deadline-clock (5-method Clock).
interface ApackClockShape {
  now(): number
  monotonic(): number
  after(ms: number, run: () => void): () => void
  sleep(ms: number, options?: { readonly signal?: AbortSignal }): Promise<void>
}
interface ApackDeadlineClockShape extends ApackClockShape {
  until(time: number, run: () => void): () => void
}

const lane: Lane = { label: 'test' }
const taskOpts: TaskOptions = { tracked: true }
const scenario: Scenario = (schedule: Schedule) => {
  const clock: Clock = schedule.clock
  const control: ClockControl = schedule.clockControl
  const compatible4: ApackClockShape = clock
  const compatible5: ApackDeadlineClockShape = clock
  const back: Clock = compatible5
  void compatible4
  void back
  void control.waiting()
  const res: Resource = schedule.resource('state')
  const cancelLater: () => void = schedule.later(lane, () => {
    schedule.read(res)
    schedule.write(res)
    void compatible5.monotonic()
    void compatible5.now()
    if (false) {
      // @ts-expect-error Lane is not assignable to branded Resource
      schedule.read(lane)
    }
  }, taskOpts)
  void cancelLater
  schedule.does({ label: 'user', tracked: true }, ['click', () => { schedule.write(res) }])
  return () => {}
}
const onRun = (run: RunRecord): void => { void run.ordering; void run.choices; void run.taken; void run.error }
const exploreOpts: ExploreOptions = { limit: 10, reduce: true, onRun }
const auditOpts: AuditOptions = { seed: 1, runs: 5, swaps: 10 }
const closedErr: Error = new ClockClosedError()
void closedErr
const p1: Promise<number> = everyOrder(scenario, exploreOpts)
const p2: Promise<Explored> = explore(scenario, exploreOpts)
const p3: Promise<Explored> = sample(scenario, { seed: 1, runs: 5, onRun })
const p4: Promise<{ taken: readonly string[]; error?: unknown }> = replay(scenario, [0])
const p5: Promise<AuditResult> = auditIndependence(scenario, auditOpts)
const checkViolation = (r: AuditResult): readonly number[] | undefined => r.violation?.choices
void checkViolation
void p1
void p2
void p3
void p4
void p5
`)
  const tsc57 = path.join(root, 'node_modules', 'typescript-5.7', 'bin', 'tsc')
  // 1. Browser ES2023+DOM consumer (`types: []`, no `ESNext.Disposable`, `skipLibCheck: false`): proves dist/index.d.ts
  //    leaks neither Node-only types nor `ESNext.Disposable`.
  fs.writeFileSync(path.join(consumer, 'tsconfig.browser.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2023', 'DOM'],
      types: [],
      noEmit: true,
      strict: true,
      skipLibCheck: false,
    },
    include: ['consumer.ts'],
  }))
  execFileSync(process.execPath, [tsc57, '--noEmit', '-p', 'tsconfig.browser.json'], { cwd: consumer, stdio: 'inherit' })
  // 2. Dedicated Web Worker ES2023+WebWorker consumer (`types: []`, no `DOM`, `skipLibCheck: false`).
  fs.writeFileSync(path.join(consumer, 'tsconfig.worker.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2023', 'WebWorker'],
      types: [],
      noEmit: true,
      strict: true,
      skipLibCheck: false,
    },
    include: ['consumer.ts'],
  }))
  execFileSync(process.execPath, [tsc57, '--noEmit', '-p', 'tsconfig.worker.json'], { cwd: consumer, stdio: 'inherit' })
  // 3. Node ES2023 consumer (matches `apack-link` and `apack-state`: `lib: ["ES2023"]`, `types: ["node"]`, no `ESNext.Disposable`).
  fs.writeFileSync(path.join(consumer, 'tsconfig.node.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2023'],
      types: ['node'],
      typeRoots: [path.join(root, 'node_modules', '@types')],
      noEmit: true,
      strict: true,
      skipLibCheck: false,
    },
    include: ['consumer.ts'],
  }))
  execFileSync(process.execPath, [tsc57, '--noEmit', '-p', 'tsconfig.node.json'], { cwd: consumer, stdio: 'inherit' })
  // The README's first example, as it is written there, run with its types stripped: it logs what failed.
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8').replace(/\r\n/g, '\n')
  const example = /```ts\n([\s\S]*?)```/.exec(readme)?.[1]
  if (!example) throw new Error('The README has no ts example')
  fs.writeFileSync(path.join(consumer, 'example.mts'), example)
  const logged = execFileSync(process.execPath, ['example.mts'], { cwd: consumer, encoding: 'utf8' })
  const said = /```text\n([\s\S]*?)```/.exec(readme)?.[1]
  if (!said || logged.trim() !== said.trim()) throw new Error(`The README example logged ${logged}, and the README says ${said}`)
  console.log('the entry loaded, TS 5.7 ES2023 browser, Web Worker, and Node consumers typechecked, and the README example logged what the README says it does')
} finally {
  fs.rmSync(consumer, { recursive: true, force: true })
}
