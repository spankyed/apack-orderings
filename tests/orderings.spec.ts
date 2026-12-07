import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClockClosedError, everyOrder, explore, replay, sample, type Clock, type RunRecord, type Scenario } from '../src/index.ts'

/** Two lanes of two things each, and the order they ran in. `seen` collects every order run. */
const twoByTwo = (seen: string[], fails?: string): Scenario => (schedule) => {
  const ran: string[] = []
  schedule.does('x', ['1', () => { ran.push('x1') }], ['2', () => { ran.push('x2') }])
  schedule.does('y', ['1', () => { ran.push('y1') }], ['2', () => { ran.push('y2') }])
  return () => {
    seen.push(ran.join(' '))
    if (ran.join(' ') === fails) throw new Error('this order fails')
  }
}

describe('explore and everyOrder', () => {
  it('runs every interleaving once while preserving each lane order and freezing schedule and clock', async () => {
    const seen: string[] = []
    const explored = await explore((schedule) => {
      expect(Object.isFrozen(schedule)).toBe(true)
      expect(Object.isFrozen(schedule.clock)).toBe(true)
      return twoByTwo(seen)(schedule)
    })
    expect(explored).toEqual({ orderings: 6, complete: true })
    expect(new Set(seen).size).toBe(6)
    for (const order of seen) {
      expect(order.indexOf('x1')).toBeLessThan(order.indexOf('x2'))
      expect(order.indexOf('y1')).toBeLessThan(order.indexOf('y2'))
    }
  })

  it('handles asymmetric dynamic branching across orderings', async () => {
    const asymmetric: string[] = []
    const count = await everyOrder((schedule) => {
      const log: string[] = []
      schedule.does('a', ['go', () => {
        log.push('a')
        if (log.length === 1) schedule.does('extra', ['step', () => { log.push('extra') }])
      }])
      schedule.does('b', ['go', () => { log.push('b') }])
      return () => { asymmetric.push(log.join(',')) }
    })
    expect(count).toBe(3)
    expect(asymmetric.sort()).toEqual(['a,b,extra', 'a,extra,b', 'b,a'])
  })

  it('stops at the first failing ordering and reports replay choices, trace, and cause', async () => {
    const explored = await explore(twoByTwo([], 'y1 x1 y2 x2'))
    expect(explored.complete).toBe(false)
    expect(explored.failure?.taken).toEqual(['y: 1', 'x: 1', 'y: 2', 'x: 2'])

    await expect(everyOrder(twoByTwo([], 'y1 x1 y2 x2'))).rejects.toThrow(
      /Failed in ordering 5 \(replay with \[1, 0, 1\]\):\n {2}y: 1\n {2}x: 1\n {2}y: 2\n {2}x: 2\nthis order fails/,
    )

    let caught: Error | undefined
    try {
      await everyOrder(() => () => { throw 'plain-failure' })
    } catch (error) {
      caught = error as Error
    }
    expect(caught?.message).toMatch(/plain-failure/)
    expect(caught?.cause).toBe('plain-failure')
  })

  it('awaits async post-condition check functions', async () => {
    let passed = 0
    const count = await everyOrder((schedule) => {
      schedule.does('a', ['1', () => {}])
      return async () => {
        await Promise.resolve()
        passed++
      }
    })
    expect(count).toBe(1)
    expect(passed).toBe(1)
  })

  it('surfaces rejections from async post-condition check functions', async () => {
    await expect(everyOrder((schedule) => {
      schedule.does('a', ['1', () => {}])
      return async () => {
        await Promise.resolve()
        throw new Error('async check boom')
      }
    })).rejects.toThrow(/async check boom/)
  })

  it('respects exact limit boundaries and supports Infinity', async () => {
    expect(await explore(twoByTwo([]), { limit: 6 })).toEqual({ orderings: 6, complete: true })
    expect(await explore(twoByTwo([]), { limit: 5 })).toEqual({ orderings: 5, complete: false })
    expect(await explore(twoByTwo([]), { limit: 1 })).toEqual({ orderings: 1, complete: false })
    expect(await explore(twoByTwo([]), { limit: Number.POSITIVE_INFINITY })).toEqual({ orderings: 6, complete: true })
    await expect(everyOrder(twoByTwo([]), { limit: 3 })).rejects.toThrow(/More than 3 orderings/)
  })

  it('rejects invalid limit values with RangeError', async () => {
    for (const badLimit of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      await expect(explore(twoByTwo([]), { limit: badLimit })).rejects.toThrow(RangeError)
      await expect(everyOrder(twoByTwo([]), { limit: badLimit })).rejects.toThrow(RangeError)
    }
    await expect(explore(twoByTwo([]), { limit: 0 })).rejects.toThrow(/given 0/)
  })

  it('runs concurrent explorations without interfering with one another', async () => {
    const first: string[] = []
    const second: string[] = []
    const results = await Promise.all([everyOrder(twoByTwo(first)), everyOrder(twoByTwo(second))])
    expect(results).toEqual([6, 6])
    expect(new Set(first).size).toBe(6)
    expect(new Set(second).size).toBe(6)
  })
})

