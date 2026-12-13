import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { todayInZone } from "../src/core/dates.js";
import { createGarminMock, MOCK_API_KEY, type GarminMock } from "../test/helpers/garmin-mock.js";

export const PASSPHRASE = "e2e owner passphrase 0123456789";

/** Serve the Garmin mock over real HTTP so the Worker's `fetch` can reach it. */
export async function startGarmin(port: number): Promise<{ mock: GarminMock; server: Server; url: string }> {
  const mock = createGarminMock({ today: todayInZone("Europe/Madrid") });
  const server = createServer(async (req, res) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const response = await mock.fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { mock, server, url: `http://127.0.0.1:${port}` };
}

export interface Worker {
  origin: string;
  /** The directory holding this worker's KV data. */
  state: string;
  /** Stops the worker. With `keepState`, its KV data stays for a worker started on the same `state`. */
  stop(options?: { keepState?: boolean }): Promise<void>;
  logs(): string;
}

export async function startWorker(port: number, vars: Record<string, string>, existingState?: string): Promise<Worker> {
  const state = existingState ?? mkdtempSync(join(tmpdir(), "garmin-mcp-e2e-"));
  const args = ["wrangler", "dev", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state, "--show-interactive-dev-session=false"];
  for (const [k, v] of Object.entries({ GARMIN_API_KEY: MOCK_API_KEY, OWNER_PASSPHRASE: PASSPHRASE, ...vars })) args.push("--var", `${k}:${v}`);
  const child: ChildProcess = spawn("npx", args, { env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  // `npx` starts wrangler, which starts workerd: signal the whole group, or the port stays taken.
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch {
      // already gone
    }
  };
  // The group is detached, so an interrupted test run has to take it down itself.
  const onExit = () => signal("SIGKILL");
  process.once("exit", onExit);
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));

  const origin = `http://localhost:${port}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early:\n${output}`);
    try {
      if ((await fetch(`${origin}/`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      signal("SIGKILL");
      throw new Error(`wrangler dev did not start:\n${output}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    origin,
    state,
    logs: () => output,
    async stop(options = {}) {
      signal("SIGTERM");
      for (let i = 0; i < 50 && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
      signal("SIGKILL");
      process.off("exit", onExit);
      // Wait until nothing answers on the port, so a worker restarted there is the new one.
      for (let i = 0; i < 50; i++) {
        try {
          await fetch(`${origin}/`, { signal: AbortSignal.timeout(500) });
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!options.keepState) rmSync(state, { recursive: true, force: true });
    },
  };
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

let rpcId = 0;
export async function mcp(origin: string, token: string | null, method: string, params?: unknown) {
  return fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
}
