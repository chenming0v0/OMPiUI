import {
  PI_COMMAND_SPECS,
  piSpecToCapability,
  type JsonObject,
  type JsonValue,
  type PackageProgress,
  type PiCapability,
  type PiCapabilityScope,
  type RegistrySnapshot,
} from "@ompiui/protocol";
import { readDiscoveredSkill } from "./omp/omp-skill-details.js";
import type { CatalogProvider, SessionRuntime } from "./runtime.js";
import * as P from "./params.js";
import {
  getPreviewSettings,
  setPreviewSettings,
} from "./omp/preview-settings.js";
import { getTitleSettings, setTitleSettings } from "./omp/title-settings.js";

export interface ProviderAuthGateway {
  listProviders(): Promise<JsonValue>;
  listActiveFlows(): JsonValue;
  listModels(): Promise<JsonValue>;
  start(providerId: string, authType: "api_key" | "oauth"): Promise<JsonValue>;
  respond(flowId: string, promptId: string, value: string): void;
  cancel(flowId: string): void;
  logout(providerId: string): Promise<void>;
  inspect(): Promise<JsonValue>;
  setRuntimeApiKey(providerId: string, apiKey: string): Promise<void>;
  removeRuntimeApiKey(providerId: string): Promise<void>;
  reloadConfig(): Promise<void>;
  refresh(options?: JsonObject): Promise<JsonValue>;
}

export interface PackagesGateway {
  list(cwd: string): Promise<JsonValue> | JsonValue;
  manage(
    cwd: string,
    commandId: string,
    action: "install" | "link" | "remove" | "update" | "enable" | "disable",
    source?: string,
    local?: boolean,
    onProgress?: (event: PackageProgress) => void,
  ): Promise<JsonValue>;
  resolve(cwd: string): Promise<JsonValue>;
  resolveSources(
    cwd: string,
    sources: string[],
    local?: boolean,
  ): Promise<JsonValue>;
  changeSource(
    cwd: string,
    source: string,
    operation: "add" | "remove",
    local?: boolean,
    commandId?: string,
    onProgress?: (event: PackageProgress) => void,
  ): Promise<JsonValue>;
  installedPath(
    cwd: string,
    source: string,
    scope: "user" | "project",
  ): Promise<JsonValue> | JsonValue;
  checkUpdates(cwd: string): Promise<JsonValue>;
}

export interface CommandContext {
  maxResultBytes?: number;
  runtime: SessionRuntime | undefined;
  driver?: "omp" | "mock";
  catalog: CatalogProvider;
  auth: ProviderAuthGateway;
  packages: PackagesGateway;
  onPackageProgress?: (event: PackageProgress) => void;
  requireRuntime(): SessionRuntime;
}

export type CommandHandler = (
  ctx: CommandContext,
  params: JsonObject,
) => Promise<JsonValue | undefined | void>;

const QUEUE_MODES = ["all", "one-at-a-time"] as const;
const REPLACEMENT_OPS = {
  fork: true,
  newSession: true,
  switchSession: true,
  importSession: true,
};

