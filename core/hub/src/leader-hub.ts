import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import {
  type AutoDevConfig,
  type DecisionRecord,
  type DecisionResolution,
  type HubClientCommand,
  type HubServerEvent,
  type InboundMessage,
  type OutboundMessage,
} from "../../contracts/src/index.ts";
import { PiRpcClient, TaskStore, type PiRpcEvent } from "../../harness/src/index.ts";
import { DecisionBus } from "./decision-bus.ts";

export interface OutboundSink {
  sendOutbound(message: OutboundMessage): Promise<void> | void;
  onDecisionResolved?(resolution: DecisionResolution): Promise<void> | void;
}

export interface LeaderHubOptions {
  repoRoot: string;
  config: AutoDevConfig;
  socketPath?: string;
  internalPort?: number;
}

export class LeaderHub extends EventEmitter {
  private repoRoot: string;
  private config: AutoDevConfig;
  private socketPath: string;
  private internalPort: number;
  private store: TaskStore;
  private decisions: DecisionBus;
  private leader: PiRpcClient | null = null;
  private socketServer: net.Server | null = null;
  private internalServer: http.Server | null = null;
  private clients = new Set<net.Socket>();
  private sinks = new Set<OutboundSink>();
  private leaderBusy = false;
  private internalBaseUrl = "";

  constructor(options: LeaderHubOptions) {
    super();
    this.repoRoot = path.resolve(options.repoRoot);
    this.config = options.config;
    this.socketPath =
      options.socketPath ?? path.resolve(this.repoRoot, this.config.runtimeDir, "leader.sock");
    this.internalPort = options.internalPort ?? 0;
    this.store = new TaskStore(this.repoRoot, this.config.runtimeDir);
    this.decisions = new DecisionBus(this.store);
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getInternalBaseUrl(): string {
    return this.internalBaseUrl;
  }

  isLeaderBusy(): boolean {
    return this.leaderBusy;
  }

  registerSink(sink: OutboundSink): void {
    this.sinks.add(sink);
  }

  unregisterSink(sink: OutboundSink): void {
    this.sinks.delete(sink);
  }

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    try {
      await this.startInternalBridge();
      await this.startSocketServer();
      this.startLeaderAgent();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async startInternalBridge(): Promise<void> {
    this.internalServer = http.createServer((req, res) => {
      void this.handleInternalRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.internalServer!.once("error", reject);
      this.internalServer!.listen(this.internalPort, "127.0.0.1", () => {
        const addr = this.internalServer!.address();
        const port = typeof addr === "object" && addr ? addr.port : this.internalPort;
        this.internalBaseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  async notifyHuman(outbound: OutboundMessage): Promise<void> {
    await this.dispatchOutbound(outbound);
  }

  async requestHumanDecision(
    record: DecisionRecord,
    outbound: OutboundMessage,
  ): Promise<DecisionResolution> {
    const waitPromise = this.decisions.registerAndWait(record, outbound);
    await this.dispatchOutbound(outbound);
    return waitPromise;
  }

  private async handleInternalRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405).end("Method Not Allowed");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
      string,
      unknown
    >;

    if (req.url === "/internal/notify") {
      const outbound = body as unknown as OutboundMessage;
      await this.notifyHuman(outbound);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/internal/decision") {
      const record = body.decision as DecisionRecord;
      const outbound = body.outbound as OutboundMessage;
      try {
        const resolution = await this.requestHumanDecision(record, outbound);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, resolution }));
      } catch (err) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
      }
      return;
    }

    res.writeHead(404).end("Not Found");
  }

  private async startSocketServer(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }

    this.socketServer = net.createServer((socket) => {
      this.clients.add(socket);
      const rl = readline.createInterface({ input: socket });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const cmd = JSON.parse(trimmed) as HubClientCommand;
          void this.handleClientCommand(socket, cmd);
        } catch (err) {
          this.sendToSocket(socket, {
            type: "ack",
            ok: false,
            error: `Invalid JSON frame: ${(err as Error).message}`,
          });
        }
      });

