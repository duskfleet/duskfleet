/**
 * Ending a run whose CLI starts its commands in sessions of their own (Freehand, issue #668).
 *
 * The other adapters signal the child's process group, and that reaches everything the CLI spawned
 * in it. Freehand runs each bash command with a new session, so the group signal misses it, and a
 * SIGTERM that ends Freehand leaves the command running. So the descendants are read from `ps`
 * while the CLI is still their parent, each of their groups is signalled as well, and the run
 * settles only after they are gone (SIGKILL after the grace).
 *
 * Not reached: a process whose parent had already exited before the snapshot (a command an earlier
 * `bash` call left in the background): nothing ties it to the run any more.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
}

/** What to signal: whole groups (by group id) and single processes in a group that is not the run's. */
export interface TreeTargets {
  groups: number[];
  pids: number[];
}

const PS_ARGS = ["-A", "-o", "pid=,ppid=,pgid="];
const PS_OPTIONS = { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 } as const;
const PS_TIMEOUT_MS = 30_000;
/** At shutdown: short of the time a service manager or MCP host waits before it kills us. */
const PS_SYNC_TIMEOUT_MS = 5_000;
const POLL_MS = 50;
/** How long after a SIGKILL a process may still be listed before it is reported as a survivor. */
const KILL_WAIT_MS = 2_000;

/** Rows of `ps -A -o pid=,ppid=,pgid=`; anything that is not three numbers is skipped. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) });
  }
  return rows;
}

/**
 * The run's own group (`root`, the child is its leader) plus every group a descendant leads. A
 * descendant in a group led by something else is signalled alone: that group is not the run's.
 */
export function treeTargets(root: number, rows: readonly ProcessRow[]): TreeTargets {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row);
    else children.set(row.ppid, [row]);
  }
  const found = new Map<number, ProcessRow>();
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const row of children.get(pid) ?? []) {
      if (row.pid === root || found.has(row.pid)) continue;
      found.set(row.pid, row);
      queue.push(row.pid);
    }
  }
  const groups = new Set([root]);
  for (const row of found.values()) if (row.pgid === row.pid) groups.add(row.pid);
  const pids = [...found.values()].filter((row) => !groups.has(row.pgid)).map((row) => row.pid);
  return { groups: [...groups], pids };
}

/**
 * The live tree under `root`. Rejects when `ps` cannot be run or does not answer in time (on a very
 * loaded machine it took more than 5 s, hence the limit). POSIX only.
 */
export async function snapshotTree(root: number): Promise<TreeTargets> {
  const { stdout } = await run("ps", PS_ARGS, { ...PS_OPTIONS, timeout: PS_TIMEOUT_MS });
  return treeTargets(root, parseProcessTable(stdout));
}

/** `snapshotTree` for a process about to exit: blocks, and gives up sooner (throws). */
export function snapshotTreeSync(root: number): TreeTargets {
  const stdout = execFileSync("ps", PS_ARGS, {
    ...PS_OPTIONS,
    timeout: PS_SYNC_TIMEOUT_MS,
    killSignal: "SIGKILL", // a `ps` that ignored SIGTERM would block the exit
    stdio: ["ignore", "pipe", "ignore"],
  });
  return treeTargets(root, parseProcessTable(stdout));
}

export function mergeTargets(a: TreeTargets, b: TreeTargets): TreeTargets {
  return { groups: [...new Set([...a.groups, ...b.groups])], pids: [...new Set([...a.pids, ...b.pids])] };
}

/** `process.kill`'s target numbers: a negative one is a group. */
const targetIds = (t: TreeTargets): number[] => [...t.groups.map((g) => -g), ...t.pids];

function send(id: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(id, sig);
    return true;
  } catch {
    return false; // ESRCH: gone; EPERM: not ours to signal
  }
}

export function signalTree(targets: TreeTargets, sig: NodeJS.Signals): void {
  for (const id of targetIds(targets)) send(id, sig);
}

/**
 * Waits up to `graceMs` for every target to be gone, then sends SIGKILL to what is left. Returns
 * the targets still there after that (negative = a group), empty when nothing of the run survives.
 */
export async function reapTree(targets: TreeTargets, graceMs: number): Promise<number[]> {
  const goneWithin = async (ms: number): Promise<number[]> => {
    const deadline = Date.now() + ms;
    for (;;) {
      // A group is asked for its leader too: on macOS a group with only a dead, not yet reaped
      // process answers EPERM, while the process itself is still there.
      const alive = targetIds(targets).filter((id) => send(id, 0) || (id < 0 && send(-id, 0)));
      if (!alive.length || Date.now() >= deadline) return alive;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  };
  const left = await goneWithin(graceMs);
  if (!left.length) return [];
  for (const id of left) send(id, "SIGKILL");
  return goneWithin(KILL_WAIT_MS);
}