const COMMAND_IMPLEMENTATIONS: Record<string, CommandHandler> = {
  toolInteraction: async (ctx, p) => ctx.requireRuntime().toolInteraction(p),
  prompt: async (ctx, p) => {
    await ctx.requireRuntime().prompt(P.reqString(p, "text"), P.optImages(p), {
      expandPromptTemplates: P.optBoolean(p, "expandPromptTemplates"),
      streamingBehavior: P.optEnum(p, "streamingBehavior", [
        "steer",
        "followUp",
      ] as const),
    });
  },
  steer: async (ctx, p) => {
    await ctx.requireRuntime().steer(P.reqString(p, "text"), P.optImages(p));
  },
  followUp: async (ctx, p) => {
    await ctx.requireRuntime().followUp(P.reqString(p, "text"), P.optImages(p));
  },
  sendUserMessage: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .sendUserMessage(
        P.reqString(p, "text"),
        P.optImages(p),
        P.optEnum(p, "deliverAs", ["steer", "followUp"] as const),
      );
  },
  abort: async (ctx) => ctx.requireRuntime().abort(),
  abortAndPrompt: async (ctx, p) => ctx.requireRuntime().abortAndPrompt(P.reqString(p, "text"), P.optImages(p)),

  moveSession: async (ctx, p) => ctx.requireRuntime().moveSession(P.reqString(p, "path")),
  newSession: async (ctx, p) =>
    ctx.requireRuntime().newSession(P.optString(p, "parentSession")),
  switchSession: async (ctx, p) =>
    ctx
      .requireRuntime()
      .switchSession(
        P.reqString(p, "sessionPath"),
        P.optString(p, "cwdOverride"),
      ),
  fork: async (ctx, p) =>
    ctx
      .requireRuntime()
      .fork(
        P.reqString(p, "entryId"),
        P.optEnum(p, "position", ["before", "at"] as const) ?? "at",
      ),
  importSession: async (ctx, p) =>
    ctx
      .requireRuntime()
      .importSession(
        P.reqString(p, "inputPath"),
        P.optString(p, "cwdOverride"),
      ),
  setSessionName: async (ctx, p) => {
    await ctx.requireRuntime().setSessionName(P.reqString(p, "name"));
  },

  setModel: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setModel(P.reqString(p, "provider"), P.reqString(p, "modelId"));
  },
  cycleModel: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .cycleModel(P.optEnum(p, "direction", ["forward", "backward"] as const));
  },
  setScopedModels: async (ctx, p) =>
    ctx.requireRuntime().setScopedModels(P.optStringArray(p, "patterns") ?? []),
  setThinkingLevel: async (ctx, p) => {
    await ctx.requireRuntime().setThinkingLevel(P.reqString(p, "level"));
  },
  cycleThinkingLevel: async (ctx) => ctx.requireRuntime().cycleThinkingLevel(),

  setSteeringMode: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setSteeringMode(P.optEnum(p, "mode", QUEUE_MODES) ?? "all");
  },
  setFollowUpMode: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setFollowUpMode(P.optEnum(p, "mode", QUEUE_MODES) ?? "one-at-a-time");
  },
  setInterruptMode: async (ctx, p) => ctx.requireRuntime().setInterruptMode(P.optEnum(p, "mode", ["immediate", "wait"] as const) ?? "immediate"),
  clearQueue: async (ctx) => ctx.requireRuntime().clearQueue(ctx.maxResultBytes),
  removeQueuedMessage: async (ctx, p) => {
    const kind = P.optEnum(p, "kind", ["steering", "followUp"] as const);
    if (!kind)
      throw Object.assign(new Error("invalid queue kind"), {
        code: "INVALID_REQUEST",
      });
    return ctx
      .requireRuntime()
      .removeQueuedMessage(kind, P.reqNonNegativeInteger(p, "index"), P.reqString(p, "entryId"), ctx.maxResultBytes, P.optBoolean(p, "returnContent"));
  },
  sendQueuedMessage: async (ctx, p) => {
    const kind = P.optEnum(p, "kind", ["steering", "followUp"] as const);
    if (!kind) {
      throw Object.assign(
        new Error("params.kind must be one of steering, followUp"),
        { code: "INVALID_REQUEST" },
      );
    }
    await ctx
      .requireRuntime()
      .sendQueuedMessage(kind, P.reqNonNegativeInteger(p, "index"), P.reqString(p, "entryId"), ctx.maxResultBytes);
  },

  compact: async (ctx, p) =>
    ctx.requireRuntime().compact(P.optString(p, "customInstructions"), p.mode as 'soft' | 'remote' | 'snapcompact' | undefined),
  abortCompaction: async (ctx) => ctx.requireRuntime().abortCompaction(),
  abortBranchSummary: async (ctx) => ctx.requireRuntime().abortBranchSummary(),
  setAutoCompaction: async (ctx, p) => {
    await ctx.requireRuntime().setAutoCompaction(P.reqBoolean(p, "enabled"));
  },
  setAutoRetry: async (ctx, p) => {
    await ctx.requireRuntime().setAutoRetry(P.reqBoolean(p, "enabled"));
  },
  abortRetry: async (ctx) => ctx.requireRuntime().abortRetry(),

  bash: async (ctx, p) =>
    ctx
      .requireRuntime()
      .bash(
        P.reqString(p, "command"),
        P.optBoolean(p, "excludeFromContext"),
        P.optString(p, "clientId"),
      ),
  abortBash: async (ctx) => ctx.requireRuntime().abortBash(),

  setActiveTools: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setActiveTools(P.optStringArray(p, "toolNames") ?? []);
  },
  invokeTool: async (ctx, p) =>
    ctx
      .requireRuntime()
      .invokeTool(P.reqString(p, "name"), P.optObject(p, "arguments")),
  invokeCommand: async (ctx, p) =>
    ctx
      .requireRuntime()
      .invokeCommand(P.reqString(p, "name"), P.optString(p, "args")),
  goal: async (ctx, p) => {
    const op = P.optEnum(p, "op", ["create", "get", "replace", "complete", "pause", "resume", "drop", "budget"] as const);
    if (!op) {
      throw Object.assign(
        new Error("params.op must be one of create|get|replace|complete|pause|resume|drop|budget"),
        { code: "INVALID_REQUEST" },
      );
    }
    return await ctx
      .requireRuntime()
      .manageGoal({
        op,
        objective: P.optString(p, "objective"),
        tokenBudget: P.optPositiveInteger(p, "tokenBudget"),
        clearBudget: P.optBoolean(p, "clearBudget"),
      });
  },
  "commands.completions": async (ctx, p) =>
    ctx
      .requireRuntime()
      .getCommandCompletions(
        P.reqString(p, "name"),
        P.optString(p, "prefix") ?? "",
      ),

  navigateTree: async (ctx, p) =>
    ctx.requireRuntime().navigateTree(P.reqString(p, "entryId"), {
      summarize: P.optBoolean(p, "summarize"),
      customInstructions: P.optString(p, "customInstructions"),
      trackRedo: P.optBoolean(p, "trackRedo"),
      redoPlanId: P.optString(p, "redoPlanId"),
    }),
  setLabel: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setLabel(P.reqString(p, "entryId"), P.optString(p, "label"));
  },

  sendCustomMessage: async (ctx, p) => {
    const content = p.content;
    if (!Array.isArray(content))
      throw Object.assign(new Error("params.content must be an array"), {
        code: "INVALID_REQUEST",
      });
    await ctx
      .requireRuntime()
      .sendCustomMessage(P.reqString(p, "customType"), content as never, {
        display: P.reqBoolean(p, "display"),
        details: P.optValue(p, "details"),
        triggerTurn: P.optBoolean(p, "triggerTurn"),
        deliverAs: P.optEnum(p, "deliverAs", [
          "steer",
          "followUp",
          "nextTurn",
        ] as const),
      });
  },
  appendCustomEntry: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .appendCustomEntry(P.reqString(p, "customType"), P.optValue(p, "data"));
  },

  exportHtml: async (ctx, p) =>
    ctx.requireRuntime().exportHtml(P.reqString(p, "outputPath")),
  exportJsonl: async (ctx, p) =>
    ctx.requireRuntime().exportJsonl(P.reqString(p, "outputPath")),

  waitForIdle: async (ctx) => ctx.requireRuntime().waitForIdle(),
  reload: async (ctx) => ctx.requireRuntime().reload(),
  respondExtensionUi: async (ctx, p) => {
    const response = P.optObject(p, "response") ?? {};
    const accepted = await ctx
      .requireRuntime()
      .respondExtensionUi(P.reqString(p, "requestId"), response);
    if (!accepted) {
      throw Object.assign(
        new Error("extension UI request is no longer pending"),
        { code: "EXTENSION_UI_CANCELLED" },
      );
    }
  },
  setExtensionEditorState: async (ctx, p) => {
    await ctx
      .requireRuntime()
      .setExtensionEditorState(P.reqStringAllowEmpty(p, "text"));
  },

  "extensionUi.tuiInput": async (ctx, p) => {
    ctx.requireRuntime().extensionTuiInput(P.reqString(p, "data"));
  },
  "extensionUi.tuiResize": async (ctx, p) => {
    ctx
      .requireRuntime()
      .extensionTuiResize(
        P.reqPositiveInteger(p, "cols"),
        P.reqPositiveInteger(p, "rows"),
      );
  },
  "extensionUi.tuiRedraw": async (ctx) => {
    ctx.requireRuntime().extensionTuiRedraw();
  },

  "state.get": async (ctx) => ctx.requireRuntime().getState(),
  "subagent.messages": async (ctx, p) =>
    ctx.requireRuntime().getSubagentMessages({
      subagentId: P.optString(p, "subagentId") || undefined,
      sessionFile: P.optString(p, "sessionFile") || undefined,
      fromByte: P.optNumber(p, "fromByte") ?? undefined,
      sync: P.optObject(p, "sync") as import("@ompiui/protocol").SubagentSyncRequest | undefined,
    }),
  "subagent.steer": async (ctx, p) =>
    ctx.requireRuntime().steerSubagent({
      subagentId: P.reqString(p, "subagentId"),
      message: P.reqString(p, "message"),
      sessionFile: P.optString(p, "sessionFile") || undefined,
    }),
  "entries.get": async (ctx, p) =>
    ctx
      .requireRuntime()
      .getEntriesPage(
        P.optString(p, "cursor"),
        P.optPositiveInteger(p, "limit") ?? 200,
        P.optPositiveInteger(p, "maxBytes") ?? 4 * 1024 * 1024,
      ),
  "branch.get": async (ctx, p) =>
    ctx
      .requireRuntime()
      .getBranchPage(
        P.optString(p, "cursor"),
        P.optPositiveInteger(p, "limit") ?? 200,
        P.optPositiveInteger(p, "maxBytes") ?? 4 * 1024 * 1024,
        {
          syncCursor: P.optString(p, "syncCursor"),
          beforeId: P.optString(p, "beforeId"),
          includeLiveMessage: P.optBoolean(p, "includeLiveMessage"),
        },
      ),
  "entry.get": async (ctx, p) =>
    ctx.requireRuntime().getEntryContent(
      P.reqString(p, "entryId"),
      p.offset === undefined ? 0 : P.reqNonNegativeInteger(p, "offset"),
      P.optString(p, "etag"),
    ),
  "tree.get": async (ctx, p) => ctx.requireRuntime().getTree({
    cursor: P.optString(p, "cursor"), limit: P.optNumber(p, "limit"), maxBytes: P.optNumber(p, "maxBytes"),
  }),
  "registry.get": async (ctx) => ctx.requireRuntime().getRegistry(),
  "resources.version": async (ctx) => ctx.requireRuntime().getResourceVersions(),
  "skills.list": async (ctx) => ctx.requireRuntime().listSkills(),
  "skills.get": async (ctx, p) => {
    const runtime = ctx.requireRuntime();
    return readDiscoveredSkill(runtime.getCwd(), await runtime.listSkills(), P.reqString(p, "name"), P.reqString(p, "filePath"));
  },
  "asyncJobs.get": async (ctx) => ctx.requireRuntime().getAsyncJobs(),
  "asyncJobs.inspect": async (ctx, p) => ctx.requireRuntime().inspectAsyncJob(P.reqString(p, "jobId")),
  "asyncJobs.cancel": async (ctx, p) => ctx.requireRuntime().cancelAsyncJob(P.reqString(p, "jobId")),
  "prompts.list": async (ctx) => ctx.requireRuntime().listPrompts(),
  "agentsFiles.list": async (ctx) => ctx.requireRuntime().listAgentsFiles(),
  "attachment.get": async (ctx, p) =>
    ctx
      .requireRuntime()
      .getAttachment(
        P.reqString(p, "entryId"),
        P.reqNonNegativeInteger(p, "blockIndex"),
        p.offset === undefined
          ? undefined
          : P.reqNonNegativeInteger(p, "offset"),
        P.optEnum(p, "source", ["content", "details"] as const),
      ),

  "session.list": async (ctx, p) =>
    ctx.catalog.listSessions(P.reqString(p, "cwd")),
  "session.listAll": async (ctx) => ctx.catalog.listAllSessions(),
  "preview.settings.get": async () => getPreviewSettings(),
  "preview.settings.set": async (_ctx, p) =>
    setPreviewSettings(P.reqBoolean(p, "subagentThinking")),
  "title.settings.get": async () => getTitleSettings(),
  "title.settings.set": async (_ctx, p) =>
    setTitleSettings(P.reqString(p, "forkPrompt"), P.reqString(p, "tinyPrompt"), P.reqString(p, "cardPrompt")),
  "session.create": async (ctx, p) =>
    ctx.catalog.createSession(P.reqString(p, "cwd")),
  "session.preview": async (ctx, p) =>
    ctx.catalog.previewSessionById(P.reqString(p, "sessionId"), {
      cursor: P.optString(p, "cursor"),
      limit: P.optPositiveInteger(p, "limit"),
      maxBytes: P.optPositiveInteger(p, "maxBytes"),
      syncCursor: P.optString(p, "syncCursor"),
      beforeId: P.optString(p, "beforeId"),
      includeLiveMessage: P.optBoolean(p, "includeLiveMessage"),
    }),
  "session.read": async (ctx, p) =>
    ctx.catalog.readSession(
      P.reqString(p, "sessionId"),
      P.reqString(p, "query"),
      P.optObject(p, "params"),
    ),
  "session.copy": async (ctx, p) =>
    ctx.catalog.copySession(P.reqString(p, "sessionId")),
  "session.children": async (ctx, p) =>
    ctx.catalog.listChildSessions(P.reqString(p, "sessionFile")),
  "session.findById": async (ctx, p) =>
    ctx.catalog.findSessionById(P.reqString(p, "sessionId")),
  "session.findByFile": async (ctx, p) =>
    ctx.catalog.findSessionByFile(P.reqString(p, "sessionFile")),
  "session.delete": async (ctx, p) =>
    ctx.catalog.deleteSession(P.reqString(p, "cwd"), P.reqString(p, "sessionFile")),
  // Model visibility and provider credentials must come from the same
  // runtime. The catalog creates a fresh credential-blind runtime, which
  // loses temporary keys set through the provider auth UI after a refresh.
  "models.list": async (ctx) =>
    ctx.driver === "mock" ? ctx.catalog.listModels() : ctx.auth.listModels(),
  "settings.get": async (ctx, p) =>
    ctx.catalog.getSettings(P.reqString(p, "cwd")),
  "settings.patch": async (ctx, p) => {
    const patch = P.optObject(p, "patch");
    if (!patch) throw Object.assign(new Error("params.patch must be an object"), { code: "INVALID_REQUEST" });
    return ctx.catalog.patchSettings(P.reqString(p, "cwd"), patch);
  },
  "modelRoles.get": async (ctx) => ctx.catalog.getModelRoles(),
  "modelRoles.set": async (ctx, p) => {
    const roles = P.optObject(p, "roles");
    if (!roles) {
      throw Object.assign(new Error("params.roles must be an object"), {
        code: "INVALID_REQUEST",
      });
    }
    return ctx.catalog.setModelRoles(roles);
  },

  "providers.list": async (ctx) => ctx.auth.listProviders(),
  "providers.activeFlows": async (ctx) => ctx.auth.listActiveFlows(),
  "providers.startAuth": async (ctx, p) =>
    ctx.auth.start(
      P.reqString(p, "providerId"),
      P.optEnum(p, "authType", ["api_key", "oauth"] as const) ?? "api_key",
    ),
  "providers.respondAuth": async (ctx, p) => {
    ctx.auth.respond(
      P.reqString(p, "flowId"),
      P.reqString(p, "promptId"),
      P.reqString(p, "value"),
    );
  },
  "providers.cancelAuth": async (ctx, p) => {
    ctx.auth.cancel(P.reqString(p, "flowId"));
  },
  "providers.logout": async (ctx, p) => {
    await ctx.auth.logout(P.reqString(p, "providerId"));
  },
  "modelRuntime.inspect": async (ctx) => ctx.auth.inspect(),
  "modelRuntime.setApiKey": async (ctx, p) => {
    await ctx.auth.setRuntimeApiKey(
      P.reqString(p, "providerId"),
      P.reqString(p, "apiKey"),
    );
  },
  "modelRuntime.removeApiKey": async (ctx, p) => {
    await ctx.auth.removeRuntimeApiKey(P.reqString(p, "providerId"));
  },
  "modelRuntime.reload": async (ctx) => ctx.auth.reloadConfig(),
  "modelRuntime.refresh": async (ctx, p) =>
    ctx.auth.refresh(P.optObject(p, "options")),

  "packages.list": async (ctx, p) => ctx.packages.list(P.reqString(p, "cwd")),
  "packages.manage": async (ctx, p) =>
    ctx.packages.manage(
      P.reqString(p, "cwd"),
      P.reqString(p, "commandId"),
      P.optEnum(p, "action", ["install", "link", "remove", "update", "enable", "disable"] as const) ??
        "install",
      P.optString(p, "source"),
      P.optBoolean(p, "local"),
      ctx.onPackageProgress,
    ),
  "packages.resolve": async (ctx, p) =>
    ctx.packages.resolve(P.reqString(p, "cwd")),
  "packages.resolveSources": async (ctx, p) =>
    ctx.packages.resolveSources(
      P.reqString(p, "cwd"),
      P.optStringArray(p, "sources") ?? [],
      P.optBoolean(p, "local"),
    ),
  "packages.changeSource": async (ctx, p) =>
    ctx.packages.changeSource(
      P.reqString(p, "cwd"),
      P.reqString(p, "source"),
      P.optEnum(p, "operation", ["add", "remove"] as const) ?? "add",
      P.optBoolean(p, "local"),
      P.optString(p, "commandId"),
      ctx.onPackageProgress,
    ),
  "packages.installedPath": async (ctx, p) =>
    ctx.packages.installedPath(
      P.reqString(p, "cwd"),
      P.reqString(p, "source"),
      P.optEnum(p, "scope", ["user", "project"] as const) ?? "user",
    ),
  "packages.checkUpdates": async (ctx, p) =>
    ctx.packages.checkUpdates(P.reqString(p, "cwd")),
};

