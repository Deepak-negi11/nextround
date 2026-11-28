import os from "node:os";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/lib/auth";
import { Card, PageHeader, StatCard } from "@/components/ui";
import AutoRefresh from "./AutoRefresh";

// Live view of the operating-system side of NextRound: the server process, the host OS,
// and the separate OS processes PostgreSQL runs for each database connection.
// Every number is read fresh from the OS on each refresh.

type PgProcess = {
  pid: number;
  backend_type: string;
  state: string | null;
  wait_event_type: string | null;
  age_seconds: number;
  is_me: boolean;
};

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const gb = (bytes: number) => `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
function duration(seconds: number) {
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return [d && `${d}d`, (d || h) && `${h}h`, `${m}m`, `${s % 60}s`].filter(Boolean).join(" ");
}

// How long a "next tick" takes: near 0 when the single-threaded event loop is idle,
// higher when CPU work (e.g. password hashing) is hogging the thread.
async function eventLoopDelayMs() {
  const start = performance.now();
  await new Promise((resolve) => setImmediate(resolve));
  return performance.now() - start;
}

function Row({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2">
      <dt className="text-sm text-slate-500">
        {label}
        {hint && <span className="block text-xs text-slate-400">{hint}</span>}
      </dt>
      <dd className="font-mono text-sm text-slate-900">{value}</dd>
    </div>
  );
}

export default async function SystemPage() {
  await requireRole("ADMIN");

  // --- the Node.js server process ---
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const usage = process.resourceUsage();
  const loopDelay = await eventLoopDelayMs();

  // --- the host operating system ---
  const cpus = os.cpus();
  const [load1, load5, load15] = os.loadavg();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const poolLimit = Number(/[?&]connection_limit=(\d+)/.exec(process.env.DATABASE_URL ?? "")?.[1]) || null;

  // --- PostgreSQL: one OS process per connection ---
  let pg: PgProcess[] = [];
  let lockCount = 0;
  let pgError: string | null = null;
  try {
    [pg, lockCount] = await Promise.all([
      prisma.$queryRaw<PgProcess[]>`
        SELECT pid,
               backend_type,
               state,
               wait_event_type,
               EXTRACT(EPOCH FROM now() - backend_start)::float8 AS age_seconds,
               pid = pg_backend_pid() AS is_me
        FROM pg_stat_activity
        WHERE datname = current_database()
        ORDER BY backend_start`,
      prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks`.then((r) => Number(r[0].n)),
    ]);
  } catch {
    pgError = "Could not read the database's process list.";
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <PageHeader
        title="System"
        subtitle="The operating-system side of NextRound: processes, memory, CPU and the database's own processes."
        actions={<AutoRefresh seconds={5} />}
      />

      <div className="stagger grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="Server process ID" value={process.pid} hint={`parent PID ${process.ppid}`} />
        <StatCard label="Server memory (RSS)" value={mb(mem.rss)} hint="resident in physical RAM" />
        <StatCard label="CPU load (1 min)" value={load1.toFixed(2)} hint={`${cpus.length} CPU cores`} />
        <StatCard label="Database processes" value={pg.length} hint={poolLimit ? `app pool limit ${poolLimit}` : "one per connection"} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Server process (Node.js)">
          <dl className="divide-y divide-slate-100">
            <Row label="Process ID (PID)" value={process.pid} hint="the OS's number for this running program" />
            <Row label="Parent PID" value={process.ppid} hint="the process that started it (bun run dev / next)" />
            <Row label="Uptime" value={duration(process.uptime())} />
            <Row label="Resident memory (RSS)" value={mb(mem.rss)} hint="pages of this process held in RAM" />
            <Row label="JS heap used / total" value={`${mb(mem.heapUsed)} / ${mb(mem.heapTotal)}`} hint="memory managed by the garbage collector" />
            <Row label="CPU time — user / kernel" value={`${(cpu.user / 1e6).toFixed(2)} s / ${(cpu.system / 1e6).toFixed(2)} s`} hint="time spent in our code vs in system calls" />
            <Row label="Context switches — voluntary / forced" value={`${usage.voluntaryContextSwitches} / ${usage.involuntaryContextSwitches}`} hint="voluntary: waited for I/O · forced: the scheduler pre-empted us" />
            <Row label="Event-loop delay" value={`${loopDelay.toFixed(2)} ms`} hint="one thread runs all requests; high = CPU-bound work is blocking it" />
            <Row label="Runtime" value={`Node.js ${process.versions.node}`} />
          </dl>
        </Card>

        <Card title="Host operating system">
          <dl className="divide-y divide-slate-100">
            <Row label="Kernel" value={`${os.type()} ${os.release()}`} />
            <Row label="Platform / architecture" value={`${os.platform()} / ${os.arch()}`} />
            <Row label="CPU" value={`${cpus.length} × ${cpus[0]?.model ?? "unknown"}`} />
            <Row label="Load average — 1 / 5 / 15 min" value={`${load1.toFixed(2)} / ${load5.toFixed(2)} / ${load15.toFixed(2)}`} hint="average number of runnable processes; compare with the core count" />
            <Row label="Memory used / total" value={`${gb(totalMem - freeMem)} / ${gb(totalMem)}`} hint={`${((1 - freeMem / totalMem) * 100).toFixed(0)}% in use`} />
            <Row label="System uptime" value={duration(os.uptime())} />
          </dl>
        </Card>
      </div>

      <Card title={`PostgreSQL processes (${pg.length})`}>
        <p className="mb-3 text-sm text-slate-600">
          PostgreSQL is multi-process: every connection gets its own OS process (its own PID), started by the main
          server process. Our app keeps a small pool of these connections open and reuses them, like a semaphore that
          lets at most {poolLimit ?? "a few"} queries run at once. Locks currently held: <strong className="font-mono">{lockCount}</strong>.
        </p>
        {pgError ? (
          <p className="text-sm text-red-700">{pgError}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                  <th className="pb-2">PID</th><th className="pb-2">Type</th><th className="pb-2">State</th><th className="pb-2">Waiting on</th><th className="pb-2">Alive for</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pg.map((p) => (
                  <tr key={p.pid} className={p.is_me ? "bg-brand-50/60" : undefined}>
                    <td className="py-2 font-mono">
                      {p.pid}
                      {p.is_me && <span className="ml-2 font-sans text-xs text-brand-700">← running this page&apos;s query</span>}
                    </td>
                    <td className="py-2">{p.backend_type}</td>
                    <td className="py-2">{p.state ?? "—"}</td>
                    <td className="py-2">{p.wait_event_type ?? "—"}</td>
                    <td className="py-2 font-mono">{duration(p.age_seconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
