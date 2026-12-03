//* Scheduler - Global Singleton Job Scheduling System ==============================
// Author: DennisSmolek
/* Note: This is a base draft and solid but not bleeding edge performance based.
It is based on various engine loops end schedule systems like Jokt and https://github.com/pmndrs/directed
It is class based (Krispy will hate it) but the api is solid
*/

import type {
  AddPhaseOptions,
  FrameNextState,
  FrameCallback,
  Frameloop,
  RootOptions,
  Job,
  JobOptions,
  RootEntry,
  GlobalJob,
  FrameLoopState,
  PhaseTimestepOptions,
} from '../types'
import { Scheduler as Directed, repeat, when, type Policy, type Runnable } from '@directed/core'
import { PhaseGraph } from './phaseGraph'
import { shouldRun, resetJobTiming } from './rateLimiter'

//* Frame Driver ==============================
// The shared loop is driven by requestAnimationFrame wherever one exists. In a
// realm without it (Node, some worker contexts) fall back to a ~60Hz timer so
// registering a job never throws — `frameloop: 'never'` plus `step()` remains
// the deterministic path for tests and headless simulation.
//
// Resolved per call, not at import: a polyfill (or a test stub) installed after
// this module loads must still be honored.
const FALLBACK_INTERVAL_MS = 1000 / 60

function requestFrame(callback: (timestamp: number) => void): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback)
  return setTimeout(() => callback(performance.now()), FALLBACK_INTERVAL_MS) as unknown as number
}

function cancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)
}

//* Fixed Timestep ==============================
// @see docs/superpowers/specs/2026-09-26-fixed-timestep-design.md

/**
 * Slack when counting whole substeps in a clock's accumulator, in seconds. Lets
 * a driver whose interval equals the timestep up to float rounding (60Hz and
 * `1/60`) fire exactly one substep per frame instead of 0-2-1-0-2. It never
 * changes how much time is subtracted, so it cannot drift the simulation clock.
 */
const TIMESTEP_EPSILON = 1e-9

//* Directed Core ==============================
// Ordering and dispatch run on directed. Every root is a directed scheduler,
// its phases are stages of it, and the roots are units of one more scheduler
// that orders them. Timing, clocks, demand and the driver stay here: directed
// orders the work and runs it, this file decides when.

/** What the root order runs with on each frame. Reused, so a frame allocates none. */
interface FrameContext {
  timestamp: number
  driverDelta: number
  /** Identifies the frame, so a root can tell whether it was selected for it. */
  token: number
}

/** One root as directed holds it. */
interface World {
  scheduler: Directed<FrameNextState>
  phases: Map<string, Phase>
  /** The phase graph version these phases were last synced to. */
  version: number
  /** Ticks this root, as a unit of the root order. */
  tick: Runnable<FrameContext>
  /** Runs the tick only on frames that selected this root. */
  gate: Policy<FrameContext>
  /** The frame token this root was last selected for. */
  selected: number
  /** Jobs whose placement needs handing to directed again. */
  dirty: Set<Job>
  /** Jobs whose constraints name each id, so they can be placed again when it appears or goes. */
  waiting: Map<string, Set<Job>>
}

/** One phase of one root, a stage of the root's scheduler. */
interface Phase {
  after?: string
  before?: string
  /** Whether it currently runs once per owed substep. */
  fixed: boolean
  /** Repeats the phase once per owed substep, while fixed. */
  substeps: Policy<FrameNextState>
  /** The state every job of a substep receives, reused across substeps. */
  substep: FrameNextState
  /** Advances the substep clock and state at the start of every substep, while fixed. */
  advance: Runnable<FrameNextState>
}

/** One job as directed holds it, and the placement last handed to directed. */
interface JobUnit {
  run: Runnable<FrameNextState>
  /** Whether the job's phase is fixed. Kept here so a frame reads no map. */
  fixed: boolean
  /** The substep state of the job's phase, while that phase is fixed. */
  substep: FrameNextState | undefined
  priority: number
  before: string[]
  after: string[]
}

/** Runs before every job of its phase. Directed priorities are 32 bit integers. */
const FIRST = 2147483647

/**
 * Global Singleton Scheduler - manages the frame loop and job execution for ALL roots.
 *
 * Features:
 * - Single RAF loop for entire application
 * - Root registration (multiple roots / Canvas support)
 * - Global phases for addEffect/addAfterEffect (deprecated)
 * - Per-root job management with phases, priorities, FPS throttling
 * - onIdle callbacks for addTail (deprecated)
 * - Demand mode support via invalidate()
 */
export class Scheduler {
  //* Static State & Methods (Singleton Usage) ================================

  //* Cross-Bundle Singleton Key ==============================
  // Use Symbol.for() to ensure scheduler is shared across bundle boundaries
  // This guarantees consumers (e.g. @react-three/fiber and any other renderer)
  // share ONE global scheduler instance regardless of how they import it.
  private static readonly INSTANCE_KEY = Symbol.for('@pmndrs/scheduler')

  //* Ambient (hostless) Root ==============================
  // Reserved id for the lazily-created root that standalone jobs attach to when
  // no host has registered yet. A host adopts these jobs when it registers.
  // @see docs/design/ambient-root.md
  static readonly AMBIENT_ID = '__default__'

  private static get instance(): Scheduler | null {
    return (globalThis as any)[Scheduler.INSTANCE_KEY] ?? null
  }

  private static set instance(value: Scheduler | null) {
    ;(globalThis as any)[Scheduler.INSTANCE_KEY] = value
  }

  /**
   * Get the global scheduler instance (creates if doesn't exist).
   *
   * The instance lives on `globalThis` under a `Symbol.for` key, which is what
   * also keeps it alive across hot module reloads: a re-evaluated module finds
   * the existing instance instead of starting a second loop.
   * @returns {Scheduler} The singleton scheduler instance
   */
  static get(): Scheduler {
    if (!Scheduler.instance) {
      Scheduler.instance = new Scheduler()
    }
    return Scheduler.instance
  }

  /**
   * Reset the singleton instance. Stops the loop and clears all state.
   * Primarily used for testing to ensure clean state between tests.
   * @returns {void}
   */
  static reset(): void {
    if (Scheduler.instance) {
      Scheduler.instance.stop()
      Scheduler.instance = null
    }
  }

  //* Critical State ================================

  private roots: Map<string, RootEntry> = new Map()
  private phaseGraph: PhaseGraph
  private loopState: FrameLoopState = {
    running: false,
    rafHandle: null,
    lastTime: null, // null = uninitialized, 0+ = valid timestamp
    lastFrameDelta: null,
    frameCount: 0,
    elapsedTime: 0,
  }

  //* Private State ================================

  private nextRootIndex: number = 0
  private nextRootSequence: number = 0
  /** Orders the roots. A unit per root, priority from `order`. */
  private rootOrder = new Directed<FrameContext>()
  private frame: FrameContext = { timestamp: 0, driverDelta: 0, token: 0 }
  private worlds: Map<RootEntry, World> = new Map()
  private tickRoots: Map<Runnable<FrameContext>, RootEntry> = new Map()
  private jobUnits: WeakMap<Job, JobUnit> = new WeakMap()
  private rootsNeedSort: boolean = true
  private globalBeforeJobs: Map<string, GlobalJob> = new Map()
  private globalAfterJobs: Map<string, GlobalJob> = new Map()
  private idleCallbacks: Set<(timestamp: number) => void> = new Set()
  private nextJobIndex: number = 0
  private nextGeneratedJobId: number = 0
  /**
   * Job id → owning root. Kept in step with every root's `jobs` map so lookups
   * by id (`updateJob`, `pauseJob`, `getJobRootId`, unsubscribe) are O(1) and
   * follow a job when ambient adoption moves it between roots.
   */
  private jobRoots: Map<string, RootEntry> = new Map()
  /**
   * Bumped on every driver (re)start. A RAF callback that is still running when
   * the driver restarts underneath it — a job that calls stop() then start(), or
   * unregisters the last root and registers a new one — must not schedule the
   * next frame as well, or two loops end up alive and every job ticks twice.
   */
  private loopGeneration: number = 0
  private jobStateListeners: Map<string, Set<() => void>> = new Map()
  private _frameloop: Frameloop = 'always'
  private forceRunning: boolean = false
  private paused: boolean = false
  private warnedBulkFrameloop: boolean = false

  //* Error Handling & Root-Ready State ================================

  private errorHandler: ((error: Error) => void) | null = null
  private rootReadyCallbacks: Set<() => void> = new Set()

  //* Getters & Setters ================================

  get phases(): string[] {
    return this.phaseGraph.getOrderedPhases()
  }

  /**
   * Legacy bulk control. Reading returns the default applied to roots registered
   * later; writing sets that default AND applies the mode to every existing root.
   *
   * With more than one root this is last-writer-wins across hosts — prefer
   * {@link Scheduler.setRootFrameloop} for per-root control and
   * {@link Scheduler.defaultFrameloop} to change only the default.
   */
  get frameloop(): Frameloop {
    return this._frameloop
  }

