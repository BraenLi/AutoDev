import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";

export interface PiRpcSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export interface PiRpcResponse {
  id?: string;
  type: "response";
  success: boolean;
  data?: unknown;
  error?: string;
}

export type PiRpcEvent = Record<string, unknown> & { type: string };

interface PendingRequest {
  resolve: (value: PiRpcResponse) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class PiRpcClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private reqCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private closed = false;
  private options: PiRpcSpawnOptions;

  constructor(options: PiRpcSpawnOptions) {
    super();
    this.options = options;
  }

  start(): void {
    if (this.proc) {
      throw new Error("PiRpcClient is already started");
    }

    this.closed = false;
    const args = this.options.args.includes("--mode")
      ? this.options.args
      : ["--mode", "rpc", ...this.options.args];

    const proc = spawn(this.options.command, args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    this.rl = readline.createInterface({ input: proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as PiRpcEvent;
        this.handleLine(parsed);
      } catch {
        this.emit("raw_stdout", trimmed);
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      this.emit("stderr", chunk.toString("utf8"));
    });

    proc.on("error", (err) => {
      this.failAllPending(new Error(`Pi process error: ${err.message}`));
      this.emit("error", err);
    });

    proc.on("exit", (code, signal) => {
      this.closed = true;
      this.failAllPending(
        new Error(`Pi process exited (code=${String(code)}, signal=${String(signal)})`),
      );
      this.emit("exit", { code, signal });
    });
  }

  isRunning(): boolean {
    return this.proc !== null && !this.closed && this.proc.exitCode === null;
  }

  private handleLine(record: PiRpcEvent): void {
    if (record.type === "response" && typeof record.id === "string") {
      const pending = this.pending.get(record.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(record.id);
        pending.resolve(record as unknown as PiRpcResponse);
        return;
      }
    }
    this.emit("event", record);
  }

  private failAllPending(error: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(error);
      this.pending.delete(id);
    }
  }

  async sendCommand(
    payload: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<PiRpcResponse> {
    if (!this.proc || this.closed) {
      throw new Error("Cannot send command: Pi RPC process is not running");
    }

    const id = `rpc-${++this.reqCounter}`;
    const message = JSON.stringify({ id, ...payload }) + "\n";

    return new Promise<PiRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command "${String(payload.type)}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      this.proc!.stdin.write(message, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<PiRpcResponse> {
    return this.sendCommand({
      type: "prompt",
      message,
      ...(streamingBehavior ? { streamingBehavior } : {}),
    });
  }

  steer(message: string): Promise<PiRpcResponse> {
    return this.sendCommand({ type: "steer", message });
  }

  followUp(message: string): Promise<PiRpcResponse> {
    return this.sendCommand({ type: "follow_up", message });
  }

  abort(): Promise<PiRpcResponse> {
    return this.sendCommand({ type: "abort" }, 10_000);
  }

  getState(): Promise<PiRpcResponse> {
    return this.sendCommand({ type: "get_state" }, 10_000);
  }

  waitForAgentEnd(timeoutMs: number): Promise<PiRpcEvent> {
    return new Promise<PiRpcEvent>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off("event", onEvent);
        this.off("exit", onExit);
      };

      const onEvent = (event: PiRpcEvent) => {
        if (event.type === "agent_end" && !settled) {
          settled = true;
          cleanup();
          resolve(event);
        }
      };

      const onExit = ({ code, signal }: { code: number | null; signal: string | null }) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Pi exited before agent_end (code=${String(code)}, signal=${String(signal)})`));
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`Timed out waiting for agent_end after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.on("event", onEvent);
      this.on("exit", onExit);
    });
  }

  async stop(graceMs = 3_000): Promise<void> {
    if (!this.proc || this.closed) return;

    const proc = this.proc;
    this.rl?.close();

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };

      proc.once("exit", finish);
      try {
        proc.stdin.end();
        proc.kill("SIGTERM");
      } catch {
        finish();
      }

      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, graceMs);
    });
  }
}
