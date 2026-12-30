import crypto from "node:crypto";
import net from "node:net";
import readline from "node:readline";
import type { HubClientCommand, HubServerEvent } from "../../../contracts/src/index.ts";

export function attachToLeaderHub(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let closed = false;

    socket.on("error", (err) => {
      if (!closed) {
        console.error(`[AutoDev] Cannot connect to Leader Hub at ${socketPath}: ${err.message}`);
        console.error(`Run "npm run daemon" in another terminal first, or use "npm run cli" for solo mode.`);
        reject(err);
      }
    });

    socket.on("connect", () => {
      console.log(`[AutoDev] Connected to Leader Hub (${socketPath})`);
      console.log(
        "Commands: /status | /decisions | /decide <DEC-id> <option> | /steer <msg> | /abort | /quit",
      );
      process.stdout.write("\nautodev> ");
    });

    const serverRl = readline.createInterface({ input: socket });
    serverRl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const frame = JSON.parse(trimmed) as HubServerEvent;
        renderServerEvent(frame);
      } catch {
        console.log(trimmed);
      }
    });

    const inputRl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const sendCmd = (cmd: HubClientCommand) => {
      socket.write(JSON.stringify(cmd) + "\n");
    };

    inputRl.on("line", (rawLine) => {
      const line = rawLine.trim();
      if (!line) {
        process.stdout.write("autodev> ");
        return;
      }

      if (line === "/quit" || line === "/exit") {
        closed = true;
        inputRl.close();
        socket.end();
        resolve();
        return;
      }

      if (line === "/status") {
        sendCmd({ id: crypto.randomUUID(), type: "get_status" });
      } else if (line === "/decisions") {
        sendCmd({ id: crypto.randomUUID(), type: "list_decisions" });
      } else if (line === "/abort") {
        sendCmd({ id: crypto.randomUUID(), type: "abort_leader" });
      } else if (line.startsWith("/steer ")) {
        sendCmd({
          id: crypto.randomUUID(),
          type: "send_message",
          message: {
            id: crypto.randomUUID(),
            channel: "cli",
            senderId: process.env.USER ?? "cli-user",
            text: line.slice("/steer ".length).trim(),
            mode: "steer",
            timestamp: new Date().toISOString(),
          },
        });
      } else if (line.startsWith("/decide ")) {
        const rest = line.slice("/decide ".length).trim();
        const firstSpace = rest.indexOf(" ");
        if (firstSpace === -1) {
          console.log("Usage: /decide <decisionId> <selectedOption>");
        } else {
          const decisionId = rest.slice(0, firstSpace).trim();
          const selectedOption = rest.slice(firstSpace + 1).trim();
          sendCmd({
            id: crypto.randomUUID(),
            type: "resolve_decision",
            resolution: {
              decisionId,
              selectedOption,
              resolvedBy: process.env.USER ?? "cli-user",
              channel: "cli",
            },
          });
        }
      } else {
        sendCmd({
          id: crypto.randomUUID(),
          type: "send_message",
          message: {
            id: crypto.randomUUID(),
            channel: "cli",
            senderId: process.env.USER ?? "cli-user",
            text: line,
            mode: "auto",
            timestamp: new Date().toISOString(),
          },
        });
      }
      process.stdout.write("autodev> ");
    });

    socket.on("close", () => {
      if (!closed) {
        closed = true;
        console.log("\n[AutoDev] Disconnected from Leader Hub.");
        inputRl.close();
        resolve();
      }
    });
  });
}

function renderServerEvent(frame: HubServerEvent): void {
  if (frame.type === "ack") {
    if (!frame.ok) {
      console.error(`\n[Hub Error] ${frame.error ?? "unknown error"}`);
    } else if (frame.data !== undefined) {
      console.log(`\n[Hub] ${JSON.stringify(frame.data, null, 2)}`);
    }
    return;
  }

  if (frame.type === "outbound") {
    const msg = frame.message;
    console.log(`\n========== [${msg.kind.toUpperCase()}] ${msg.title} ==========`);
    console.log(msg.body);
    if (msg.decisionId && msg.options) {
      console.log(`Decision ID: ${msg.decisionId}`);
      msg.options.forEach((opt, i) => console.log(`  ${i + 1}. ${opt.label}`));
      console.log(`Resolve with: /decide ${msg.decisionId} <option>`);
    }
    console.log("=====================================================");
    return;
  }

  if (frame.type === "decision_resolved") {
    console.log(
      `\n[Decision Resolved] ${frame.resolution.decisionId} -> "${frame.resolution.selectedOption}" (by ${frame.resolution.resolvedBy} via ${frame.resolution.channel})`,
    );
    return;
  }

  if (frame.type === "hub_notice") {
    console.log(`\n[Hub ${frame.level.toUpperCase()}] ${frame.message}`);
    return;
  }

  if (frame.type === "leader_event") {
    const ev = frame.event;
    if (ev.type === "message_update") {
      const sub = ev.assistantMessageEvent as Record<string, unknown> | undefined;
      if (sub?.type === "text_delta" && typeof sub.delta === "string") {
        process.stdout.write(sub.delta);
      }
    } else if (ev.type === "tool_execution_start") {
      console.log(`\n[Leader Tool] -> ${String(ev.toolName ?? "unknown")}`);
    } else if (ev.type === "agent_end") {
      process.stdout.write("\nautodev> ");
    }
  }
}