export function isReplacementCommand(type: string): boolean {
  return type in REPLACEMENT_OPS;
}

/**
 * 扩展命令/工具的按名路由：唯一事实源是 Pi 运行时自己的注册表
 * （loader.getExtensions 的结果），OMPiUI 不做第二份镜像。静态表未命中的
 * 命令先在这里查，注册过就原生分发（invokeCommand / invokeTool）。
 */
export function resolveExtensionTarget(
  registry: RegistrySnapshot,
  type: string,
): "command" | "tool" | undefined {
  if (registry.commands.some((command) => command.name === type))
    return "command";
  if (registry.tools.some((tool) => tool.name === type)) return "tool";
  return undefined;
}

export function listCommandTypes(): string[] {
  return Object.keys(COMMAND_HANDLERS);
}

export function getCommandCapability(name: string): PiCapability | undefined {
  const found = COMMAND_REGISTRY.find((item) => item.capability.name === name);
  if (!found) return undefined;
  return { ...found.capability };
}

/**
 * registry.describe 能力描述的唯一来源：worker 的 describeRegistry 和 server
 * 的静态 registry 快照（worker 未就绪时的兜底）共用，避免两处漂移。
 */
export function createRegistryDescribeCapability(): PiCapability {
  return {
    name: "registry.describe",
    scope: "global",
    source: "ompiui-adapter",
    description: "Describe registered Pi capabilities exposed by this worker",
    paramsSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    queue: "immediate",
    idempotent: true,
  };
}

