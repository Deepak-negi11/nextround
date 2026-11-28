// OS concepts, live: processes, IPC, a barrier, a race condition and mutual exclusion.
//
//   bun run os:race            (20 processes; set WORKERS=50 for more)
//
// The parent process forks N child processes. Each child is a separate OS process (own PID) with its
// own database connection (= its own PostgreSQL backend process). After a barrier, all of them try to
// book the SAME interview slot at the same instant — twice:
//
//   1. UNSAFE  "check, then act": read the slot, see it free, then write. Many children read "free"
//              before anyone writes, so many believe they booked it → race condition / lost updates.
//   2. SAFE    the app's real bookSlot(): one conditional UPDATE … WHERE "bookedByApplicationId" IS NULL.
//              PostgreSQL row-locks the slot: one child gets in, the others wait, re-check, and change
//              nothing → mutual exclusion, exactly one winner.
//
// It builds its own throwaway data (a hidden draft drive, one slot, N test students) and deletes it at the
// end. It refuses to run against anything but a local database.
import { fork, type ChildProcess } from "node:child_process";
import { PrismaClient } from "@prisma/client";

type Mode = "unsafe" | "safe";
type FromChild =
  | { type: "ready"; dbPid: number }
  | { type: "done"; booked: boolean; ms: number };

const WORKERS = Math.min(Math.max(Number(process.env.WORKERS) || 20, 2), 60);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* ─────────────────────────── child process ─────────────────────────── */

async function runChild() {
  const [, , , slotArg, appArg, modeArg] = process.argv;
  const slotId = Number(slotArg);
  const applicationId = Number(appArg);
  const mode = modeArg as Mode;
  const prisma = new PrismaClient();

  // Open this process's own connection now, so the race isn't decided by who connects fastest.
  const [{ pid: dbPid }] = await prisma.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  process.send?.({ type: "ready", dbPid } satisfies FromChild);

  // Barrier: block until the parent says "go" to everyone at once.
  await new Promise((resolve) => process.once("message", resolve));

  const started = Date.now();
  let booked = false;
  if (mode === "unsafe") {
    // CHECK …
    const rows = await prisma.$queryRaw<{ booked: number | null }[]>`
      SELECT "bookedByApplicationId" AS booked FROM "InterviewSlot" WHERE id = ${slotId}`;
    if (rows[0].booked === null) {
      await sleep(20); // … the gap between check and act, where other processes slip in …
      // … THEN ACT (no condition: overwrites whoever got there first)
      await prisma.$executeRaw`UPDATE "InterviewSlot" SET "bookedByApplicationId" = ${applicationId} WHERE id = ${slotId}`;
      booked = true;
    }
  } else {
    // Check and act in ONE statement, protected by PostgreSQL's row lock.
    const changed = await prisma.$executeRaw`
      UPDATE "InterviewSlot" SET "bookedByApplicationId" = ${applicationId}
      WHERE id = ${slotId} AND "bookedByApplicationId" IS NULL`;
    booked = changed === 1;
  }

  process.send?.({ type: "done", booked, ms: Date.now() - started } satisfies FromChild);
  await prisma.$disconnect();
  process.exit(0);
}

/* ─────────────────────────── parent process ─────────────────────────── */

function assertLocalDatabase() {
  const url = process.env.DATABASE_URL ?? "";
  const host = /@([^:/?]+)/.exec(url)?.[1] ?? "";
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    console.error(`Refusing to run: DATABASE_URL points to "${host || "unknown"}", not a local database.`);
    console.error("This demo writes and deletes test rows. Point .env at the local Docker database first.");
    process.exit(1);
  }
}