  set frameloop(mode: Frameloop) {
    // Warn once, not per call: hosts commonly write this on every render, so a
    // per-call warning would flood the console.
    if (this.roots.size > 1 && !this.warnedBulkFrameloop) {
      this.warnedBulkFrameloop = true
      console.warn(
        `[Scheduler] scheduler.frameloop applied to ${this.roots.size} roots. ` +
          `Use setRootFrameloop(rootId, mode) for per-root control.`,
      )
    }

    this._frameloop = mode

    for (const root of this.roots.values()) {
      this.applyRootFrameloop(root, mode)
    }

    this.reconcileLoop()
  }

  /**
   * The mode given to roots that register without an explicit `frameloop`.
   * Unlike {@link Scheduler.frameloop}, setting this leaves existing roots alone.
   */
  get defaultFrameloop(): Frameloop {
    return this._frameloop
  }

  set defaultFrameloop(mode: Frameloop) {
    this._frameloop = mode
  }

  get isRunning(): boolean {
    return this.loopState.running
  }

  get isReady(): boolean {
    return this.roots.size > 0
  }

  //* Constructor ================================

  constructor() {
    this.phaseGraph = new PhaseGraph()
  }

  //* Root Management Methods ================================

  /**
   * Register a root with the scheduler.
   * The first root to register starts the RAF loop (if frameloop='always').
   * @param {string} id - Unique identifier for this root
   * @param {RootOptions} [options] - Optional configuration with getState and onError callbacks
   * @returns {() => void} Unsubscribe function to remove this root
   */
  registerRoot(id: string, options: RootOptions = {}): () => void {
    if (this.roots.has(id)) {
      console.warn(`[Scheduler] Root "${id}" already registered`)
      return () => this.unregisterRoot(id)
    }

    const entry: RootEntry = {
      id,
      getState: options.getState ?? (() => ({})),
      onError: options.onError,
      jobs: new Map(),
      needsRebuild: false,
      frameloop: options.frameloop ?? this._frameloop,
      pendingFrames: 0,
      order: options.order ?? 0,
      sequence: this.nextRootSequence++,
      before: this.normalizeConstraints(options.before),
      after: this.normalizeConstraints(options.after),
      lastTickTime: null,
      accumulatedTime: 0,
      maxDelta: options.maxDelta,
      clocks: new Map(),
    }

    // Job errors dispatch to the owning root's handler (above). The scheduler-wide
    // handler only backs `triggerError()` and roots without their own; always
    // update it so new roots override stale handlers.
    // @see https://github.com/pmndrs/react-three-fiber/issues/3651
    if (options.onError) {
      this.errorHandler = options.onError
    }

    this.roots.set(id, entry)
    this.createWorld(entry)
    this.rootsNeedSort = true

    // Notify waiters on first root
    if (this.roots.size === 1) {
      this.notifyRootReady()
    }

    // Host adoption: the first non-ambient root to register adopts any orphan
    // jobs accumulated on the ambient root (e.g. a useFrame child whose layout
    // effect ran before its host's). Runs after the size check above so that
    // check reflects the pre-adoption count.
    // @see docs/design/ambient-root.md
    if (id !== Scheduler.AMBIENT_ID) {
      this.adoptAmbientOrphans(entry)
    }

    this.reconcileLoop()

    return () => this.unregisterRoot(id)
  }

  /**
   * Migrate orphan jobs from the ambient root into a newly registered host root,
   * then drop the now-empty ambient root. Preserves job identity and all per-job
   * state (id, phase/order, fps throttle via `job.lastRun`, pause state, and
   * `jobStateListeners`, which are keyed by job id) — only the owning root changes.
   *
   * Sequenced so `roots.size` never hits 0 (the host root is already added),
   * avoiding the loop-stop / error-handler-clear teardown in `unregisterRoot`.
   * @param {RootEntry} hostRoot - The root adopting the orphan jobs.
   * @returns {void}
   * @private
   * @see docs/design/ambient-root.md
   */
  private adoptAmbientOrphans(hostRoot: RootEntry): void {
    const ambient = this.roots.get(Scheduler.AMBIENT_ID)
    if (!ambient || ambient === hostRoot) return

    // Move each orphan job to the host root, preserving id and per-job state.
    for (const [jobId, job] of ambient.jobs) {
      if (hostRoot.jobs.has(jobId)) {
        console.warn(`[Scheduler] Job id "${jobId}" already on host root; keeping host job.`)
        continue
      }
      hostRoot.jobs.set(jobId, job)
      this.jobRoots.set(jobId, hostRoot)
      this.attachJob(hostRoot, job)
    }
    if (ambient.jobs.size > 0) {
      hostRoot.needsRebuild = true
      // Carry the ambient clock across. Adoption changes which root owns a job,
      // not the job's sense of time — resetting would snap any elapsed-driven
      // animation that had been running standalone.
      hostRoot.lastTickTime = ambient.lastTickTime
      hostRoot.accumulatedTime = ambient.accumulatedTime
      hostRoot.clocks = ambient.clocks
    }

    // Clear ambient's jobs BEFORE unregister so its teardown doesn't delete the
    // jobStateListeners we just migrated, then drop the now-empty ambient root.
    ambient.jobs.clear()
    this.unregisterRoot(Scheduler.AMBIENT_ID)
  }

  /**
   * Unregister a root from the scheduler.
   * Cleans up all job state listeners for this root's jobs.
   * The last root to unregister stops the RAF loop.
   * @param {string} id - The root ID to unregister
   * @returns {void}
   */
  unregisterRoot(id: string): void {
    const root = this.roots.get(id)
    if (!root) return

    // Clean up job state listeners and the id index for this root's jobs
    for (const jobId of root.jobs.keys()) {
      this.jobStateListeners.delete(jobId)
      if (this.jobRoots.get(jobId) === root) this.jobRoots.delete(jobId)
    }

    this.roots.delete(id)
    const world = this.worlds.get(root)!
    this.rootOrder.remove(world.tick)
    this.tickRoots.delete(world.tick)
    this.worlds.delete(root)
    this.rootsNeedSort = true

    // Last root stops the loop and clears error handler.
    // Uses stopLoop() rather than stop(): teardown must not latch the paused
    // flag, or a later root registration would silently stay frozen.
    if (this.roots.size === 0) {
      this.forceRunning = false
      this.stopLoop()
      // Clear error handler to avoid stale references when new roots register
      // @see https://github.com/pmndrs/react-three-fiber/issues/3651
      this.errorHandler = null
      return
    }

    this.reconcileLoop()
  }

  /**
   * Subscribe to be notified when a root becomes available. Fires immediately if
   * a root already exists.
   *
   * Note: under the ambient-root model this signals "a root exists" — which now
   * includes the lazily-created ambient root, so it fires on the first
   * `register()` even when no host has attached. It is not a "host state ready"
   * signal. @see docs/design/ambient-root.md
   * @param {() => void} callback - Function called when the first root registers
   * @returns {() => void} Unsubscribe function
   */
  onRootReady(callback: () => void): () => void {
    if (this.roots.size > 0) {
      callback()
      return () => {}
    }
    this.rootReadyCallbacks.add(callback)
    return () => this.rootReadyCallbacks.delete(callback)
  }

  /**
   * Notify all registered root-ready callbacks.
   * Called when the first root registers.
   * @returns {void}
   * @private
   */
  private notifyRootReady(): void {
    for (const cb of this.rootReadyCallbacks) {
      try {
        cb()
      } catch (error) {
        console.error('[Scheduler] Error in root-ready callback:', error)
      }
    }
    this.rootReadyCallbacks.clear()
  }

  /**
   * Ensure the ambient (hostless) root exists so standalone usage works with no
   * setup. Creates a minimal root with an empty state provider; a host adopts
   * its jobs when it registers.
   * @returns {void}
   * @private
   * @see docs/design/ambient-root.md
   */
  private ensureAmbientRoot(): void {
    if (!this.roots.has(Scheduler.AMBIENT_ID)) {
      this.registerRoot(Scheduler.AMBIENT_ID)
    }
  }

  /**
   * Trigger error handling outside any root context.
   * Uses the scheduler-wide handler (the most recent root's `onError`) if
   * available, otherwise logs to console. Job errors don't go through here —
   * they dispatch to the owning root's handler.
   * @param {Error} error - The error to handle
   * @returns {void}
   */
  triggerError(error: Error): void {
    if (this.errorHandler) this.errorHandler(error)
    else console.error('[Scheduler]', error)
  }

  /**
   * Report an error thrown by one of a root's jobs: log it with the job id, then
   * dispatch to that root's `onError`, falling back to the scheduler-wide handler.
   * @param {RootEntry} root - The root whose job threw
   * @param {string} jobId - The job that threw
   * @param {unknown} error - Whatever was thrown
   * @returns {void}
   * @private
   */
  private reportJobError(root: RootEntry, jobId: string, error: unknown): void {
    console.error(`[Scheduler] Error in job "${jobId}":`, error)
    const handler = root.onError ?? this.errorHandler
    if (handler) handler(error instanceof Error ? error : new Error(String(error)))
  }