describe('replay', () => {
  it('replays a recorded failure ordering and returns its error and trace', async () => {
    const explored = await explore(twoByTwo([], 'y1 x1 y2 x2'))
    const seen: string[] = []
    const again = await replay(twoByTwo(seen, 'y1 x1 y2 x2'), explored.failure!.choices)
    expect(seen).toEqual(['y1 x1 y2 x2'])
    expect(again.taken).toEqual(['y: 1', 'x: 1', 'y: 2', 'x: 2'])
    expect(again.error).toBeInstanceOf(Error)
  })

  it('omits error on a passing replay with exact choices', async () => {
    const passing = await replay(twoByTwo([], 'y1 x1 y2 x2'), [0, 0])
    expect('error' in passing).toBe(false)
    expect(passing.taken).toEqual(['x: 1', 'x: 2', 'y: 1', 'y: 2'])

    // Single-lane scenario makes zero choices and accepts an empty choice list.
    const single = await replay((schedule) => {
      schedule.does('only', ['step', () => {}])
      return () => {}
    }, [])
    expect('error' in single).toBe(false)
    expect(single.taken).toEqual(['only: step'])
  })

  it('rejects negative, non-integer, and out-of-range choices with RangeError', async () => {
    for (const badChoices of [[-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]]) {
      await expect(replay(twoByTwo([]), badChoices)).rejects.toThrow(RangeError)
    }
    await expect(replay(twoByTwo([]), [-1])).rejects.toThrow(/got -1 at index 0/)
    await expect(replay(twoByTwo([]), [2, 0])).rejects.toThrow(/choice 2 at depth 0 is out of range for 2 ready lanes/)
  })

  it('rejects stale recordings that run out of choices', async () => {
    await expect(replay(twoByTwo([]), [])).rejects.toThrow(RangeError)
    await expect(replay(twoByTwo([]), [])).rejects.toThrow(/ran out of choices at depth 0 \(given 0\)/)
    await expect(replay(twoByTwo([]), [0])).rejects.toThrow(/ran out of choices at depth 1 \(given 1\)/)
  })

  it('rejects stale recordings with unused trailing choices', async () => {
    let caught: Error | undefined
    try {
      await replay(twoByTwo([]), [0, 0, 0])
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeInstanceOf(RangeError)
    expect(caught?.message).toMatch(/given 3 choices, but the scenario only made 2/)
    expect('cause' in caught!).toBe(false)
  })

  it('attaches the underlying error as cause when a stale recording throws before consuming all choices', async () => {
    const boom = new Error('early scenario boom')
    let caught: Error | undefined
    try {
      await replay((schedule) => {
        schedule.does('a', ['throw', () => { throw boom }])
        schedule.does('b', ['1', () => {}])
        return () => {}
      }, [0, 0])
    } catch (error) {
      caught = error as Error
    }
    expect(caught).toBeInstanceOf(RangeError)
    expect(caught?.message).toMatch(/given 2 choices, but the scenario only made 1/)
    expect(caught?.cause).toBe(boom)
  })
})

describe('sample', () => {
  it('draws the same stable sequence of orderings from a seed', async () => {
    const first: string[] = []
    const second: string[] = []
    const r1 = await sample(twoByTwo(first), { seed: 7, runs: 20 })
    const r2 = await sample(twoByTwo(second), { seed: 7, runs: 20 })
    expect(r1).toEqual({ orderings: 20, complete: false })
    expect(r2).toEqual({ orderings: 20, complete: false })
    expect(first).toHaveLength(20)
    expect(first).toEqual(second)
    expect(new Set(first).size).toBeGreaterThan(1)

    // Exact boundary: runs === 1 runs one ordering.
    const single: string[] = []
    expect(await sample(twoByTwo(single), { seed: 7, runs: 1 })).toEqual({ orderings: 1, complete: false })
    expect(single).toHaveLength(1)

    // Pin Mulberry32 output for seed 7 so seeded sampling remains stable across releases.
    const pinned: string[] = []
    await sample(twoByTwo(pinned), { seed: 7, runs: 6 })
    expect(pinned).toEqual(first.slice(0, 6))
    expect(pinned).toEqual(['x1 x2 y1 y2', 'y1 y2 x1 x2', 'y1 x1 x2 y2', 'x1 y1 y2 x2', 'x1 x2 y1 y2', 'y1 y2 x1 x2'])
  })

  it('stops on the first failing run and returns failure details', async () => {
    const failed = await sample(twoByTwo([], 'y1 x1 y2 x2'), { seed: 7, runs: 50 })
    expect(failed.complete).toBe(false)
    expect(failed.orderings).toBeLessThanOrEqual(50)
    expect(failed.failure?.taken).toEqual(['y: 1', 'x: 1', 'y: 2', 'x: 2'])
  })

  it('accepts boundary 32-bit unsigned integer seeds and rejects invalid seeds and runs', async () => {
    expect(await sample(twoByTwo([]), { seed: 0, runs: 1 })).toEqual({ orderings: 1, complete: false })
    expect(await sample(twoByTwo([]), { seed: 0xffff_ffff, runs: 1 })).toEqual({ orderings: 1, complete: false })

    for (const badSeed of [-1, 1.5, 0x1_0000_0000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(sample(twoByTwo([]), { seed: badSeed, runs: 5 })).rejects.toThrow(RangeError)
    }
    await expect(sample(twoByTwo([]), { seed: 1.5, runs: 5 })).rejects.toThrow(/32-bit unsigned integer.*given 1\.5/)

    for (const badRuns of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(sample(twoByTwo([]), { seed: 1, runs: badRuns })).rejects.toThrow(RangeError)
    }
    await expect(sample(twoByTwo([]), { seed: 1, runs: 0 })).rejects.toThrow(/positive safe integer.*given 0/)
  })
})

describe('lanes, promises, outside(), and runaway protection', () => {
  it('runs later() in lane order, reuses emptied lanes, and settles promises from work() and breaks() between steps', async () => {
    const orderings = await everyOrder((schedule) => {
      const ran: string[] = []
      const lane = { label: 'put off' }
      schedule.later(lane, () => { ran.push('first') })
      void schedule.work('outside', 'done').then(async (value) => {
        await Promise.resolve()
        ran.push(value)
        schedule.later(lane, () => { ran.push('after') })
      })
      void schedule.breaks('broken', new Error('no')).catch(() => { ran.push('failed') })
      return () => {
        expect(ran).toContain('first')
        expect(ran).toContain('failed')
        expect(ran.indexOf('done')).toBeLessThan(ran.indexOf('after'))
      }
    })
    expect(orderings).toBe(8)
  })

  it('waits for multiple outside() handles and makes release idempotent', async () => {
    const seen: string[] = []
    const orderings = await everyOrder((schedule) => {
      const ran: string[] = []
      const lane = { label: 'socket' }
      const done1 = schedule.outside()
      const done2 = schedule.outside()
      schedule.does('local', ['step', () => {
        ran.push('local')
        setTimeout(() => {
          schedule.later(lane, () => { ran.push('msg1') })
          done1()
          // Calling release twice must not underflow `away` or skip waiting for done2.
          done1()
          setTimeout(() => {
            schedule.later(lane, () => { ran.push('msg2') })
            done2()
          }, 5)
        }, 5)
      }])
      return () => {
        seen.push(ran.join(','))
        expect(ran).toContain('local')
        expect(ran).toContain('msg1')
        expect(ran).toContain('msg2')
        expect(ran.indexOf('msg1')).toBeLessThan(ran.indexOf('msg2'))
      }
    })
    expect(orderings).toBe(1)
    expect(seen).toEqual(['local,msg1,msg2'])

    // Releasing before lanes drain does not stall the scheduler.
    const immediate = await everyOrder((schedule) => {
      const done = schedule.outside()
      schedule.does('a', ['finish outside', () => { done() }])
      return () => {}
    })
    expect(immediate).toBe(1)
  })

  it('wakes immediately when a lane or clock receives work while waiting on outside()', async () => {
    const streamed: string[] = []
    const streamOrderings = await everyOrder((schedule) => {
      const lane = { label: 'stream' }
      const done = schedule.outside()
      setTimeout(() => {
        schedule.later(lane, () => {
          streamed.push('chunk1')
          schedule.clock.after(10, () => {
            streamed.push('tick')
            done()
          })
        })
      }, 5)
      return () => { expect(streamed).toEqual(['chunk1', 'tick']) }
    })
    expect(streamOrderings).toBe(1)

    const clockStreamed: string[] = []
    const clockStreamOrderings = await everyOrder((schedule) => {
      const done = schedule.outside()
      setTimeout(() => {
        schedule.clock.after(5, () => {
          clockStreamed.push('clock-wake')
          done()
        })
      }, 5)
      return () => { expect(clockStreamed).toEqual(['clock-wake']) }
    })
    expect(clockStreamOrderings).toBe(1)
  })

  it('stops a runaway scenario after 10 000 tasks and detaches pending sleep abort listeners', async () => {
    const runawaySignal = new AbortController()
    const removeRunaway = vi.spyOn(runawaySignal.signal, 'removeEventListener')
    const explored = await explore((schedule) => {
      const lane = { label: 'forever' }
      const again = (): void => { schedule.later(lane, again) }
      again()
      void schedule.clock.sleep(100, { signal: runawaySignal.signal }).catch(() => {})
      return () => {}
    })
    expect(String(explored.failure?.error)).toMatch(/Still going after 10000 things/)
    expect(explored.failure?.taken).toHaveLength(10_000)
    expect(removeRunaway).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('detaches pending sleep abort listeners when a scenario task throws', async () => {
    const throwSignal = new AbortController()
    const removeThrow = vi.spyOn(throwSignal.signal, 'removeEventListener')
    let sleepResolved = false
    const failed = await explore((schedule) => {
      schedule.does('boom', ['throw', () => { throw new Error('mid-run') }])
      void schedule.clock.sleep(100, { signal: throwSignal.signal }).then(() => { sleepResolved = true }, () => {})
      return () => {}
    })
    expect(String(failed.failure?.error)).toMatch(/mid-run/)
    expect(sleepResolved).toBe(false)
    expect(removeThrow).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})

describe('clock', () => {
  it('fires timers in due order with FIFO ties, clamping negative delays to 0', async () => {
    const orderings = await everyOrder((schedule) => {
      const clock: Clock = schedule.clock
      const ran: string[] = []
      const startMono = clock.monotonic()
      expect(startMono).toBe(0)
      clock.after(10, () => { ran.push(`first10@${clock.now()}`) })
      clock.after(10, () => { ran.push(`second10@${clock.monotonic() - startMono}`) })
      clock.after(-5, () => { ran.push(`neg@${clock.now()}`) })
      clock.after(100, () => { ran.push(`t=${clock.now()}:${clock.monotonic() - startMono}`) })
      schedule.does('work', ['step', () => { ran.push('work') }])
      return () => {
        expect(ran.indexOf('neg@0')).toBeLessThan(ran.indexOf('first10@10'))
        expect(ran.indexOf('first10@10')).toBeLessThan(ran.indexOf('second10@10'))
        expect(ran.indexOf('second10@10')).toBeLessThan(ran.indexOf('t=100:100'))
        expect(ran).toContain('work')
      }
    })
    expect(orderings).toBe(5)
  })

  it('supports idempotent timer cancellation and sleep() resolution', async () => {
    const orderings = await everyOrder((schedule) => {
      const { clock } = schedule
      const ran: string[] = []
      const cancel = clock.after(50, () => { ran.push('cancelled') })
      const cancelAlreadyFired = clock.after(10, () => {
        ran.push(`first10@${clock.now()}`)
        // Cancelling an already-fired timer while later timers remain must not splice another timer out.
        cancelAlreadyFired()
      })
      clock.after(100, () => { ran.push(`t=${clock.now()}`) })
      void clock.sleep(25).then(() => {
        ran.push(`sleep=${clock.now()}:${clock.monotonic()}`)
        // Double-cancelling while t=100 is still waiting must leave t=100 intact.
        cancel()
        cancel()
      })
      return () => {
        expect(ran).toEqual(['first10@10', 'sleep=25:25', 't=100'])
      }
    })
    expect(orderings).toBe(1)
  })

  it('runs until() once now() reaches its time, in due order among after() timers with FIFO ties', async () => {
    const orderings = await everyOrder((schedule) => {
      const clock: Clock = schedule.clock
      const ran: string[] = []
      clock.until(10, () => { ran.push(`until10@${clock.now()}`) })
      clock.after(10, () => { ran.push(`after10@${clock.now()}`) })
      clock.until(10, () => { ran.push(`again10@${clock.monotonic()}`) })
      clock.until(5, () => { ran.push(`until5@${clock.now()}`) })
      clock.after(30, () => {
        // Held to the time asked for and not to a wait from here: 40 is 10 ms away, where after(40) is 40 ms away.
        clock.until(40, () => { ran.push(`until40@${clock.now()}`) })
        clock.after(40, () => { ran.push(`after40@${clock.now()}`) })
      })
      return () => {
        expect(ran).toEqual(['until5@5', 'until10@10', 'after10@10', 'again10@10', 'until40@40', 'after40@70'])
      }
    })
    expect(orderings).toBe(1)
  })

  it('runs until() for a time already reached on a later turn, without moving the clock back', async () => {
    const orderings = await everyOrder((schedule) => {
      const { clock } = schedule
      const ran: string[] = []
      clock.until(-5, () => { ran.push(`past@${clock.now()}`) })
      clock.until(0, () => { ran.push(`start@${clock.now()}`) })
      // Never inline, not even for a time the clock is already at or past.
      expect(ran).toEqual([])
      clock.after(20, () => {
        clock.until(5, () => { ran.push(`late@${clock.now()}`) })
        clock.until(20, () => { ran.push(`reached@${clock.monotonic()}`) })
        ran.push('asked')
      })
      // Due at 20 and asked before the two above, so it runs ahead of them: one already reached is due now, not earlier.
      clock.after(20, () => { ran.push(`tie@${clock.now()}`) })
      return () => {
        expect(ran).toEqual(['past@0', 'start@0', 'asked', 'tie@20', 'late@20', 'reached@20'])
      }
    })
    expect(orderings).toBe(1)
  })

  it('never runs until() before its time, where a wait worked out from that time rounds to just short of it', async () => {
    await everyOrder((schedule) => {
      const { clock } = schedule
      let ranAt: number | undefined
      // 0.2 + (0.9 - 0.2) is 0.8999999999999999 in floating point.
      clock.after(0.2, () => { clock.until(0.9, () => { ranAt = clock.now() }) })
      return () => { expect(ranAt).toBe(0.9) }
    })
  })

  it('supports idempotent until() cancellation', async () => {
    const orderings = await everyOrder((schedule) => {
      const { clock } = schedule
      const ran: string[] = []
      const cancel = clock.until(50, () => { ran.push('cancelled') })
      const cancelAlreadyRun = clock.until(10, () => {
        ran.push(`first10@${clock.now()}`)
        // Calling off one that has already run while later timers remain must not take another timer out.
        cancelAlreadyRun()
      })
      clock.until(100, () => { ran.push(`t=${clock.now()}`) })
      clock.until(25, () => {
        ran.push(`at25@${clock.now()}`)
        // Calling it off twice while t=100 still waits must leave t=100 intact.
        cancel()
        cancel()
      })
      return () => {
        expect(ran).toEqual(['first10@10', 'at25@25', 't=100'])
      }
    })
    expect(orderings).toBe(1)
  })

  it('integrates until() with clockControl.close() and suspend()/resume(), preserving error precedence', async () => {
    // 1. close() drops pending until() timers, rejects later until() with ClockClosedError, and validates finite time
    //    before ClockClosedError (and ClockClosedError before overflow on after()).
    await everyOrder((schedule) => {
      let ranAfterClose = false
      schedule.clock.after(Number.MAX_VALUE, () => {
        schedule.clockControl.close()
        expect(schedule.clockControl.waiting()).toBe(0)
        expect(() => schedule.clock.until(Number.NaN, () => {})).toThrow(RangeError)
        expect(() => schedule.clock.until(10, () => {})).toThrow(ClockClosedError)
        expect(() => schedule.clock.after(Number.MAX_VALUE, () => {})).toThrow(ClockClosedError)
      })
      schedule.clock.until(Number.MAX_VALUE, () => { ranAfterClose = true })
      return () => {
        expect(ranAfterClose).toBe(false)
        expect(schedule.clockControl.waiting()).toBe(0)
      }
    })

    // 2. suspend() pauses pending until() timers on the single clock lane until resume().
    const log: string[] = []
    await everyOrder((schedule) => {
      log.length = 0
      schedule.clock.until(15, () => { log.push(`until@${schedule.clock.now()}`) })
      schedule.clockControl.suspend()
      schedule.does('host', ['work', () => { log.push('work') }], ['resume', () => { schedule.clockControl.resume() }])
      return () => {
        expect(log).toEqual(['work', 'until@15'])
      }
    })
  })

  it('records due timestamps in the failure trace', async () => {
    const traced = await replay((schedule) => {
      schedule.clock.after(25, () => {})
      schedule.clock.until(40, () => {})
      return () => {}
    }, [])
    expect(traced.taken).toEqual(['the clock: 25 ms', 'the clock: 40 ms'])
  })

  it('rejects non-finite waits on clock.after() and clock.sleep(), and non-finite times on clock.until()', async () => {
    await everyOrder((schedule) => {
      const { clock } = schedule
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => clock.after(bad, () => {})).toThrow(RangeError)
        expect(() => clock.until(bad, () => {})).toThrow(RangeError)
      }
      expect(() => clock.after(Number.NaN, () => {})).toThrow(/given NaN/)
      expect(() => clock.until(Number.NaN, () => {})).toThrow(/finite time in milliseconds, and was given NaN/)
      expect(() => clock.until(Number.NEGATIVE_INFINITY, () => {})).toThrow(/given -Infinity/)

      const errors: unknown[] = []
      void clock.sleep(Number.NaN).catch((error) => { errors.push(error) })
      const already = new AbortController()
      already.abort(new Error('already'))
      // Non-finite validation runs before the already-aborted check, matching @apackdev/clock.
      void clock.sleep(Number.NaN, { signal: already.signal }).catch((error) => { errors.push(error) })

      return () => {
        expect(errors).toHaveLength(2)
        for (const error of errors) expect(error).toBeInstanceOf(RangeError)
      }
    })
  })

  it('rejects overflowing deadlines on clock.after() and clock.sleep()', async () => {
    await everyOrder((schedule) => {
      const { clock } = schedule
      let overflowAfter = false
      let overflowSleep: unknown
      clock.after(Number.MAX_VALUE, () => {
        try { clock.after(Number.MAX_VALUE, () => {}) } catch (error) { overflowAfter = error instanceof RangeError && /overflows/.test(error.message) }
        void clock.sleep(Number.MAX_VALUE).catch((error) => { overflowSleep = error })
      })
      return () => {
        expect(overflowAfter).toBe(true)
        expect(overflowSleep).toBeInstanceOf(RangeError)
      }
    })
  })

  it('supports AbortSignal cancellation with listener cleanup on clock.sleep()', async () => {
    let sawMidWoke = false
    let sawMidAborted = false
    await everyOrder((schedule) => {
      const { clock } = schedule

      const already = new AbortController()
      const alreadyReason = new Error('already')
      already.abort(alreadyReason)
      let alreadyCaught: unknown
      void clock.sleep(50, { signal: already.signal }).catch((error) => { alreadyCaught = error })

      const normal = new AbortController()
      const removeNormal = vi.spyOn(normal.signal, 'removeEventListener')
      let normalWoke = false
      void clock.sleep(10, { signal: normal.signal }).then(() => { normalWoke = true })

      const mid = new AbortController()
      const removeMid = vi.spyOn(mid.signal, 'removeEventListener')
      const midReason = new Error('cancelled mid-sleep')
      let midCaught: unknown
      let woke = false
      void clock.sleep(100, { signal: mid.signal }).then(() => { woke = true }, (error) => { midCaught = error })
      schedule.does('canceller', ['abort', () => { mid.abort(midReason) }])

      return () => {
        expect(alreadyCaught).toBe(alreadyReason)
        expect(normalWoke).toBe(true)
        expect(removeNormal).toHaveBeenCalledWith('abort', expect.any(Function))
        expect(removeMid).toHaveBeenCalledWith('abort', expect.any(Function))
        // Depending on ordering, either the abort ran before t=100 (cancelled) or t=100 ran before abort (woke).
        expect(woke || midCaught === midReason).toBe(true)
        expect(woke && midCaught === midReason).toBe(false)
        if (woke) sawMidWoke = true
        if (midCaught === midReason) sawMidAborted = true
      }
    })
    expect(sawMidWoke).toBe(true)
    expect(sawMidAborted).toBe(true)
  })
})

describe('MessageChannel handle lifecycle', () => {
  it.skipIf(typeof (globalThis as { readonly window?: unknown }).window !== 'undefined')(
    'allocates one lazy MessageChannel, balances ref/unref across active runs, and works when MessagePort omits ref/unref',
    async () => {
      const RealMessageChannel = MessageChannel
      let created = 0
      let refs = 0
      let unrefs = 0
      let includeRef = true
      vi.stubGlobal('MessageChannel', class {
        port1: { onmessage: (() => void) | null; ref?: () => void; unref?: () => void }
        port2: InstanceType<typeof RealMessageChannel>['port2']
        constructor() {
          created++
          const real = new RealMessageChannel()
          const realPort1 = real.port1 as unknown as { onmessage: (() => void) | null; ref?: () => void; unref?: () => void }
          const wrapped: { onmessage: (() => void) | null; ref?: () => void; unref?: () => void } = {
            get onmessage() { return realPort1.onmessage },
            set onmessage(fn) { realPort1.onmessage = fn },
          }
          if (includeRef) {
            wrapped.ref = () => { refs++; realPort1.ref?.() }
            wrapped.unref = () => { unrefs++; realPort1.unref?.() }
          }
          this.port1 = wrapped
          this.port2 = real.port2
        }
      })

      vi.resetModules()
      const fresh = await import('../src/index.ts')
      // Importing alone must not allocate a MessageChannel.
      expect(created).toBe(0)

      await Promise.all([fresh.everyOrder(twoByTwo([])), fresh.everyOrder(twoByTwo([]))])
      expect(created).toBe(1)
      expect(refs).toBeGreaterThanOrEqual(1)
      expect(unrefs).toBe(refs)

      // Browser MessagePort lacks ref()/unref(): runs cleanly without them.
      includeRef = false
      vi.resetModules()
      const browserLike = await import('../src/index.ts')
      expect(await browserLike.everyOrder(twoByTwo([]))).toBe(6)
      expect(created).toBe(2)
    },
  )

  it('observes every completed run via onRun in explore() and sample(), enabling direct replay of passing schedules', async () => {
    const records: RunRecord[] = []
    const scenario: Scenario = (schedule) => {
      const log: string[] = []
      schedule.does('a', ['1', () => { log.push('a1') }])
      schedule.does('b', ['1', () => { log.push('b1') }])
      return () => { expect(log).toHaveLength(2) }
    }
    const explored = await explore(scenario, { reduce: false, onRun: (run) => { records.push(run) } })
    expect(explored).toEqual({ orderings: 2, complete: true })
    expect(records).toEqual([
      { ordering: 1, choices: [0], taken: ['a: 1', 'b: 1'] },
      { ordering: 2, choices: [1], taken: ['b: 1', 'a: 1'] },
    ])
    expect('error' in records[0]!).toBe(false)
    // Replaying the second passing run's choices directly reproduces its exact taken steps.
    expect(await replay(scenario, records[1]!.choices)).toEqual({ taken: ['b: 1', 'a: 1'] })

    // Failing run in explore() reports error on RunRecord.
    const failRecords: RunRecord[] = []
    const failing = await explore((schedule) => {
      let n = 0
      schedule.does('a', ['1', () => { n = 1 }])
      schedule.does('b', ['1', () => { n = 2 }])
      return () => { if (n === 1) throw new Error('a-last') }
    }, { reduce: false, onRun: (run) => { failRecords.push(run) } })
    expect(failing.complete).toBe(false)
    expect(failRecords).toHaveLength(2)
    expect('error' in failRecords[0]!).toBe(false)
    expect(failRecords[1]!.ordering).toBe(2)
    expect(failRecords[1]!.error).toBeInstanceOf(Error)
    expect((failRecords[1]!.error as Error).message).toBe('a-last')

    // sample() invokes onRun for passing and failing sampled runs.
    const sampled: RunRecord[] = []
    await sample(scenario, { seed: 7, runs: 3, onRun: (run) => { sampled.push(run) } })
    expect(sampled.map((r) => r.ordering)).toEqual([1, 2, 3])
    expect(sampled.every((r) => !('error' in r))).toBe(true)

    const sampledFail: RunRecord[] = []
    const sf = await sample((schedule) => {
      schedule.does('a', ['1', () => {}])
      return () => { throw new Error('sample-boom') }
    }, { seed: 1, runs: 2, onRun: (run) => { sampledFail.push(run) } })
    expect(sf.orderings).toBe(1)
    expect(sampledFail).toHaveLength(1)
    expect((sampledFail[0]!.error as Error).message).toBe('sample-boom')

    // 4. RunRecord and its arrays are frozen detached copies so observer mutations cannot corrupt search state.
    const frozenSeen: RunRecord[] = []
    const frozenRes = await explore(scenario, {
      reduce: false,
      onRun: (run) => {
        expect(Object.isFrozen(run)).toBe(true)
        expect(Object.isFrozen(run.choices)).toBe(true)
        expect(Object.isFrozen(run.taken)).toBe(true)
        expect(() => { (run.choices as number[]).length = 0 }).toThrow(TypeError)
        expect(() => { (run.taken as string[]).push('x') }).toThrow(TypeError)
        frozenSeen.push(run)
      },
    })
    expect(frozenRes).toEqual({ orderings: 2, complete: true })
    expect(frozenSeen).toHaveLength(2)

    // 5. An error thrown by onRun propagates cleanly and leaves subsequent explorations healthy.
    await expect(explore(scenario, {
      reduce: false,
      onRun: () => { throw new Error('observer-boom') },
    })).rejects.toThrow('observer-boom')
    expect(await explore(scenario, { reduce: false })).toEqual({ orderings: 2, complete: true })
  })

  it('supports host clockControl (waiting, suspend, resume, close) and ignores synthetic non-aborted abort events on sleep()', async () => {
    // 1. close() cancels pending timers, rejects pending sleeps with ClockClosedError, refuses later asks, and is idempotent.
    const outcomes = new Set<string>()
    const exploredClose = await explore((schedule) => {
      let timerFired = false
      let sleepStatus = 'pending'
      let afterClosedErr: unknown
      let sleepClosedErr: unknown
      const ac = new AbortController()
      let listenersRemoved = false
      const origRemove = ac.signal.removeEventListener.bind(ac.signal)
      ac.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
        listenersRemoved = true
        return origRemove(...args)
      }) as AbortSignal['removeEventListener']

      schedule.clock.after(10, () => { timerFired = true })
      void schedule.clock.sleep(20, { signal: ac.signal }).then(
        () => { sleepStatus = 'resolved' },
        (err) => { sleepStatus = err instanceof ClockClosedError ? `closed:${err.name}:${err.message}` : `other:${String(err)}` },
      )
      expect(schedule.clockControl.waiting()).toBe(2)

      schedule.does('host', [
        'close',
        () => {
          schedule.clockControl.close()
          // Idempotent second close and suspend-after-close do nothing.
          schedule.clockControl.close()
          schedule.clockControl.suspend()
          expect(schedule.clockControl.waiting()).toBe(0)
          try { schedule.clock.after(1, () => {}) } catch (e) { afterClosedErr = e }
          void schedule.clock.sleep(1).catch((e) => { sleepClosedErr = e })
        },
      ])

      return () => {
        expect(schedule.clockControl.waiting()).toBe(0)
        expect(listenersRemoved).toBe(true)
        expect(afterClosedErr).toBeInstanceOf(ClockClosedError)
        expect((afterClosedErr as Error).name).toBe('ClockClosedError')
        expect(sleepClosedErr).toBeInstanceOf(ClockClosedError)
        outcomes.add(`${timerFired}|${sleepStatus}`)
      }
    }, { reduce: false })
    expect(exploredClose.complete).toBe(true)
    expect([...outcomes].sort()).toEqual([
      'false|closed:ClockClosedError:The clock is closed; nothing new may be asked of it',
      'true|closed:ClockClosedError:The clock is closed; nothing new may be asked of it',
      'true|resolved',
    ])

    // 2. suspend() hides pending timers while external lanes continue; resume() restores them; duplicate suspend/resume are no-ops.
    const suspendLog: string[] = []
    await everyOrder((schedule) => {
      const log: string[] = []
      schedule.clockControl.resume() // no-op when not suspended
      schedule.clock.after(10, () => { log.push(`t1@${schedule.clock.monotonic()}`) })
      schedule.clockControl.suspend()
      schedule.clockControl.suspend() // idempotent
      // Scheduling while suspended queues the timer without making the clock lane ready yet.
      const cancelWhileSuspended = schedule.clock.after(5, () => { log.push('cancelled') })
      cancelWhileSuspended()
      schedule.clock.after(20, () => { log.push(`t2@${schedule.clock.monotonic()}`) })
      expect(schedule.clockControl.waiting()).toBe(2)
      schedule.does('ext', [
        'work',
        () => { log.push(`ext@${schedule.clock.monotonic()}`) },
      ], [
        'resume-and-resuspend',
        () => {
          schedule.clockControl.resume()
          schedule.clockControl.resume() // idempotent
          schedule.clock.after(30, () => { log.push(`t3@${schedule.clock.monotonic()}`) })
          // Suspending a second time after resume() must pause timers again (proves resume() cleared clockSuspended).
          schedule.clockControl.suspend()
        },
      ], [
        'second-work',
        () => { log.push(`ext2@${schedule.clock.monotonic()}`) },
      ], [
        'final-resume',
        () => { schedule.clockControl.resume() },
      ])
      return () => {
        expect(schedule.clockControl.waiting()).toBe(0)
        suspendLog.push(log.join(','))
      }
    })
    expect(suspendLog).toEqual(['ext@0,ext2@0,t1@10,t2@20,t3@30'])

    // 3. resume() from an outside() callback wakes a parked scheduler when timers are pending, and does nothing when idle.
    let outsideTimerRan = false
    await everyOrder((schedule) => {
      schedule.clockControl.suspend()
      schedule.clockControl.resume() // no pending timers -> no clock lane re-added
      expect(schedule.clockControl.waiting()).toBe(0)
      schedule.clockControl.suspend()
      schedule.clock.after(10, () => { outsideTimerRan = true })
      const done = schedule.outside()
      setTimeout(() => {
        schedule.clockControl.resume()
        done()
      }, 5)
      return () => {
        expect(outsideTimerRan).toBe(true)
        expect(schedule.clockControl.waiting()).toBe(0)
      }
    })

    // 4. Synthetic non-aborted `abort` event on AbortSignal is ignored by sleep().
    await everyOrder((schedule) => {
      const ac = new AbortController()
      let resolved = false
      void schedule.clock.sleep(10, { signal: ac.signal }).then(() => { resolved = true })
      schedule.does('synth', ['dispatch', () => { ac.signal.dispatchEvent(new Event('abort')) }])
      return () => { expect(resolved).toBe(true) }
    })

    // 5. sleep() registration/settlement hygiene: pre-aborted signal never registers a listener, throwing addEventListener,
    //    synchronous abort during addEventListener (single cleanup), silent abort during/after registration, and listener
    //    cleanup when scheduleTimer throws ClockClosedError.
    await everyOrder((schedule) => {
      let preAbortedErr: unknown
      let preAbortedRegistered = false
      const preReason = new Error('pre-aborted')
      const preAbortedSignal = {
        aborted: true,
        reason: preReason,
        addEventListener() { preAbortedRegistered = true },
        removeEventListener() {},
      } as unknown as AbortSignal
      void schedule.clock.sleep(10, { signal: preAbortedSignal }).catch((e) => { preAbortedErr = e })

      let throwErr: unknown
      let removedOnThrow = false
      const throwingSignal = {
        aborted: false,
        reason: undefined,
        addEventListener() { throw new Error('listener-boom') },
        removeEventListener() { removedOnThrow = true },
      } as unknown as AbortSignal
      void schedule.clock.sleep(10, { signal: throwingSignal }).catch((e) => { throwErr = e })

      let syncDispatchErr: unknown
      const syncReason = new Error('sync-dispatch')
      let syncDispatchRemoves = 0
      const syncDispatchSignal = {
        aborted: false,
        reason: undefined as unknown,
        addEventListener(_type: string, fn: () => void) {
          syncDispatchSignal.aborted = true
          syncDispatchSignal.reason = syncReason
          fn()
        },
        removeEventListener() { syncDispatchRemoves++ },
      }
      void schedule.clock.sleep(10, { signal: syncDispatchSignal as unknown as AbortSignal }).catch((e) => { syncDispatchErr = e })

      let syncSilentErr: unknown
      const silentReason = new Error('sync-silent')
      const syncSilentSignal = {
        aborted: false,
        reason: undefined as unknown,
        addEventListener() {
          syncSilentSignal.aborted = true
          syncSilentSignal.reason = silentReason
        },
        removeEventListener() {},
      }
      void schedule.clock.sleep(10, { signal: syncSilentSignal as unknown as AbortSignal }).catch((e) => { syncSilentErr = e })

      expect(schedule.clockControl.waiting()).toBe(0)
      return () => {
        expect(schedule.clock.now()).toBe(0)
        expect(preAbortedErr).toBe(preReason)
        expect(preAbortedRegistered).toBe(false)
        expect((throwErr as Error).message).toBe('listener-boom')
        expect(removedOnThrow).toBe(true)
        expect(syncDispatchErr).toBe(syncReason)
        expect(syncDispatchRemoves).toBe(1)
        expect(syncSilentErr).toBe(silentReason)
      }
    })

    await everyOrder((schedule) => {
      let lateSilentErr: unknown
      const lateReason = new Error('late-silent')
      const lateSignal = {
        aborted: false,
        reason: undefined as unknown,
        addEventListener() {},
        removeEventListener() {},
      }
      void schedule.clock.sleep(10, { signal: lateSignal as unknown as AbortSignal }).catch((e) => { lateSilentErr = e })
      // Silently mark aborted before the timer fires without dispatching an event.
      lateSignal.aborted = true
      lateSignal.reason = lateReason
      return () => { expect(lateSilentErr).toBe(lateReason) }
    })

    await everyOrder((schedule) => {
      let closedErr: unknown
      let removedOnClosed = false
      const closedSignal = {
        aborted: false,
        reason: undefined,
        addEventListener() {},
        removeEventListener() { removedOnClosed = true },
      } as unknown as AbortSignal
      schedule.clockControl.close()
      void schedule.clock.sleep(10, { signal: closedSignal }).catch((e) => { closedErr = e })
      return () => {
        expect(closedErr).toBeInstanceOf(ClockClosedError)
        expect(removedOnClosed).toBe(true)
      }
    })

    // 6. Exception hygiene & reentrancy on sleep()/close():
    //    (a) close() settles every sleeper and rethrows the first cleanup error even when removeEventListener throws.
    await everyOrder((schedule) => {
      const err1 = new Error('close-remove-1')
      const err2 = new Error('close-remove-2')
      let s1Err: unknown
      let s2Err: unknown
      let s3Err: unknown
      let s2Detached = false
      let closeErr: unknown
      const bad1 = { aborted: false, reason: undefined, addEventListener() {}, removeEventListener() { throw err1 } } as unknown as AbortSignal
      const good2 = { aborted: false, reason: undefined, addEventListener() {}, removeEventListener() { s2Detached = true } } as unknown as AbortSignal
      const bad3 = { aborted: false, reason: undefined, addEventListener() {}, removeEventListener() { throw err2 } } as unknown as AbortSignal
      void schedule.clock.sleep(10, { signal: bad1 }).catch((e) => { s1Err = e })
      void schedule.clock.sleep(20, { signal: good2 }).catch((e) => { s2Err = e })
      void schedule.clock.sleep(30, { signal: bad3 }).catch((e) => { s3Err = e })
      try { schedule.clockControl.close() } catch (e) { closeErr = e }
      return () => {
        expect(closeErr).toBe(err1)
        expect(s1Err).toBeInstanceOf(ClockClosedError)
        expect(s2Err).toBeInstanceOf(ClockClosedError)
        expect(s3Err).toBeInstanceOf(ClockClosedError)
        expect(s2Detached).toBe(true)
      }
    })

    //    (b) Reentrant abort of s2 during s1's close() cleanup settles s2 once without duplicate removeEventListener.
    await everyOrder((schedule) => {
      const ac2 = new AbortController()
      let s2Removes = 0
      const origRemove2 = ac2.signal.removeEventListener.bind(ac2.signal)
      ac2.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
        s2Removes++
        return origRemove2(...args)
      }) as AbortSignal['removeEventListener']
      let s2Err: unknown
      const reentrant1 = {
        aborted: false,
        reason: undefined,
        addEventListener() {},
        removeEventListener() { ac2.abort('reentrant-abort') },
      } as unknown as AbortSignal
      void schedule.clock.sleep(10, { signal: reentrant1 }).catch(() => {})
      void schedule.clock.sleep(20, { signal: ac2.signal }).catch((e) => { s2Err = e })
      schedule.clockControl.close()
      return () => {
        expect(s2Err).toBe('reentrant-abort')
        expect(s2Removes).toBe(1)
      }
    })

    //    (c) Stale second abort event on a non-standard signal that ignores removeEventListener is a no-op,
    //        and reentrant close() inside addEventListener still detaches the listener after attachment.
    await everyOrder((schedule) => {
      let savedOnAbort: (() => void) | undefined
      let staleRemoves = 0
      const stickySignal = {
        aborted: false,
        reason: new Error('sticky'),
        addEventListener(_type: string, fn: () => void) { savedOnAbort = fn },
        removeEventListener() { staleRemoves++ },
      }
      void schedule.clock.sleep(10, { signal: stickySignal as unknown as AbortSignal }).catch(() => {})
      stickySignal.aborted = true
      savedOnAbort!()
      savedOnAbort!()

      const order: string[] = []
      let reentrantCloseErr: unknown
      const closeDuringAdd = {
        aborted: false,
        reason: undefined,
        addEventListener() {
          order.push('add-start')
          schedule.clockControl.close()
          order.push('add-end')
        },
        removeEventListener() { order.push('remove') },
      } as unknown as AbortSignal
      void schedule.clock.sleep(10, { signal: closeDuringAdd }).catch((e) => { reentrantCloseErr = e })
      return () => {
        expect(staleRemoves).toBe(1)
        expect(reentrantCloseErr).toBeInstanceOf(ClockClosedError)
        expect(order).toEqual(['add-start', 'add-end', 'remove'])
        expect(schedule.clockControl.waiting()).toBe(0)
      }
    })

    //    (d) Throwing removeEventListener during onAbort or timer resolution still cancels/settles the sleep cleanly.
    await everyOrder((schedule) => {
      let onAbortFn: (() => void) | undefined
      let abortErr: unknown
      let abortCaught: unknown
      const reason = new Error('abort-with-bad-remove')
      const badAbortSignal = {
        aborted: false,
        reason,
        addEventListener(_type: string, fn: () => void) { onAbortFn = fn },
        removeEventListener() { throw new Error('abort-remove-boom') },
      }
      void schedule.clock.sleep(10, { signal: badAbortSignal as unknown as AbortSignal }).catch((e) => { abortErr = e })
      badAbortSignal.aborted = true
      try { onAbortFn!() } catch (e) { abortCaught = e }
      expect(schedule.clockControl.waiting()).toBe(0)
      return () => {
        expect(abortErr).toBe(reason)
        expect((abortCaught as Error).message).toBe('abort-remove-boom')
      }
    })
  })

  it('returns an idempotent cancel function from schedule.later() that removes queued tasks before they run', async () => {
    const outcomes = new Set<string>()
    const res = await explore((schedule) => {
      const lane = { label: 'work' }
      const ran: string[] = []
      const cancelA = schedule.later(lane, () => { ran.push('a') })
      schedule.later(lane, () => { ran.push('b') })
      schedule.does('ctrl', ['cancel-a', () => {
        cancelA()
        cancelA() // idempotent
      }])
      return () => { outcomes.add(ran.join(',')) }
    }, { reduce: false })
    expect(res).toEqual({ orderings: 3, complete: true })
    expect([...outcomes].sort()).toEqual(['a,b', 'b'])
  })
})

afterEach(() => { vi.unstubAllGlobals() })
