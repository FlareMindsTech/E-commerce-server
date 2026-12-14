import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-pm2-entry";

const { isEntryPoint } = await import("../index.js");

test("isEntryPoint matches direct execution and PM2 ProcessContainerFork wrapper via pm_exec_path", () => {
  const indexPath = path.resolve("index.js");
  const indexUrl = pathToFileURL(indexPath).href;

  // Direct `node index.js`
  assert.equal(
    isEntryPoint({
      metaUrl: indexUrl,
      argv1: indexPath,
      pmExecPath: undefined,
    }),
    true
  );

  // PM2 fork mode (`ProcessContainerFork.js` as argv[1], target script in pm_exec_path)
  assert.equal(
    isEntryPoint({
      metaUrl: indexUrl,
      argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
      pmExecPath: indexPath,
    }),
    true
  );

  // Imported as a module by a test runner or another script
  assert.equal(
    isEntryPoint({
      metaUrl: indexUrl,
      argv1: path.resolve("tests/pm2Entry.test.js"),
      pmExecPath: undefined,
    }),
    false
  );

  // Imported as a module by another script running under PM2
  assert.equal(
    isEntryPoint({
      metaUrl: indexUrl,
      argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
      pmExecPath: path.resolve("worker.js"),
    }),
    false
  );
});