  //* Phase Management Methods ================================

  /**
   * Add a named phase to the scheduler's execution order.
   * Marks all roots for rebuild to incorporate the new phase.
   * @param {string} name - The phase name (e.g., 'physics', 'postprocess')
   * @param {AddPhaseOptions} [options] - Positioning options (before/after other phases)
   * @returns {void}
   * @example
   * scheduler.addPhase('physics', { before: 'update' });
   * scheduler.addPhase('postprocess', { after: 'render' });
   */
  addPhase(name: string, options?: AddPhaseOptions): void {
    this.phaseGraph.addPhase(name, options)
    // Mark all roots for rebuild
    for (const root of this.roots.values()) {
      root.needsRebuild = true
    }
  }

  /**
   * Give a phase a fixed timestep, change it, or clear it with `undefined` so it
   * runs once per frame again. `physics` is fixed at `1 / 60` by default.
   *
   * A changed timestep resets that phase's clock on every root: banked time
   * measured in the old step would burst under a smaller one.
   * @param {string} name - The phase to update
   * @param {number | undefined} timestep - Seconds per substep, or undefined for per-frame
   * @param {PhaseTimestepOptions} [options] - `maxSubsteps` cap
   * @returns {void}
   * @example
   * scheduler.setPhaseTimestep('physics', 1 / 120)
   * scheduler.setPhaseTimestep('physics', undefined) // back to per-frame
   */
  setPhaseTimestep(name: string, timestep: number | undefined, options?: PhaseTimestepOptions): void {
    const changed = this.phaseGraph.setPhaseTimestep(name, timestep, options?.maxSubsteps)
    if (!changed) return
    for (const root of this.roots.values()) root.clocks.delete(name)
  }

  /**
   * Read a phase's fixed timestep in seconds, or undefined for a per-frame phase.
   * @param {string} name - The phase to inspect
   * @returns {number | undefined} The timestep
   */
  getPhaseTimestep(name: string): number | undefined {
    return this.phaseGraph.getPhase(name)?.timestep
  }

  /**
   * The overstep of one fixed phase on one root: the fraction of its next
   * substep already banked, in [0, 1). Frame callbacks get the first fixed
   * phase's value as `state.overstep`; this is the general form for a second
   * fixed phase or for reading from outside a callback.
   * @param {string} [phase] - Fixed phase; defaults to the first in execution order
   * @param {string} [rootId] - Root; defaults to the first registered root
   * @returns {number} Overstep in [0, 1), or 0 when unknown
   */
  getOverstep(phase?: string, rootId?: string): number {
    const root = rootId ? this.roots.get(rootId) : this.roots.values().next().value
    const name = phase ?? this.phaseGraph.getFixedPhases()[0]?.name
    if (!root || !name) return 0
    return root.clocks.get(name)?.overstep ?? 0
  }

  /**
   * Check if a phase exists in the scheduler.
   * @param {string} name - The phase name to check
   * @returns {boolean} True if the phase exists
   */
  hasPhase(name: string): boolean {
    return this.phaseGraph.hasPhase(name)
  }

  //* Global Job Registration Methods (Deprecated APIs) ================================

  /**
   * Register a global job that runs once per frame (not per-root).
   * Used internally by deprecated addEffect/addAfterEffect APIs.
   * @param {'before' | 'after'} phase - When to run: 'before' all roots or 'after' all roots
   * @param {string} id - Unique identifier for this global job
   * @param {(timestamp: number) => void} callback - Function called each frame with RAF timestamp
   * @returns {() => void} Unsubscribe function to remove this global job
   * @deprecated Use useFrame with phases instead
   */
  registerGlobal(phase: 'before' | 'after', id: string, callback: (timestamp: number) => void): () => void {
    const job: GlobalJob = { id, callback }

    if (phase === 'before') {
      this.globalBeforeJobs.set(id, job)
    } else {
      this.globalAfterJobs.set(id, job)
    }

    return () => {
      if (phase === 'before') this.globalBeforeJobs.delete(id)
      else this.globalAfterJobs.delete(id)
    }
  }

  //* Idle Callback Methods (Deprecated API) ================================

  /**
   * Register an idle callback that fires when the loop stops.
   * Used internally by deprecated addTail API.
   * @param {(timestamp: number) => void} callback - Function called when loop becomes idle
   * @returns {() => void} Unsubscribe function to remove this idle callback
   * @deprecated Use demand mode with invalidate() instead
   */
  onIdle(callback: (timestamp: number) => void): () => void {
    this.idleCallbacks.add(callback)
    return () => this.idleCallbacks.delete(callback)
  }

  /**
   * Notify all registered idle callbacks.
   * Called when the loop stops in demand mode.
   * @param {number} timestamp - The RAF timestamp when idle occurred
   * @returns {void}
   * @private
   */
  private notifyIdle(timestamp: number): void {
    for (const cb of this.idleCallbacks) {
      try {
        cb(timestamp)
      } catch (error) {
        console.error('[Scheduler] Error in idle callback:', error)
      }
    }
  }

  //* Job Registration & Management Methods ================================

  /**
   * Register a job (frame callback) with a specific root.
   * This is the core registration method used by useFrame internally.
   * @param {FrameNextCallback} callback - The function to call each frame
   * @param {JobOptions & { rootId?: string; system?: boolean }} [options] - Job configuration
   * @param {string} [options.rootId] - Target root ID (defaults to first registered root)
   * @param {string} [options.id] - Unique job ID (auto-generated if not provided)
   * @param {string} [options.phase] - Execution phase (defaults to 'update')
   * @param {number} [options.priority] - Priority within phase (higher = earlier, default 0)
   * @param {number} [options.fps] - FPS throttle limit
   * @param {boolean} [options.drop] - Drop frames when behind (default true)
   * @param {boolean} [options.enabled] - Whether job is active (default true)
   * @param {boolean} [options.system] - Internal flag for system jobs (not user-facing)
   * @returns {() => void} Unsubscribe function to remove this job
   */
  register<T = FrameNextState>(
    callback: FrameCallback<T>,
    options: JobOptions & { rootId?: string; system?: boolean } = {},
  ): () => void {
    // Find the root - use provided rootId or the first registered root.
    const rootId = options.rootId
    let root = rootId ? this.roots.get(rootId) : this.roots.values().next().value

    if (!root) {
      // An explicit rootId that doesn't exist is a caller error — don't silently
      // create an ambient root under the wrong id.
      if (rootId) {
        console.warn(`[Scheduler] Root "${rootId}" not found; job not registered.`)
        return () => {}
      }
      // No host yet: lazily create the ambient root so standalone usage needs no
      // setup. A host that registers later adopts these jobs.
      // @see docs/design/ambient-root.md
      this.ensureAmbientRoot()
      root = this.roots.get(Scheduler.AMBIENT_ID)
    }

    // Guaranteed past this point; satisfies the type narrower.
    if (!root) return () => {}

    const id = options.id ?? this.generateJobId()

    // Resolve phase from options
    let phase = options.phase ?? 'update'

    // If before/after specified without explicit phase, derive one
    if (!options.phase && (options.before || options.after)) {
      phase = this.resolveConstraintPhase(options.before, options.after)
    }

    // Normalize before/after to Sets
    const before = this.normalizeConstraints(options.before)
    const after = this.normalizeConstraints(options.after)

    const job: Job = {
      id,
      callback,
      phase,
      before,
      after,
      priority: options.priority ?? 0,
      index: this.nextJobIndex++,
      fps: options.fps,
      drop: options.drop ?? true,
      enabled: options.enabled ?? true,
      system: options.system ?? false,
    }
    this.warnIfThrottledInFixedPhase(job)

    // Handle duplicate IDs (last wins)
    const replaced = root.jobs.get(id)
    if (replaced) {
      console.warn(`[useFrame] Job with id "${id}" already exists, replacing`)
      this.detachJob(root, replaced)
    } else if (this.jobRoots.has(id)) {
      // Ids are looked up globally (updateJob, pauseJob, getJobRootId), so the
      // same id on two roots makes every id-based call ambiguous.
      console.warn(
        `[Scheduler] Job id "${id}" is already registered on root "${this.jobRoots.get(id)!.id}"; ` +
          `id-based lookups will resolve to the most recent registration.`,
      )
    }

    root.jobs.set(id, job)
    this.jobRoots.set(id, root)
    this.attachJob(root, job)
    root.needsRebuild = true

    // Remove this exact job, wherever it lives by then. The owning root can
    // change after registration (ambient adoption), and the id can be reused by
    // a later registration — so neither the root nor the id alone is a safe key.
    return () => this.removeJob(job)
  }