async function race(mode: Mode, slotId: number, applicationIds: number[], studentNames: Map<number, string>, prisma: PrismaClient) {
  await prisma.interviewSlot.update({ where: { id: slotId }, data: { bookedByApplicationId: null } });

  const children: { child: ChildProcess; applicationId: number; dbPid?: number; booked?: boolean; ms?: number }[] = [];
  const ready = new Promise<void>((resolveAll) => {
    let readyCount = 0;
    for (const applicationId of applicationIds) {
      // fork() = a new OS process running this same file, with an IPC channel back to us.
      const child = fork(process.argv[1], ["--child", String(slotId), String(applicationId), mode]);
      const entry: (typeof children)[number] = { child, applicationId };
      children.push(entry);
      child.on("message", (msg: FromChild) => {
        if (msg.type === "ready") {
          entry.dbPid = msg.dbPid;
          if (++readyCount === applicationIds.length) resolveAll();
        } else {
          entry.booked = msg.booked;
          entry.ms = msg.ms;
        }
      });
    }
  });

  await ready;
  for (const c of children) c.child.send("go"); // release the barrier: everyone starts together
  await Promise.all(children.map((c) => new Promise((resolve) => c.child.once("exit", resolve))));

  const slot = await prisma.interviewSlot.findUnique({ where: { id: slotId } });
  const believed = children.filter((c) => c.booked);
  const holder = slot?.bookedByApplicationId ?? null;

  console.log(`\n━━━ ${mode === "unsafe" ? "1. UNSAFE: check, then act (no lock)" : "2. SAFE: one conditional UPDATE (row lock)"} ━━━`);
  console.log(`${children.length} child processes raced for one slot.`);
  console.log("  child PID   Postgres PID   result");
  // Show the processes that "won" first, so the winner is never hidden below the cut-off.
  const shown = [...children].sort((a, b) => Number(b.booked) - Number(a.booked));
  for (const c of shown.slice(0, 8)) {
    const result = c.booked ? (c.applicationId === holder ? "BOOKED IT ✔ (actually holds the slot)" : "thought it booked it ✘ (overwritten)") : "slot taken, gave up";
    console.log(`  ${String(c.child.pid).padEnd(11)} ${String(c.dbPid).padEnd(14)} ${result}`);
  }
  if (children.length > 8) console.log(`  … and ${children.length - 8} more`);
  console.log(`→ Processes that believe they booked the slot: ${believed.length}`);
  console.log(`→ Slot actually held by: ${holder ? studentNames.get(holder) : "nobody"}`);
  if (mode === "unsafe")
    console.log(believed.length > 1
      ? `→ RACE CONDITION: ${believed.length - 1} lost update(s) — ${believed.length} students were told "booked", only 1 really is.`
      : "→ The race didn't trigger this time (timing-dependent). Run again or set WORKERS=50.");
  else
    console.log(believed.length === 1 ? "→ MUTUAL EXCLUSION: exactly one process entered the critical section." : "→ Unexpected result.");
}

async function main() {
  assertLocalDatabase();
  const prisma = new PrismaClient();
  const tag = `osrace${Date.now()}`;
  console.log(`Parent process PID ${process.pid}: setting up ${WORKERS} test students and one interview slot…`);

  const company = await prisma.company.create({ data: { companyName: `OS race demo ${tag}` } });
  let driveId: number | null = null;
  let userIds: number[] = [];
  let applicationIds: number[] = [];
  try {
    const drive = await prisma.drive.create({
      data: { companyId: company.id, jobRole: "OS demo", package: 1, applicationDeadline: new Date(), driveStatus: "DRAFT" },
    });
    driveId = drive.id;
    const round = await prisma.round.create({
      data: { driveId: drive.id, roundNumber: 1, roundType: "Technical Interview", roundStatus: "ANNOUNCED" },
    });
    const slot = await prisma.interviewSlot.create({
      data: { roundId: round.id, startAt: new Date(Date.now() + 3600_000), endAt: new Date(Date.now() + 7200_000) },
    });
    const users = await prisma.user.createManyAndReturn({
      data: Array.from({ length: WORKERS }, (_, i) => ({
        email: `${tag}-${i + 1}@example.invalid`, passwordHash: "x", name: `Student ${i + 1}`, role: "STUDENT" as const,
      })),
    });
    userIds = users.map((u) => u.id);
    const students = await prisma.student.createManyAndReturn({
      data: users.map((u, i) => ({
        userId: u.id, rollNo: `${tag}-${i + 1}`.toUpperCase(), branch: "CSE", cgpa: 8, activeBacklogs: 0, graduationYear: 2027,
      })),
    });
    const applications = await prisma.application.createManyAndReturn({
      data: students.map((s) => ({ studentId: s.id, driveId: drive.id, applicationStatus: "IN_PROGRESS" as const })),
    });
    applicationIds = applications.map((a) => a.id);
    const names = new Map(applications.map((a, i) => [a.id, users[i].name]));

    await race("unsafe", slot.id, applicationIds, names, prisma);
    await race("safe", slot.id, applicationIds, names, prisma);
  } finally {
    // Remove everything the demo created.
    await prisma.application.deleteMany({ where: { id: { in: applicationIds } } });
    if (driveId) await prisma.drive.delete({ where: { id: driveId } }); // cascades: round, slot
    await prisma.company.delete({ where: { id: company.id } });
    await prisma.student.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
    console.log("\nTest data removed.");
  }
}

if (process.argv[2] === "--child") {
  runChild().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
