import path from "node:path";
import {
  loadAutoDevConfig,
  type ProposalStatus,
  type WorkerRole,
} from "../../core/contracts/src/index.ts";
import { EvolutionManager } from "../../core/harness/src/index.ts";

interface PiToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
}

interface PiExtensionAPI {
  registerTool(tool: PiToolDef): void;
}

function jsonText(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export default function evolutionExtension(pi: PiExtensionAPI): void {
  const repoRoot = path.resolve(process.env.AUTODEV_REPO_ROOT ?? process.cwd());
  const config = loadAutoDevConfig(repoRoot);
  const evolution = new EvolutionManager(repoRoot, config);

  pi.registerTool({
    name: "get_cell_health",
    label: "Get Agent Cell Health",
    description:
      "Inspect health metrics (charter size, skill count, memory bloat, pending proposals) for PM/, Dev/, QA/ cells.",
    parameters: {
      type: "object",
      properties: {
        role: {
          type: "string",
          enum: ["pm", "dev", "qa"],
          description: "Optional specific cell role; omit to inspect all 3 cells",
        },
      },
    },
    async execute(_id, params) {
      const role = params.role as WorkerRole | undefined;
      return jsonText(role ? evolution.getCellHealth(role) : evolution.getAllCellsHealth());
    },
  });

  pi.registerTool({
    name: "list_proposals",
    label: "List Charter Proposals",
    description: "List charter revision proposals submitted by PM, Dev, or QA cells.",
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Filter by role" },
        status: {
          type: "string",
          enum: ["pending", "approved", "rejected"],
          description: "Filter by proposal status (default: all)",
        },
      },
    },
    async execute(_id, params) {
      return jsonText(
        evolution.listProposals(
          params.role as WorkerRole | undefined,
          params.status as ProposalStatus | undefined,
        ),
      );
    },
  });

  pi.registerTool({
    name: "review_proposal",
    label: "Review Charter Proposal",
    description:
      "Approve or reject a cell's charter revision proposal. Approval safely appends the change to <Cell>/.pi/AGENTS.md and logs it.",
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Cell role" },
        proposalId: { type: "string", description: "Proposal ID (e.g. PROP-PM-001)" },
        decision: { type: "string", enum: ["approve", "reject"], description: "Review decision" },
        reason: { type: "string", description: "Rationale for approving or rejecting" },
      },
      required: ["role", "proposalId", "decision", "reason"],
    },
    async execute(_id, params) {
      return jsonText(
        evolution.reviewProposal(
          params.role as WorkerRole,
          String(params.proposalId),
          params.decision as "approve" | "reject",
          String(params.reason),
          "leader",
        ),
      );
    },
  });

  pi.registerTool({
    name: "dispatch_purification",
    label: "Dispatch Cell Self-Purification",
    description:
      "Run a sandboxed self-purification Pi session inside PM/, Dev/, or QA/ so the cell can deduplicate memory, refine skills, and prevent Context Rot without touching product/.",
    parameters: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["pm", "dev", "qa"], description: "Target cell role" },
        focus: {
          type: "string",
          description: "Optional specific theme or recurring defect pattern to focus purification on",
        },
      },
      required: ["role"],
    },
    async execute(_id, params) {
      return jsonText(
        await evolution.dispatchPurification(
          params.role as WorkerRole,
          params.focus ? String(params.focus) : undefined,
        ),
      );
    },
  });
}
