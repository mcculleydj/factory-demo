import type { ExitInfo } from './proof.js';

export type ModelRole = 'main' | 'auxiliary' | 'unknown';

export interface ModelUsage {
  id: string;
  role: ModelRole;
  inputTokens: number | null;
  outputTokens: number | null;
  credits: number | null;
  /** The CLI's own USD estimate (claude `costUSD`, a list-price figure, not billing). Absent for adapters that report credits. */
  costUsd?: number | null;
  calls: number | null;
}

export interface ToolEvent {
  name: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
}

/** A tool call the CLI refused to run because its arguments were malformed. Agent behavior, not a permission problem. */
export interface RejectedToolCall {
  tool: string;
  message: string;
}

export interface PermissionDenial {
  tool: string;
  /** True when the tool is one the capability spec grants. A denial of such a tool is a harness problem. */
  inSpec: boolean;
}

/** What an adapter learned from the agent's output. Adapters never grade. */
export interface Observation {
  models: ModelUsage[];
  mainLoop: {
    /** Models seen on main-loop turns. */
    models: string[];
    /**
     * complete: the final usage record arrived. partial: only events up to a kill or truncation.
     * ambiguous: several models with no way to tell which ran the main loop. none: no evidence.
     */
    proof: 'complete' | 'partial' | 'ambiguous' | 'none';
  };
  toolEvents: ToolEvent[];
  permissionDenials: PermissionDenial[];
  /** Calls the CLI rejected for invalid arguments. They are not in permissionDenials and never stop grading. */
  rejectedToolCalls?: RejectedToolCall[];
  serverToolUse: { webSearch: number; webFetch: number };
  completed: boolean;
  /**
   * Set when the CLI itself reported that no model response ever arrived (provider unreachable, rejected credentials)
   * and no tokens were used. The agent never ran, so this says nothing about the agent.
   */
  noModelResponse?: { cause: string };
  claim: string | null;
  truncatedLastLine: boolean;
}

export interface Capabilities {
  read: boolean;
  edit: boolean;
  shell: boolean;
  web: false;
  mcp: false;
  subagents: false;
}

export interface CommandSpec {
  argv: string[];
  /** Non-secret environment for the agent process. */
  env: Record<string, string>;
  /** Names of environment variables carrying credentials; values come from the host environment. */
  secretEnv: string[];
  /** Hosts the proxy must allow for this agent. */
  allowedHosts: string[];
  /** Files to copy into the container before the agent starts. */
  files: { hostPath: string; containerPath: string }[];
}

export interface AgentAdapter {
  readonly id: string;
  buildCommand(input: { model: string; effort?: string; capabilities: Capabilities; promptPath: string; extraArgs: string[]; mode: 'real' | 'smoke' }): CommandSpec;
  /** `exit` is optional so existing callers keep working; a killed run then cannot be reported as fully proven. */
  parseEvents(stdout: string, stderr: string, exit?: ExitInfo): Observation;
}