  /**
   * Unregister a job by its ID.
   * Searches all roots if rootId is not provided.
   * @param {string} id - The job ID to unregister
   * @param {string} [rootId] - Optional root ID to search (searches all if not provided)
   * @returns {void}
   */
  unregister(id: string, rootId?: string): void {
    // Find the root containing this job
    const root = rootId ? this.roots.get(rootId) : this.findRootForJob(id)
    const job = root?.jobs.get(id)
    if (job) this.removeJob(job)
  }

  /**
   * Remove one specific job object from whichever root currently holds it.
   * A no-op if that root now holds a different job under the same id.
   * @param {Job} job - The job to remove
   * @returns {void}
   * @private
   */
  private removeJob(job: Job): void {
    const root = this.jobRoots.get(job.id)
    if (!root || root.jobs.get(job.id) !== job) return

    root.jobs.delete(job.id)
    this.detachJob(root, job)
    root.needsRebuild = true
    this.jobStateListeners.delete(job.id)
    this.jobRoots.delete(job.id)

    // If another root still carries this id (a duplicate we warned about), keep
    // it reachable by id.
    for (const other of this.roots.values()) {
      if (other.jobs.has(job.id)) {
        this.jobRoots.set(job.id, other)
        break
      }
    }
  }

  /**
   * Update a job's options dynamically.
   * Searches all roots to find the job by ID.
   * Phase/constraint changes trigger a rebuild of the sorted job list.
   * @param {string} id - The job ID to update
   * @param {Partial<JobOptions>} options - The options to update
   * @returns {void}
   */
  updateJob(id: string, options: Partial<JobOptions>): void {
    // Find the job across all roots
    const root = this.findRootForJob(id)
    const job = root?.jobs.get(id)

    if (!job || !root) return

    // Key presence, not value, decides what changes: `{ fps: undefined }` clears
    // the throttle, while a missing key leaves it alone. That lets a declarative
    // caller (useFrame) reset a field to its default by passing undefined.
    let needsRebuild = false

    const world = this.worlds.get(root)!

    if ('priority' in options) {
      const priority = options.priority ?? 0
      if (priority !== job.priority) {
        job.priority = priority
        world.dirty.add(job)
        needsRebuild = true // sort order depends on it
      }
    }
    if ('fps' in options) job.fps = options.fps
    if ('drop' in options) job.drop = options.drop ?? true

    if ('enabled' in options) {
      const enabled = options.enabled ?? true
      if (enabled !== job.enabled) {
        job.enabled = enabled
        if (enabled) resetJobTiming(job)
        needsRebuild = true
      }
    }

    // Placement: phase, or constraints that may derive one
    if ('phase' in options || 'before' in options || 'after' in options) {
      this.unwatch(world, job)
      if ('before' in options) job.before = this.normalizeConstraints(options.before)
      if ('after' in options) job.after = this.normalizeConstraints(options.after)
      this.watch(world, job)
      world.dirty.add(job)
      if ('phase' in options) {
        const phase = options.phase ?? this.resolveConstraintPhase([...job.before], [...job.after])
        if (phase !== job.phase) {
          this.detachJob(root, job)
          job.phase = phase
          this.attachJob(root, job)
        }
      }
      needsRebuild = true
    }

    if ('fps' in options || 'phase' in options) this.warnIfThrottledInFixedPhase(job)
    if (needsRebuild) root.needsRebuild = true
  }

  //* Job State Management Methods ================================

  /**
   * Check if a job is currently paused (disabled).
   * @param {string} id - The job ID to check
   * @returns {boolean} True if the job exists and is paused
   */
  isJobPaused(id: string): boolean {
    const job = this.findRootForJob(id)?.jobs.get(id)
    return job ? !job.enabled : false
  }

  /**
   * Subscribe to state changes for a specific job.
   * Listener is called when job is paused or resumed.
   * @param {string} id - The job ID to subscribe to
   * @param {() => void} listener - Callback invoked on state changes
   * @returns {() => void} Unsubscribe function
   */
  subscribeJobState(id: string, listener: () => void): () => void {
    if (!this.jobStateListeners.has(id)) {
      this.jobStateListeners.set(id, new Set())
    }
    this.jobStateListeners.get(id)!.add(listener)

    return () => {
      this.jobStateListeners.get(id)?.delete(listener)
      if (this.jobStateListeners.get(id)?.size === 0) {
        this.jobStateListeners.delete(id)
      }
    }
  }

  /**
   * Notify all listeners that a job's state has changed.
   * @param {string} id - The job ID that changed
   * @returns {void}
   * @private
   */
  private notifyJobStateChange(id: string): void {
    this.jobStateListeners.get(id)?.forEach((listener) => listener())
  }

  /**
   * Pause a job by ID (sets enabled=false).
   * Notifies any subscribed state listeners.
   * @param {string} id - The job ID to pause
   * @returns {void}
   */
  pauseJob(id: string): void {
    this.updateJob(id, { enabled: false })
    this.notifyJobStateChange(id)
  }

  /**
   * Resume a paused job by ID (sets enabled=true).
   * Resets job timing to prevent frame accumulation.
   * Notifies any subscribed state listeners.
   * @param {string} id - The job ID to resume
   * @returns {void}
   */
  resumeJob(id: string): void {
    this.updateJob(id, { enabled: true })
    this.notifyJobStateChange(id)
  }

  //* Frame Loop Control Methods ================================

  /**
   * Force the requestAnimationFrame loop to run continuously for every root,
   * clearing any paused state from a previous {@link Scheduler.stop}.
   * Root lifecycle modes resume control after stop() or the last root is removed.
   * @returns {void}
   */
  start(): void {
    this.paused = false
    this.forceRunning = true
    this.startLoop()
  }

  /**
   * Start the shared RAF driver without overriding root lifecycle selection.
   * @returns {void}
   * @private
   */
  private startLoop(): void {
    if (this.loopState.running) return

    // lastTime starts null so the first frame after a (re)start reports a zero
    // driver delta. Seeding it from performance.now() assumed that clock agrees
    // with the timestamps the driver is fed, which holds for RAF in a browser but
    // not for injected timestamps — and a bogus interval there becomes a bogus
    // delta cap, letting a waking root teleport.
    //
    // No pause compensation needed either: elapsed time is accumulated per root
    // from the deltas it actually received, so a stopped span is excluded by
    // construction rather than subtracted after the fact.
    this.loopGeneration++
    Object.assign(this.loopState, {
      running: true,
      lastTime: null,
      frameCount: 0,
      rafHandle: requestFrame(this.loop),
    })
  }

  /**
   * Stop the requestAnimationFrame loop and hold it stopped.
   *
   * Root lifecycle events — registration, unregistration, and mode changes —
   * will NOT restart the driver while stopped. Only an explicit
   * {@link Scheduler.start}, {@link Scheduler.invalidate}, or
   * {@link Scheduler.invalidateRoot} resumes it, since those are direct requests
   * for frames. Manual {@link Scheduler.step} / {@link Scheduler.stepRoot} still
   * work while stopped.
   * @returns {void}
   */
  stop(): void {
    this.paused = true
    this.forceRunning = false
    this.stopLoop()
  }

  /**
   * Stop the shared RAF driver without changing its override policy.
   * @returns {void}
   * @private
   */
  private stopLoop(): void {
    if (!this.loopState.running) return

    this.loopState.running = false
    if (this.loopState.rafHandle !== null) {
      cancelFrame(this.loopState.rafHandle)
      this.loopState.rafHandle = null
    }
  }

  /**
   * Set the frame policy for one root.
   * @param {string} rootId - Root to update
   * @param {Frameloop} mode - New frame policy
   * @returns {void}
   */
  setRootFrameloop(rootId: string, mode: Frameloop): void {
    const root = this.roots.get(rootId)
    if (!root) {
      console.warn(`[Scheduler] Root "${rootId}" not found; frameloop not updated.`)
      return
    }

    // Always reconcile, even when the mode is unchanged, so this can never leave
    // the driver out of sync with aggregate root state.
    this.applyRootFrameloop(root, mode)
    this.reconcileLoop()
  }

  /**
   * Set one root's preferred execution order. Lower runs first among roots whose
   * hard before/after constraints allow either to run.
   *
   * Registration order alone isn't stable — Suspense, conditional rendering, and
   * remounts can reverse it — so roots that share a renderer and must draw in a
   * fixed sequence should say so explicitly.
   * @param {string} rootId - Root to update
   * @param {number} order - New order value (default for roots is 0)
   * @returns {void}
   */
  setRootOrder(rootId: string, order: number): void {
    const root = this.roots.get(rootId)
    if (!root) {
      console.warn(`[Scheduler] Root "${rootId}" not found; order not updated.`)
      return
    }

    if (root.order === order) return
    root.order = order
    this.rootsNeedSort = true
  }

