// RED6 only: the application-startup side of test/main-passcode-startup-interruption.postgres.test.ts,
// run in its own process by that test. Not part of the main suite.
//
// Observation without suppression: before the application loads, two pg.Client prototype methods
// are wrapped to write structured JSON-line markers to RED6_MARKERS, then call the originals
// unchanged. `connect` records which code opened the connection; `emit` records the backend
// process ID on connect, and any "error" emitted while no listener is attached (which Node then
// raises as an uncaught exception, exactly as it would without this wrapper).
//
// Modes (RED6_MODE):
//   app     - start the application (its first query runs every pending migration) and record
//             whether startup completed or failed with which database error;
//   harness - open a bare client from this file, with no error listener, and run a long query the
//             parent terminates: a positive control that the markers attribute harness errors.
import { appendFileSync } from "node:fs";
import pg from "pg";
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const file = process.env.RED6_MARKERS!;
const mode = process.env.RED6_MODE;
const mark = (event: Record<string, unknown>) =>
  appendFileSync(file, `${JSON.stringify({ at: Date.now(), workerPid: process.pid, ...event })}\n`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Tagged = pg.Client & { red6Origin?: string; processID?: number };
function originOf(stack: string) {
  if (/src[\\/]lib[\\/]db-postgres\.ts/.test(stack)) return "app";
  if (/red6-startup-probe\.ts/.test(stack)) return "harness";
  return "unknown";
}
const connect = pg.Client.prototype.connect;
pg.Client.prototype.connect = function (this: Tagged, ...args: unknown[]) {
  this.red6Origin = originOf(new Error().stack ?? "");
  return (connect as (...a: unknown[]) => unknown).apply(this, args);
} as typeof pg.Client.prototype.connect;
const emit = pg.Client.prototype.emit;
pg.Client.prototype.emit = function (this: Tagged, event: string | symbol, ...args: unknown[]) {
  if (event === "connect") mark({ event: "client-connect", origin: this.red6Origin, backendPid: this.processID });
  if (event === "error" && this.listenerCount("error") === 0) {
    const error = args[0] as { message?: string; code?: string } | undefined;
    mark({ event: "unhandled-client-error", origin: this.red6Origin, backendPid: this.processID, message: error?.message, code: error?.code });
  }
  return emit.call(this, event, ...args);
} as typeof pg.Client.prototype.emit;

it(`red6 startup probe (${mode})`, async () => {
  mark({ event: "probe-start", mode });
  if (mode === "harness") {
    const client = new pg.Client({ connectionString: process.env.ARTIFACT_DATABASE_URL });
    await client.connect();
    mark({ event: "harness-ready", backendPid: (client as Tagged).processID });
    const result = await client.query("SELECT pg_sleep(60)").then(() => ({ outcome: "completed" }), (e: { code?: string; message?: string }) => ({ outcome: "rejected", code: e.code, message: e.message }));
    mark({ event: "harness-query", ...result });
    await sleep(1500);
    mark({ event: "probe-end" });
    return;
  }
  const { rbacQuery, closeDbForTests } = await import("@/lib/db");
  const result = await rbacQuery("SELECT 1 AS ok").then(
    () => ({ outcome: "started" }),
    (e: { code?: string; message?: string }) => ({ outcome: "rejected", code: e.code, message: e.message }),
  );
  mark({ event: "startup", ...result });
  await sleep(1500); // late connection events surface here, inside the observed window
  await closeDbForTests().catch(() => undefined);
  mark({ event: "probe-end" });
  expect(result.outcome).toMatch(/started|rejected/);
});