export function listCommandCapabilities(
  scope?: PiCapabilityScope,
): PiCapability[] {
  return COMMAND_REGISTRY.filter(
    (item) => !scope || item.capability.scope === scope,
  ).map((item) => ({ ...item.capability }));
}

type RegisteredPiCapability = {
  capability: PiCapability;
  handler: CommandHandler;
};

/**
 * 元数据（名字/scope/queue/schema/flags）的唯一来源是 @ompiui/protocol 的
 * PI_COMMAND_SPECS；这里只绑定 handler。声明缺 handler 或 handler 没注册，
 * 都在 worker 启动时直接炸出来，不允许静默漂移。
 */
const COMMAND_REGISTRY: RegisteredPiCapability[] = PI_COMMAND_SPECS.map(
  (spec) => {
    const handler = COMMAND_IMPLEMENTATIONS[spec.name];
    if (!handler)
      throw new Error(`missing command implementation: ${spec.name}`);
    return { capability: piSpecToCapability(spec), handler };
  },
);

for (const name of Object.keys(COMMAND_IMPLEMENTATIONS)) {
  if (!PI_COMMAND_SPECS.some((spec) => spec.name === name)) {
    throw new Error(`unregistered command implementation: ${name}`);
  }
}

export const COMMAND_HANDLERS: Record<string, CommandHandler> =
  Object.fromEntries(
    COMMAND_REGISTRY.map((item) => [item.capability.name, item.handler]),
  );