  /**
   * Replace one root's hard ordering constraints.
   * Missing target ids remain dormant and resolve if that root registers later.
   * @param {string} rootId - Root to update
   * @param {Pick<RootOptions, 'before' | 'after'>} constraints - New constraints
   * @returns {void}
   */
  setRootConstraints(rootId: string, constraints: Pick<RootOptions, 'before' | 'after'>): void {
    const root = this.roots.get(rootId)
    if (!root) {
      console.warn(`[Scheduler] Root "${rootId}" not found; constraints not updated.`)
      return
    }

    const before = this.normalizeConstraints(constraints.before)
    const after = this.normalizeConstraints(constraints.after)
    if (this.constraintSetsEqual(root.before, before) && this.constraintSetsEqual(root.after, after)) return

    root.before = before
    root.after = after
    this.rootsNeedSort = true
  }

  /**
   * Hand each root's order and constraints to the root order. Constraints name
   * roots, and only those that exist are passed, so one naming a root that has
   * not registered yet stays dormant and silent until it does. Directed solves
   * lazily, so this costs nothing per frame unless something changed.
   * @returns {void}
   * @private
   */
  private syncRootOrder(): void {
    if (!this.rootsNeedSort) return
    this.rootsNeedSort = false

    for (const root of this.roots.values()) {
      const world = this.worlds.get(root)!
      this.rootOrder.update(world.tick, {
        id: root.id,
        priority: -root.order,
        before: this.existingRoots(root.before, root.id),
        after: this.existingRoots(root.after, root.id),
        policy: world.gate,
      })
    }
  }

  private existingRoots(ids: Set<string>, self: string): string[] {
    const result: string[] = []
    for (const id of ids) if (id !== self && this.roots.has(id)) result.push(id)
    return result
  }

  /**
   * Request frames for every demand root.
   * Each root owns an independent pending count capped at 60.
   * @param {number} [frames=1] - Number of frames to request
   * @param {boolean} [stackFrames=false] - Whether to add frames to existing pending count
   *   - `false` (default): Sets pending frames to the specified value (replaces existing count)
   *   - `true`: Adds frames to existing pending count (useful for accumulating invalidations)
   * @returns {void}
   * @example
   * // Request a single frame render
   * scheduler.invalidate();
   *
   * @example
   * // Request 5 frames (e.g., for animations)
   * scheduler.invalidate(5);
   *
   * @example
   * // Set pending frames to exactly 3 (don't stack with existing)
   * scheduler.invalidate(3, false);
   *
   * @example
   * // Add 2 more frames to existing pending count
   * scheduler.invalidate(2, true);
   */
  invalidate(frames: number = 1, stackFrames: boolean = false): void {
    let invalidated = false

    for (const root of this.roots.values()) {
      if (root.frameloop !== 'demand') continue
      this.requestRootFrames(root, frames, stackFrames)
      invalidated = true
    }

    if (!invalidated) return

    // An explicit frame request overrides a previous stop().
    this.paused = false
    this.reconcileLoop()
  }

  /**
   * Request frames for one demand root.
   * @param {string} rootId - Root to invalidate
   * @param {number} [frames=1] - Number of frames to request
   * @param {boolean} [stackFrames=false] - Whether to add to the pending count
   * @returns {void}
   */
  invalidateRoot(rootId: string, frames: number = 1, stackFrames: boolean = false): void {
    const root = this.roots.get(rootId)
    if (!root) {
      console.warn(`[Scheduler] Root "${rootId}" not found; invalidation ignored.`)
      return
    }
    if (root.frameloop !== 'demand') return

    this.requestRootFrames(root, frames, stackFrames)
    // An explicit frame request overrides a previous stop().
    this.paused = false
    this.reconcileLoop()
  }

  /**
   * Reset timing state for deterministic testing.
   * Preserves jobs and roots but clears the driver's frame counters and every
   * root's accumulated time, so the next frame starts from zero.
   * @returns {void}
   */
  resetTiming(): void {
    this.loopState.lastTime = null
    this.loopState.lastFrameDelta = null
    this.loopState.frameCount = 0
    this.loopState.elapsedTime = 0

    for (const root of this.roots.values()) {
      root.lastTickTime = null
      root.accumulatedTime = 0
      root.clocks.clear()
    }
  }

  //* Manual Stepping Methods ================================

  /**
   * Manually execute a single frame for all roots.
   * Useful for frameloop='never' mode or testing scenarios.
   * @param {number} [timestamp] - Optional timestamp (defaults to performance.now())
   * @returns {void}
   * @example
   * // Manual control mode
   * scheduler.frameloop = 'never';
   * scheduler.step(); // Execute one frame
   */
  step(timestamp?: number): void {
    const now = timestamp ?? performance.now()
    this.executeFrame(now)
  }

  /**
   * Manually execute a single frame for ONE root, leaving its siblings untouched.
   *
   * This is the targeted form of {@link Scheduler.step}, for hosts driving a
   * `never` root from their own loop (e.g. a WebXR animation loop) while other
   * roots stay on the shared RAF driver — stepping all roots there would tick
   * those siblings twice per frame.
   *
   * Like `step()`, it runs global before/after jobs and does NOT consume a
   * pending demand frame. Unlike the global step, it leaves the shared driver's
   * timestamp, elapsed time, and frame count untouched.
   * @param {string} rootId - The root to execute
   * @param {number} [timestamp] - Optional timestamp (defaults to performance.now())
   * @returns {void}
   * @example
   * scheduler.registerRoot('xr', { frameloop: 'never' })
   * renderer.xr.setAnimationLoop((time) => scheduler.stepRoot('xr', time))
   */
  stepRoot(rootId: string, timestamp?: number): void {
    const root = this.roots.get(rootId)
    if (!root) {
      console.warn(`[Scheduler] Root "${rootId}" not found; step ignored.`)
      return
    }

    this.executeFrame(timestamp ?? performance.now(), [root], false)
  }

  /**
   * Manually execute a single job by its ID.
   * Useful for testing individual job callbacks in isolation.
   * @param {string} id - The job ID to step
   * @param {number} [timestamp] - Optional timestamp (defaults to performance.now())
   * @returns {void}
   */
  stepJob(id: string, timestamp?: number): void {
    // Find the job and its root
    const root = this.findRootForJob(id)
    const job = root?.jobs.get(id)

    if (!job || !root) {
      console.warn(`[Scheduler] Job "${id}" not found`)
      return
    }

    const now = timestamp ?? performance.now()
    const driverDelta = this.loopState.lastTime !== null ? (now - this.loopState.lastTime) / 1000 : 0
    // Reported, not committed: stepping one job in isolation must not advance the
    // root's frame clock and shrink the delta its next real frame receives. In a
    // fixed phase the job gets exactly one substep and the clock is untouched.
    const timestep = this.phaseGraph.getPhase(job.phase)?.timestep
    const clock = timestep !== undefined ? root.clocks.get(job.phase) : undefined
    const delta = timestep ?? this.computeRootDelta(root, now, driverDelta)
    const providedState = root.getState?.() ?? {}

    const frameState = {
      ...providedState,
      time: now,
      delta,
      elapsed: timestep !== undefined ? (clock?.substeps ?? 0) * timestep : root.accumulatedTime,
      frame: this.loopState.frameCount,
      overstep: this.getOverstep(undefined, root.id),
    } as FrameNextState

    try {
      job.callback(frameState, delta)
    } catch (error) {
      this.reportJobError(root, job.id, error)
    }
  }

  //* Core Loop Execution Methods ================================

  /**
   * Main RAF loop callback.
   * Executes frame, handles demand mode, and schedules next frame.
   * @param {number} timestamp - RAF timestamp in milliseconds
   * @returns {void}
   * @private
   */
  private loop = (timestamp: number): void => {
    if (!this.loopState.running) return
    const generation = this.loopGeneration

    this.executeFrame(timestamp, this.forceRunning ? 'all' : 'automatic')
    // A callback may have stopped the driver, or stopped and restarted it. In
    // the latter case the restart already requested its own frame — this
    // invocation belongs to the old loop and must not schedule another.
    if (!this.loopState.running || generation !== this.loopGeneration) return

    if (!this.forceRunning && !this.hasAutomaticWork()) {
      this.notifyIdle(timestamp)
      this.stopLoop()
      return
    }

    // Schedule next frame
    this.loopState.rafHandle = requestFrame(this.loop)
  }

