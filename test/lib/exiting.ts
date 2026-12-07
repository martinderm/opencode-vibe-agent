// A child-shaped object with an exit the test chooses (ARCHITECTURE §3.5).
//
// Two teardown seams — `observeTaskkillExit` for a job-less Windows child and `observeGroupExit`
// for a POSIX process group — wait for an exit they have already requested, and the only honest
// way to test that wait is a value that resolves after a delay the case picks: no kernel process,
// no registry, and the delay is what separates the observation floor from a budget larger than it.

import type { ExitingChild } from "../../src/runtime/process.ts"

/** One child that has not exited, and the way to make it exit. */
export interface ExitingFixture extends ExitingChild {
  /** What the kernel does at the end of the case's delay: record the code, then emit. */
  end(code: number): void
}

/**
 * A child that has not exited yet. Every call makes a fresh one, because an observed exit is
 * terminal: a seam that has seen one never waits again.
 */
export function exitingChild(): ExitingFixture {
  let exit: number | null = null
  const signal: NodeJS.Signals | null = null
  const listeners: Array<() => void> = []
  return {
    get exitCode() {
      return exit
    },
    get signalCode() {
      return signal
    },
    pid: 4242,
    once(_event: "exit", listener: () => void) {
      listeners.push(listener)
    },
    end(code: number) {
      exit = code
      for (const listener of listeners) listener()
    },
  }
}