      socket.on("close", () => {
        rl.close();
        this.clients.delete(socket);
      });
      socket.on("error", () => {
        this.clients.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.socketServer!.once("error", reject);
      this.socketServer!.listen(this.socketPath, () => resolve());
    });
  }

  private startLeaderAgent(): void {
    const leaderConfigDir = path.join(this.repoRoot, ".pi");
    const sessionDir = path.resolve(this.repoRoot, this.config.runtimeDir, "sessions", "leader");
    fs.mkdirSync(sessionDir, { recursive: true });

    const args = ["--mode", "rpc", "--approve", "--session-dir", sessionDir, "--tools", "read,write,edit"];
    if (this.config.models.leader && this.config.models.leader.trim().length > 0) {
      args.push("--model", this.config.models.leader.trim());
    }

    this.leader = new PiRpcClient({
      command: this.config.piCommand,
      args,
      cwd: this.repoRoot,
      env: {
        PI_CODING_AGENT_DIR: leaderConfigDir,
        AUTODEV_REPO_ROOT: this.repoRoot,
        AUTODEV_HUB_INTERNAL_URL: this.internalBaseUrl,
      },
    });

    this.leader.on("event", (event: PiRpcEvent) => {
      if (event.type === "agent_start") this.leaderBusy = true;
      if (event.type === "agent_end") this.leaderBusy = false;
      this.broadcast({ type: "leader_event", event });
      this.emit("leader_event", event);
    });

    this.leader.on("stderr", (text: string) => {
      this.broadcast({ type: "hub_notice", level: "warn", message: text.trim() });
    });

    this.leader.on("exit", ({ code, signal }: { code: number | null; signal: string | null }) => {
      this.leaderBusy = false;
      this.broadcast({
        type: "hub_notice",
        level: "error",
        message: `Leader Pi process exited (code=${String(code)}, signal=${String(signal)})`,
      });
    });

    this.leader.start();
  }

  async submitInboundMessage(msg: InboundMessage): Promise<{ ok: boolean; routedAs?: string; error?: string }> {
    if (!this.leader || !this.leader.isRunning()) {
      return { ok: false, error: "Leader Pi agent is not running" };
    }

    const decorated = this.formatInboundForLeader(msg);
    const desiredMode = msg.mode ?? "auto";
    const route =
      desiredMode === "auto" ? (this.leaderBusy ? "steer" : "prompt") : desiredMode;

    let res;
    if (route === "steer") {
      res = await this.leader.steer(decorated);
    } else if (route === "follow_up") {
      res = await this.leader.followUp(decorated);
    } else {
      res = await this.leader.prompt(decorated);
    }

    return { ok: res.success, routedAs: route, error: res.error };
  }

  async submitDecisionResolution(
    resolution: DecisionResolution,
  ): Promise<{ ok: boolean; error?: string }> {
    const res = this.decisions.resolveDecision(resolution);
    if (!res.ok) return { ok: false, error: res.error };

    this.broadcast({ type: "decision_resolved", resolution });
    for (const sink of this.sinks) {
      if (sink.onDecisionResolved) {
        await sink.onDecisionResolved(resolution);
      }
    }
    return { ok: true };
  }

  private async dispatchOutbound(message: OutboundMessage): Promise<void> {
    this.broadcast({ type: "outbound", message });
    for (const sink of this.sinks) {
      await sink.sendOutbound(message);
    }
  }

  private formatInboundForLeader(msg: InboundMessage): string {
    const meta = [
      `channel=${msg.channel}`,
      `sender=${msg.senderId}`,
      msg.chatId ? `chatId=${msg.chatId}` : "",
      msg.threadId ? `threadId=${msg.threadId}` : "",
      msg.taskId ? `taskId=${msg.taskId}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    return `[Inbound: ${meta}]\n${msg.text}`;
  }

  private async handleClientCommand(socket: net.Socket, cmd: HubClientCommand): Promise<void> {
    try {
      if (cmd.type === "send_message") {
        const res = await this.submitInboundMessage(cmd.message);
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: res.ok,
          data: { routedAs: res.routedAs },
          error: res.error,
        });
        return;
      }

      if (cmd.type === "resolve_decision") {
        const res = await this.submitDecisionResolution(cmd.resolution);
        this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: res.ok, error: res.error });
        return;
      }

      if (cmd.type === "abort_leader") {
        if (!this.leader?.isRunning()) {
          this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: false, error: "Leader not running" });
          return;
        }
        const res = await this.leader.abort();
        this.sendToSocket(socket, { id: cmd.id, type: "ack", ok: res.success, error: res.error });
        return;
      }

      if (cmd.type === "get_status") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: {
            leaderRunning: Boolean(this.leader?.isRunning()),
            leaderBusy: this.leaderBusy,
            connectedClients: this.clients.size,
            pendingDecisions: this.decisions.listPending().length,
            tasks: this.store.listTasks().map((t) => ({
              taskId: t.taskId,
              title: t.title,
              state: t.state,
              reworkRound: t.reworkRound,
            })),
          },
        });
        return;
      }

      if (cmd.type === "list_decisions") {
        this.sendToSocket(socket, {
          id: cmd.id,
          type: "ack",
          ok: true,
          data: this.decisions.listPending().map((p) => p.record),
        });
        return;
      }
    } catch (err) {
      this.sendToSocket(socket, {
        id: cmd.id,
        type: "ack",
        ok: false,
        error: (err as Error).message,
      });
    }
  }

  private sendToSocket(socket: net.Socket, event: HubServerEvent): void {
    if (!socket.destroyed) {
      socket.write(JSON.stringify(event) + "\n");
    }
  }

  private broadcast(event: HubServerEvent): void {
    const frame = JSON.stringify(event) + "\n";
    for (const client of this.clients) {
      if (!client.destroyed) {
        client.write(frame);
      }
    }
  }

  async stop(): Promise<void> {
    this.decisions.cancelAll("LeaderHub shutting down");
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();

    if (this.leader) {
      await this.leader.stop();
      this.leader = null;
    }
    if (this.socketServer) {
      await new Promise<void>((resolve) => this.socketServer!.close(() => resolve()));
      this.socketServer = null;
    }
    if (fs.existsSync(this.socketPath)) {
      fs.unlinkSync(this.socketPath);
    }
    if (this.internalServer) {
      this.internalServer.closeAllConnections();
      await new Promise<void>((resolve) => this.internalServer!.close(() => resolve()));
      this.internalServer = null;
    }
  }
}