  /**
   * Execute a single frame across a selection of roots.
   * Order: globalBefore → each root's jobs → globalAfter
   * @param {number} timestamp - RAF timestamp in milliseconds
   * @param {'all' | 'automatic' | RootEntry[]} [execution] - Which roots run:
   *   every root, only those with automatic work, or an explicit list.
   * @param {boolean} [advanceDriver=true] - Whether this frame advances shared driver timing.
   * @returns {void}
   * @private
   */
  private executeFrame(
    timestamp: number,
    execution: 'all' | 'automatic' | RootEntry[] = 'all',
    advanceDriver: boolean = true,
  ): void {
    // Snapshot root eligibility at the frame boundary so callback invalidations
    // cannot make later roots run in the same frame. Each selected root is
    // stamped with this frame's token, and the root order is an immutable
    // schedule, so an in-flight frame keeps running its own snapshot.
    const token = ++this.frame.token
    if (execution === 'automatic') this.selectAutomaticRoots(token)
    else if (execution === 'all') for (const root of this.roots.values()) this.worlds.get(root)!.selected = token
    const frameRoots = Array.isArray(execution) ? execution : []

    let driverDelta: number

    if (advanceDriver) {
      // RAF provides ms; root callbacks receive seconds for legacy THREE.Clock parity.
      const deltaMs = this.loopState.lastTime !== null ? timestamp - this.loopState.lastTime : 0
      driverDelta = deltaMs / 1000

      this.loopState.lastTime = timestamp
      this.loopState.frameCount++
      this.loopState.elapsedTime += deltaMs

      // Keep the last real interval across RAF restarts. A restart intentionally
      // clears lastTime to exclude the stopped span, but waking roots still need
      // the same self-tuned default cap they had before the driver stopped.
      if (driverDelta > 0) this.loopState.lastFrameDelta = driverDelta
    } else {
      // A targeted step is driven independently of the shared RAF. Its root still
      // receives a useful manual-step delta, but no shared timing field changes,
      // so an interleaved stepRoot cannot shorten a sibling's next RAF interval.
      const previousRootTime = frameRoots[0]?.lastTickTime ?? null
      driverDelta = previousRootTime !== null ? (timestamp - previousRootTime) / 1000 : 0
    }

    // 1. Run globalBefore jobs (addEffect)
    this.runGlobalJobs(this.globalBeforeJobs, timestamp)

    // 2. Run the selected roots in root order
    if (Array.isArray(execution)) {
      for (const root of frameRoots) {
        // A preceding callback may have removed a root after the frame snapshot.
        if (this.roots.get(root.id) !== root) continue
        this.tickRoot(root, timestamp, driverDelta)
      }
    } else {
      this.syncRootOrder()
      this.frame.timestamp = timestamp
      this.frame.driverDelta = driverDelta
      this.rootOrder.run(this.frame)
    }

    // 3. Run globalAfter jobs (addAfterEffect)
    this.runGlobalJobs(this.globalAfterJobs, timestamp)
  }

  /**
   * Run all global jobs from a job map.
   * Catches and logs errors without stopping execution.
   * @param {Map<string, GlobalJob>} jobs - The global jobs map to execute
   * @param {number} timestamp - RAF timestamp in milliseconds
   * @returns {void}
   * @private
   */
  private runGlobalJobs(jobs: Map<string, GlobalJob>, timestamp: number): void {
    for (const job of jobs.values()) {
      try {
        job.callback(timestamp)
      } catch (error) {
        console.error(`[Scheduler] Error in global job "${job.id}":`, error)
      }
    }
  }

  /**
   * Execute all jobs for a single root in sorted order.
   * Rebuilds sorted job list if needed, then dispatches each job.
   * Errors are caught and dispatched to the root's error handler.
   * @param {RootEntry} root - The root entry to tick
   * @param {number} timestamp - RAF timestamp in milliseconds
   * @param {number} driverDelta - Time since the driver's last frame in seconds
   * @returns {void}
   * @private
   */
  private tickRoot(root: RootEntry, timestamp: number, driverDelta: number): void {
    const world = this.worlds.get(root)!
    if (root.needsRebuild || world.version !== this.phaseGraph.version) this.syncWorld(root, world)

    const delta = this.computeRootDelta(root, timestamp, driverDelta)
    root.lastTickTime = timestamp
    root.accumulatedTime += delta

    // Advance every fixed clock before any job runs, so a job in any phase reads
    // this frame's overstep, not last frame's.
    const fixedPhases = this.phaseGraph.getFixedPhases()
    for (const phase of fixedPhases) this.advanceClock(root, phase.name, phase.timestep!, phase.maxSubsteps, delta)
    const overstep = fixedPhases.length > 0 ? root.clocks.get(fixedPhases[0].name)!.overstep : 0

    const providedState = root.getState?.() ?? {}

    // Build frame state. delta/elapsed belong to this root; time/frame are the
    // driver's, shared by every root running on the same frame.
    const frameState = {
      ...providedState,
      time: timestamp,
      delta,
      elapsed: root.accumulatedTime,
      frame: this.loopState.frameCount,
      overstep,
    } as FrameNextState

    // Directed runs the phases in order, repeating a fixed phase once per owed
    // substep, and each job behind its own policies.
    world.scheduler.run(frameState)
  }

  /**
   * Bank this frame's delta into one fixed clock and decide how many substeps
   * it owes. Surplus beyond `maxSubsteps` is dropped (keeping the sub-step
   * fraction) so a stall costs one slow frame, not a spiral of longer ones.
   * @see docs/superpowers/specs/2026-09-26-fixed-timestep-design.md
   * @param {RootEntry} root - The root whose clock advances
   * @param {string} phase - The fixed phase
   * @param {number} timestep - Seconds per substep
   * @param {number} maxSubsteps - Cap on substeps this frame
   * @param {number} delta - The root delta for this tick, in seconds
   * @returns {void}
   * @private
   */
  private advanceClock(root: RootEntry, phase: string, timestep: number, maxSubsteps: number, delta: number): void {
    let clock = root.clocks.get(phase)
    if (!clock) {
      clock = { accumulator: 0, substeps: 0, pending: 0, overstep: 0 }
      root.clocks.set(phase, clock)
    }

    clock.accumulator += delta
    let pending = Math.floor((clock.accumulator + TIMESTEP_EPSILON) / timestep)
    if (pending < 0) pending = 0

    const overflow = pending > maxSubsteps
    if (overflow) pending = maxSubsteps
    clock.accumulator -= pending * timestep
    if (overflow && clock.accumulator >= timestep) clock.accumulator %= timestep

    clock.pending = pending
    clock.overstep = Math.min(0.999999, Math.max(0, clock.accumulator / timestep))
  }

  /**
   * `fps` throttles by wall clock, which has no coherent meaning inside a fixed
   * clock; a job placed in a fixed phase with `fps` set is warned and runs every
   * substep.
   * @param {Job} job - The job to check
   * @returns {void}
   * @private
   */
  private warnIfThrottledInFixedPhase(job: Job): void {
    if (job.fps === undefined || this.phaseGraph.getPhase(job.phase)?.timestep === undefined) return
    console.warn(
      `[Scheduler] Job "${job.id}": fps is ignored in the fixed phase "${job.phase}"; it runs every substep.`,
    )
  }

  /**
   * Compute the delta a root should receive this tick.
   *
   * Measured from the root's own last tick, so a root that skipped frames isn't
   * told it ran continuously — then capped, so one that slept resumes instead of
   * fast-forwarding. The cap defaults to a single driver frame, which makes this
   * identical to the driver delta for any root that runs every frame, and
   * self-tunes across refresh rates. The most recent positive driver interval is
   * retained across RAF restarts so a wake frame does not collapse to zero.
   * `maxDelta: Infinity` opts into wall-clock catch-up.
   * @param {RootEntry} root - The root about to tick
   * @param {number} timestamp - Frame timestamp in milliseconds
   * @param {number} driverDelta - Time since the driver's last frame in seconds
   * @returns {number} Delta in seconds, never negative
   * @private
   */
  private computeRootDelta(root: RootEntry, timestamp: number, driverDelta: number): number {
    if (root.lastTickTime === null) return 0

    const rawDelta = (timestamp - root.lastTickTime) / 1000
    const defaultMaxDelta = driverDelta > 0 ? driverDelta : (this.loopState.lastFrameDelta ?? 0)
    return Math.max(0, Math.min(rawDelta, root.maxDelta ?? defaultMaxDelta))
  }

  /**
   * Apply a root mode without reconciling the shared driver.
   *
   * Entering demand does NOT grant a frame: a demand root draws only when
   * invalidated, whether it was registered in demand mode or switched into it.
   * Hosts that need a frame on the transition should call
   * {@link Scheduler.invalidateRoot} themselves. Leaving demand clears pending
   * frames so stale work can't run on a later return.
   * @param {RootEntry} root - Root to update
   * @param {Frameloop} mode - New frame policy
   * @returns {boolean} Whether the root changed
   * @private
   */
  private applyRootFrameloop(root: RootEntry, mode: Frameloop): boolean {
    if (root.frameloop === mode) return false

    root.frameloop = mode
    if (mode !== 'demand') root.pendingFrames = 0
    return true
  }

  /**
   * Update one root's pending-frame count.
   * @param {RootEntry} root - Demand root to invalidate
   * @param {number} frames - Requested frame count
   * @param {boolean} stackFrames - Add to or replace the current count
   * @returns {void}
   * @private
   */
  private requestRootFrames(root: RootEntry, frames: number, stackFrames: boolean): void {
    const baseFrames = stackFrames ? root.pendingFrames : 0
    root.pendingFrames = Math.min(60, Math.max(0, baseFrames + frames))
  }

