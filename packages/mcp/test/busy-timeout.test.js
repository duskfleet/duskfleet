/**
 * Several Duskfleet processes write one database. A write that meets another process's
 * transaction waits (PRAGMA busy_timeout) instead of failing at once with "database is locked",
 * and processes migrating the same file at once never apply a migration twice.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import "./helpers.js";
import { BUSY_TIMEOUT_MS, isSqliteBusy, openDatabase, retryBusy } from "@duskfleet/core";

/** Another process holding a write transaction on the file for `holdMs`. Resolves once it holds it. */
function holdWriteLock(file, holdMs) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       process.stdout.write("locked\\n");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, Number(process.argv[2]));`,
      file,
      String(holdMs),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  return new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve(child));
    child.once("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
}

test("openDatabase sets a busy timeout, so a write waits for another process's transaction", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "duskfleet-busy-"));
  const db = openDatabase(dataDir);
  try {
    assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, BUSY_TIMEOUT_MS);

    const holder = await holdWriteLock(path.join(dataDir, "duskfleet.db"), 400);
    const before = Date.now();
    // Without the timeout this throws SQLITE_BUSY at once; with it, it lands once the holder commits.
    db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (9999, ?)").run("test");
    const waitedMs = Date.now() - before;
    assert.ok(waitedMs >= 200, `waited for the lock (${waitedMs} ms)`);
    assert.equal(db.prepare("SELECT version FROM schema_migrations WHERE version = 9999").get().version, 9999);
    await new Promise((resolve) => holder.once("exit", resolve));
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("switching a rollback-mode file to WAL waits for another process's write lock (#625)", async () => {
  // SQLite refuses the switch at once, busy timeout or not: it upgrades a read to a write.
  const dataDir = mkdtempSync(path.join(tmpdir(), "duskfleet-walswitch-"));
  const file = path.join(dataDir, "duskfleet.db");
  try {
    const seed = new DatabaseSync(file);
    seed.exec("CREATE TABLE seed (x INTEGER)");
    seed.close();
    const holder = await holdWriteLock(file, 400);
    const db = openDatabase(dataDir);
    try {
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
      assert.ok(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n > 0);
    } finally {
      db.close();
    }
    await new Promise((resolve) => holder.once("exit", resolve));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retryBusy retries only SQLITE_BUSY, and gives up with the last error after its timeout", () => {
  const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
  assert.equal(isSqliteBusy(busy), true);
  assert.equal(isSqliteBusy(Object.assign(new Error("snapshot"), { errcode: 517 })), true); // SQLITE_BUSY_SNAPSHOT
  assert.equal(isSqliteBusy(Object.assign(new Error("constraint"), { errcode: 19 })), false);
  assert.equal(isSqliteBusy(new Error("plain")), false);

  let calls = 0;
  const value = retryBusy(() => {
    calls++;
    if (calls < 3) throw busy;
    return "ok";
  });
  assert.equal(value, "ok");
  assert.equal(calls, 3);

  calls = 0;
  const other = Object.assign(new Error("constraint"), { errcode: 19 });
  assert.throws(
    () =>
      retryBusy(() => {
        calls++;
        throw other;
      }),
    (e) => e === other,
  );
  assert.equal(calls, 1);

  const before = Date.now();
  assert.throws(
    () =>
      retryBusy(() => {
        throw busy;
      }, 50),
    (e) => e === busy,
  );
  assert.ok(Date.now() - before >= 50);
});

/** A process that opens the database in `dataDir` (running its pending migrations) and exits. */
function openInChild(dataDir) {
  const core = import.meta.resolve("@duskfleet/core");
  const code = `import(${JSON.stringify(core)}).then((m) => {
    try { m.openDatabase(process.argv[1]).close(); }
    catch (e) { process.stderr.write(e.message); process.exitCode = 1; }
  });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, dataDir], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => {
    err += d;
  });
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, err })));
}

test("processes opening a fresh database together all start, each migration applied once (#540)", async () => {
  for (let round = 0; round < 4; round++) {
    const dataDir = mkdtempSync(path.join(tmpdir(), "duskfleet-migrace-"));
    try {
      const results = await Promise.all([openInChild(dataDir), openInChild(dataDir), openInChild(dataDir)]);
      for (const r of results) assert.equal(r.code, 0, `round ${round}: ${r.err}`);
      // Same schema as one process alone would leave: every version recorded, none missing.
      // Read without openDatabase for the raced file, so nothing is migrated by the check itself.
      const versions = (dir, migrate) => {
        const db = migrate ? openDatabase(dir) : new DatabaseSync(path.join(dir, "duskfleet.db"));
        try {
          return db
            .prepare("SELECT version FROM schema_migrations ORDER BY version")
            .all()
            .map((r) => r.version);
        } finally {
          db.close();
        }
      };
      const alone = mkdtempSync(path.join(tmpdir(), "duskfleet-migalone-"));
      try {
        assert.deepEqual(versions(dataDir, false), versions(alone, true));
      } finally {
        rmSync(alone, { recursive: true, force: true });
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