  /**
   * Check whether a root should execute on an automatically driven frame.
   * @param {RootEntry} root - Root to inspect
   * @returns {boolean} True when the root has automatic work
   * @private
   */
  private shouldTickRoot(root: RootEntry): boolean {
    return root.frameloop === 'always' || (root.frameloop === 'demand' && root.pendingFrames > 0)
  }

  /**
   * Select the roots eligible for an automatic frame and consume demand tokens.
   * @param {number} token - The frame being selected for
   * @returns {void}
   * @private
   */
  private selectAutomaticRoots(token: number): void {
    for (const root of this.roots.values()) {
      if (!this.shouldTickRoot(root)) continue
      if (root.frameloop === 'demand') root.pendingFrames--
      this.worlds.get(root)!.selected = token
    }
  }

  /**
   * Check whether any root requires the shared RAF driver.
   * @returns {boolean} True when automatic work exists
   * @private
   */
  private hasAutomaticWork(): boolean {
    for (const root of this.roots.values()) {
      if (this.shouldTickRoot(root)) return true
    }
    return false
  }

  /**
   * Start or stop the shared RAF driver from aggregate root state.
   * No-op while paused by an explicit {@link Scheduler.stop}, so routine
   * lifecycle events can't silently resurrect a stopped driver.
   * @returns {void}
   * @private
   */
  private reconcileLoop(): void {
    if (this.paused) return
    if (this.forceRunning || this.hasAutomaticWork()) this.startLoop()
    else this.stopLoop()
  }

  //* Directed Wiring ================================

  /**
   * Give a new root its directed scheduler and a unit in the root order. The
   * unit runs only on frames that selected the root, and only while the root
   * is still registered, so a root removed mid-frame does not run again.
   * @param {RootEntry} root - The root just registered
   * @returns {void}
   * @private
   */
  private createWorld(root: RootEntry): void {
    const world: World = {
      scheduler: new Directed<FrameNextState>(),
      phases: new Map(),
      version: -1,
      tick: (frame) => this.tickRoot(root, frame.timestamp, frame.driverDelta),
      gate: when<FrameContext>(() => world.selected === this.frame.token && this.roots.get(root.id) === root),
      selected: 0,
      dirty: new Set(),
      waiting: new Map(),
    }

    this.worlds.set(root, world)
    this.tickRoots.set(world.tick, root)
    this.rootOrder.add(world.tick, { id: root.id, priority: -root.order, policy: world.gate })
    this.syncPhases(root, world)
  }

  /**
   * Bring a root up to date before it runs: its phases, then the placement of
   * any job that changed.
   * @param {RootEntry} root - The root about to tick
   * @param {World} world - Its directed scheduler
   * @returns {void}
   * @private
   */
  private syncWorld(root: RootEntry, world: World): void {
    this.syncPhases(root, world)
    if (!root.needsRebuild) return
    root.needsRebuild = false

    // Only jobs that changed, or that name something that came or went.
    for (const job of world.dirty) {
      if (root.jobs.get(job.id) === job) this.placeJob(world, root, job)
    }
    world.dirty.clear()
  }

  /**
   * Add the phases the graph gained to a root, in graph order, and match each
   * phase to its timestep. A new phase goes between the nearest phases the root
   * already has, so phases always run in graph order.
   * @param {RootEntry} root - The root to update
   * @param {World} world - Its directed scheduler
   * @returns {void}
   * @private
   */
  private syncPhases(root: RootEntry, world: World): void {
    if (world.version === this.phaseGraph.version) return
    const names = this.phaseGraph.getOrderedPhases()
    let previous: string | undefined

    for (let i = 0; i < names.length; i++) {
      if (!world.phases.has(names[i])) {
        let next: string | undefined
        for (let j = i + 1; j < names.length && next === undefined; j++) {
          if (world.phases.has(names[j])) next = names[j]
        }
        this.addPhaseStage(root, world, names[i], previous, next)
        this.wake(root, world, names[i])
      }
      previous = names[i]
    }

    for (const [name, phase] of world.phases) this.syncFixed(root, world, name, phase)
    world.version = this.phaseGraph.version
  }

  /**
   * The phase a job runs in. A phase the graph does not know runs after every
   * phase it does.
   * @private
   */
  private phaseOf(root: RootEntry, world: World, name: string): Phase {
    const phase = world.phases.get(name)
    if (phase) return phase
    const names = this.phaseGraph.getOrderedPhases()
    const added = this.addPhaseStage(root, world, name, names[names.length - 1], undefined)
    this.syncFixed(root, world, name, added)
    return added
  }

  /**
   * A phase is a stage of the root's scheduler, so its jobs run uninterrupted.
   * While fixed it repeats as a block, once per owed substep, and its first job
   * advances the substep clock and state.
   * @private
   */
  private addPhaseStage(root: RootEntry, world: World, name: string, after?: string, before?: string): Phase {
    const timestep = () => this.phaseGraph.getPhase(name)?.timestep ?? 0
    const phase: Phase = {
      after,
      before,
      fixed: false,
      substeps: repeat(() => root.clocks.get(name)?.pending ?? 0),
      substep: {} as FrameNextState,
      advance: (frame) => {
        const clock = root.clocks.get(name)
        if (!clock) return
        clock.substeps++
        // One state object for every substep; only `elapsed` moves between them.
        Object.assign(phase.substep, frame)
        phase.substep.delta = timestep()
        phase.substep.elapsed = clock.substeps * timestep()
      },
    }

    world.phases.set(name, phase)
    world.scheduler.createStage(name, { after, before })
    return phase
  }

  /** Match a phase, and the jobs in it, to whether the graph gives it a fixed timestep. */
  private syncFixed(root: RootEntry, world: World, name: string, phase: Phase): void {
    const fixed = this.isFixed(name)
    if (fixed === phase.fixed) return

    phase.fixed = fixed
    world.scheduler.updateStage(name, {
      after: phase.after,
      before: phase.before,
      policy: fixed ? phase.substeps : undefined,
    })
    if (fixed) world.scheduler.add(phase.advance, { stage: name, priority: FIRST })
    else world.scheduler.remove(phase.advance)

    for (const job of root.jobs.values()) {
      if (job.phase !== name) continue
      const unit = this.jobUnits.get(job)!
      unit.fixed = fixed
      unit.substep = fixed ? phase.substep : undefined
    }
  }

  private isFixed(phase: string): boolean {
    return this.phaseGraph.getPhase(phase)?.timestep !== undefined
  }

  /**
   * Add a job to its phase in a root. Its constraints are placed when the root
   * next syncs, since they resolve against the other jobs of the root.
   * @private
   */
  private attachJob(root: RootEntry, job: Job): void {
    const world = this.worlds.get(root)!
    this.syncPhases(root, world)

    const phase = this.phaseOf(root, world, job.phase)
    const unit = this.jobUnit(job)
    unit.fixed = phase.fixed
    unit.substep = phase.fixed ? phase.substep : undefined
    unit.priority = job.priority
    unit.before = []
    unit.after = []

    world.scheduler.add(unit.run, { id: job.id, stage: job.phase, priority: job.priority })
    this.watch(world, job)
    world.dirty.add(job)
    this.wake(root, world, job.id)
  }

  private detachJob(root: RootEntry, job: Job): void {
    const world = this.worlds.get(root)
    const unit = this.jobUnits.get(job)
    if (!world || !unit) return

    world.scheduler.remove(unit.run)
    this.unwatch(world, job)
    world.dirty.delete(job)
    this.wake(root, world, job.id)
  }

  /** Marks the jobs that name an id to be placed again, now that it came or went. */
  private wake(root: RootEntry, world: World, id: string): void {
    const waiting = world.waiting.get(id)
    if (waiting === undefined) return

    for (const job of waiting) world.dirty.add(job)
    root.needsRebuild = true
  }

  private watch(world: World, job: Job): void {
    for (const ids of [job.before, job.after]) {
      for (const id of ids) {
        let waiting = world.waiting.get(id)
        if (waiting === undefined) world.waiting.set(id, (waiting = new Set()))
        waiting.add(job)
      }
    }
  }

  private unwatch(world: World, job: Job): void {
    for (const ids of [job.before, job.after]) {
      for (const id of ids) world.waiting.get(id)?.delete(job)
    }
  }

  /**
   * A job as directed runs it. It applies `enabled` and `fps` with the throttle
   * state the job keeps, and sends errors to the root that owns it. Made once,
   * so it follows the job across roots.
   *
   * These are policies in spirit, but they live in the runnable. Every job runs
   * every frame, and in a nested schedule each policy layer costs one more call
   * per job that the engine cannot inline. Folded in, a job costs one call.
   * @private
   */
  private jobUnit(job: Job): JobUnit {
    const known = this.jobUnits.get(job)
    if (known) return known

    const unit: JobUnit = {
      run: (state) => {
        // fps has no meaning inside a fixed clock (warned at registration);
        // only `enabled` gates a substep.
        if (unit.fixed ? !job.enabled : !shouldRun(job, state.time)) return

        try {
          if (unit.substep !== undefined) {
            job.callback(unit.substep, unit.substep.delta)
            return
          }

          if (!job.fps) {
            job.callback(state, state.delta)
            return
          }

          // A throttled job skips frames, so the root delta understates how much
          // time passed for it — an fps:30 job in a 60fps root would be told 16ms
          // every 33ms and run at half speed. Differencing the root's accumulated
          // time gives the real interval, and inherits the root's sleep cap for
          // free. Only throttled jobs need this: an unthrottled job runs on every
          // root tick, so its interval IS the root delta — and differencing it
          // would reintroduce float rounding, making `jobDelta !== delta` on most
          // frames and forcing a fresh state copy per job per frame.
          let delta = state.delta
          if (job.lastRunElapsed !== undefined) delta = state.elapsed - job.lastRunElapsed
          job.lastRunElapsed = state.elapsed
          job.callback(delta !== state.delta ? ({ ...state, delta } as FrameNextState) : state, delta)
        } catch (error) {
          const root = this.jobRoots.get(job.id)
          if (root) this.reportJobError(root, job.id, error)
        }
      },
      fixed: false,
      substep: undefined,
      priority: job.priority,
      before: [],
      after: [],
    }

    this.jobUnits.set(job, unit)
    return unit
  }

  /**
   * Hand directed a job's priority and constraints. A constraint naming a phase
   * or a job of this root is real, wherever it is: phases run uninterrupted, so
   * one naming another phase orders against that whole phase, and one the phase
   * order contradicts is refused as a cycle. A constraint naming nothing yet is
   * left out until that job registers, so it waits without warnings.
   * @private
   */
  private placeJob(world: World, root: RootEntry, job: Job): void {
    const unit = this.jobUnits.get(job)!
    const before = this.knownTargets(world, root, job, job.before)
    const after = this.knownTargets(world, root, job, job.after)

    if (unit.priority === job.priority && sameIds(unit.before, before) && sameIds(unit.after, after)) return

    unit.priority = job.priority
    unit.before = before
    unit.after = after
    world.scheduler.update(unit.run, { id: job.id, stage: job.phase, priority: job.priority, before, after })
  }

  private knownTargets(world: World, root: RootEntry, job: Job, ids: Set<string>): string[] {
    const result: string[] = []
    for (const id of ids) if (id !== job.id && (world.phases.has(id) || root.jobs.has(id))) result.push(id)
    return result
  }

  //* Debug & Inspection Methods ================================

  /**
   * Get the total number of registered jobs across all roots.
   * Includes both per-root jobs and global before/after jobs.
   * @returns {number} Total job count
   */
  getJobCount(): number {
    let count = 0
    for (const root of this.roots.values()) {
      count += root.jobs.size
    }
    return count + this.globalBeforeJobs.size + this.globalAfterJobs.size
  }

  /**
   * Get all registered job IDs across all roots.
   * Includes both per-root jobs and global before/after jobs.
   * @returns {string[]} Array of all job IDs
   */
  getJobIds(): string[] {
    const ids: string[] = []
    for (const root of this.roots.values()) {
      ids.push(...root.jobs.keys())
    }
    ids.push(...this.globalBeforeJobs.keys())
    ids.push(...this.globalAfterJobs.keys())
    return ids
  }

  /**
   * Get the number of registered roots.
   * @returns {number} Number of registered roots
   */
  getRootCount(): number {
    return this.roots.size
  }

  /**
   * Get all registered root IDs in execution order.
   * With no explicit order or constraints this is registration order.
   * @returns {string[]} Array of root IDs
   */
  getRootIds(): string[] {
    this.syncRootOrder()
    return this.rootOrder.build().runnables.map((tick) => this.tickRoots.get(tick as Runnable<FrameContext>)!.id)
  }

  /**
   * Read one root's lifecycle mode.
   * @param {string} rootId - The root to inspect
   * @returns {Frameloop | undefined} The mode, or undefined if the root is unknown
   */
  getRootFrameloop(rootId: string): Frameloop | undefined {
    return this.roots.get(rootId)?.frameloop
  }

  /**
   * Find which root currently owns a job.
   *
   * Resolve this at call time rather than caching it: ambient-root adoption
   * moves jobs between roots, so an id captured at registration goes stale.
   * @param {string} jobId - The job to look up
   * @returns {string | undefined} The owning root ID, or undefined if not found
   * @see docs/design/ambient-root.md
   */
  getJobRootId(jobId: string): string | undefined {
    return this.findRootForJob(jobId)?.id
  }

  /**
   * Check if any user (non-system) jobs are registered in a specific phase.
   * Used by the default render job to know if a user has taken over rendering.
   *
   * @param phase The phase to check
   * @param rootId Optional root ID to check (checks all roots if not provided)
   * @returns true if any user jobs exist in the phase
   */
  hasUserJobsInPhase(phase: string, rootId?: string): boolean {
    const rootsToCheck = rootId ? [this.roots.get(rootId)].filter(Boolean) : Array.from(this.roots.values())

    // Early return pattern: stops iteration as soon as a match is found
    return rootsToCheck.some((root) => {
      if (!root) return false
      // Check if any job in this root matches criteria
      for (const job of root.jobs.values()) {
        if (job.phase === phase && !job.system && job.enabled) return true
      }
      return false
    })
  }

  //* Utility Methods ================================

  /**
   * Find the root entry containing a job.
   * @param {string} jobId - The job ID to search for
   * @returns {RootEntry | undefined} The owning root, or undefined if not found
   * @private
   */
  private findRootForJob(jobId: string): RootEntry | undefined {
    return this.jobRoots.get(jobId)
  }

  /**
   * Generate a unique root ID for automatic root registration.
   * @returns {string} A unique root ID in the format 'root_N'
   */
  generateRootId(): string {
    return `root_${this.nextRootIndex++}`
  }

  /**
   * Generate a job id that is unique for the lifetime of this scheduler.
   *
   * Public so hosts can mint ids that are unique across React roots: React's
   * `useId` is only unique within one root, so two canvases can hand two jobs
   * the same id. Job ids never reach markup, so nothing needs them to match
   * between server and client.
   * @returns {string} A unique job ID in the format 'job_N'
   */
  generateJobId(): string {
    return `job_${this.nextGeneratedJobId++}`
  }

  /**
   * Derive the phase for a job that declared `before`/`after` without one.
   *
   * Three tiers, because the target can be either kind of name:
   * 1. A **phase** — auto-generate the `before:`/`after:` slot around it.
   * 2. A **job id** — adopt that job's phase and let the sorter's job-to-job
   *    ordering position them within it.
   * 3. Neither — warn and default to `update`.
   *
   * Tier 3 previously fell through to the phase graph, which appended an invented
   * phase to the end of the global order: the job ran after `finish` instead of
   * where it asked, and the junk phase persisted for every root.
   * @param {string | string[]} [before] - Before constraint(s)
   * @param {string | string[]} [after] - After constraint(s)
   * @returns {string} The phase to place this job in
   * @private
   */
  private resolveConstraintPhase(before?: string | string[], after?: string | string[]): string {
    // Mirror PhaseGraph's precedence: the first `before` wins, else the first `after`.
    const first = (value?: string | string[]) => (Array.isArray(value) ? value[0] : value)
    const target = first(before) ?? first(after)
    if (!target) return 'update'

    if (this.phaseGraph.hasPhase(target)) {
      return this.phaseGraph.resolveConstraintPhase(before, after)
    }

    const targetJob = this.findRootForJob(target)?.jobs.get(target)
    if (targetJob) return targetJob.phase

    console.warn(
      `[Scheduler] "${target}" is neither a phase nor a registered job; ` +
        `defaulting to the "update" phase. Register the target first, or pass an explicit phase.`,
    )
    return 'update'
  }

  /**
   * Normalize before/after constraints to a Set.
   * Handles undefined, single string, or array inputs.
   * @param {string | string[] | undefined} value - The constraint value(s)
   * @returns {Set<string>} Normalized Set of constraint strings
   * @private
   */
  private normalizeConstraints(value?: string | string[]): Set<string> {
    if (!value) return new Set()
    if (Array.isArray(value)) return new Set(value)
    return new Set([value])
  }

  /** Compare normalized constraint sets without depending on insertion order. */
  private constraintSetsEqual(left: Set<string>, right: Set<string>): boolean {
    if (left.size !== right.size) return false
    for (const value of left) {
      if (!right.has(value)) return false
    }
    return true
  }
}

//* Export Global Scheduler Getter ==============================

/**
 * Get the global scheduler instance.
 * Creates one if it doesn't exist.
 */
export const getScheduler = (): Scheduler => Scheduler.get()

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}
