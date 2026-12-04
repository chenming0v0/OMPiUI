import type { JsonObject } from "./json.js";
import type { CoreCommandParams, ImageInput, SubagentMessagesParams } from "./commands.js";
import type { BranchSyncRequest } from "./session-page.js";
import type { ToolInteractionOperation } from "./tool-interaction.js";
import type {
  PiCapability,
  PiCapabilityQueue,
  PiCapabilityScope,
  PiCapabilitySource,
} from "./registry.js";
import {
  ANY_JSON,
  BOOLEAN,
  EMPTY_PARAMS,
  IMAGE_INPUT,
  IMAGES,
  STRING,
  STRING_ARRAY,
  nullable,
  objectSchema,
  pageParams,
  byteString,
} from "./json-schema.js";

/**
 * OMP RPC 命令声明表——worker/server/app 三端的单一事实源。
 * worker 把 handler 绑定到这里的声明上（缺/多 handler 直接启动失败），
 * server 用它做命令路由和能力合并，app 的 transport 类型从这里派生。
 * OMP RPC 新增能力时更新这里的声明与 worker 的 handler。
 */
export type PiCommandSpec = {
  name: string;
  scope: PiCapabilityScope;
  description: string;
  /** 缺省 "omp-rpc"；扩展逃生门（invokeTool/invokeCommand）标 "omp-extension" */
  source?: PiCapabilitySource;
  /** 缺省空对象 schema */
  paramsSchema?: JsonObject;
  queue: PiCapabilityQueue;
  replacement?: boolean;
  streaming?: boolean;
  cancellable?: boolean;
  idempotent?: boolean;
};

const SUBAGENT_SYNC_SCHEMA = objectSchema({
  version: { const: 1 },
  snapshot: byteString(128),
  knownBlocks: {
    type: "array",
    maxItems: 32,
    items: objectSchema({
      fromByte: { type: "integer", minimum: 0 },
      nextByte: { type: "integer", minimum: 0 },
      hash: byteString(80),
    }, ["fromByte", "nextByte", "hash"]),
  },
}, ["version", "knownBlocks"]);

export function piSpecToCapability(spec: PiCommandSpec): PiCapability {
  const {
    name,
    scope,
    description,
    source,
    paramsSchema,
    queue,
    replacement,
    streaming,
    cancellable,
    idempotent,
  } = spec;
  return {
    name,
    scope,
    description,
    source: source ?? "omp-rpc",
    paramsSchema: paramsSchema ?? EMPTY_PARAMS,
    queue,
    ...(replacement ? { replacement } : {}),
    ...(streaming ? { streaming } : {}),
    ...(cancellable ? { cancellable } : {}),
    ...(idempotent ? { idempotent } : {}),
  };
}

const QUEUE_MODE: JsonObject = { enum: ["all", "one-at-a-time"] };
const PROMPT_PARAMS = objectSchema(
  {
    text: byteString(8 * 1024 * 1024),
    images: IMAGES,
    expandPromptTemplates: BOOLEAN,
    streamingBehavior: { type: "string", enum: ["steer", "followUp"] },
  },
  ["text"],
);
const TEXT_IMAGES_PARAMS = objectSchema({ text: STRING, images: IMAGES }, [
  "text",
]);
const OUTPUT_PATH_PARAMS = objectSchema({ outputPath: STRING }, ["outputPath"]);
const CWD_PARAMS = objectSchema({ cwd: STRING }, ["cwd"]);
const SESSION_PREVIEW_PARAMS = objectSchema(
  {
    sessionId: STRING,
    cursor: nullable(STRING),
    syncCursor: STRING,
    beforeId: STRING,
    includeLiveMessage: BOOLEAN,
    limit: { type: "integer", minimum: 1, maximum: 200 },
    maxBytes: { type: "integer", minimum: 1, maximum: 4 * 1024 * 1024 },
  },
  ["sessionId"],
);

export const PI_COMMAND_SPECS = [
  {
    name: "prompt",
    scope: "session",
    description: "Send a user prompt to the current OMP session",
    paramsSchema: PROMPT_PARAMS,
    queue: "serialized",
    streaming: true,
    cancellable: true,
  },
  {
    name: "steer",
    scope: "session",
    description: "Queue steering text for the current OMP session",
    paramsSchema: TEXT_IMAGES_PARAMS,
    queue: "immediate",
  },
  {
    name: "followUp",
    scope: "session",
    description: "Queue a follow-up message for the current OMP session",
    paramsSchema: TEXT_IMAGES_PARAMS,
    queue: "immediate",
  },
  {
    name: "abortAndPrompt",
    scope: "session",
    description: "Interrupt current work and send a new prompt",
    paramsSchema: objectSchema({ text: STRING, images: IMAGES, composerDraftVersion: byteString(128) }, ["text"]),
    queue: "immediate",
    streaming: true,
  },
  {
    name: "sendUserMessage",
    scope: "session",
    description: "Append and optionally deliver a user message",
    paramsSchema: objectSchema(
      {
        text: STRING,
        images: IMAGES,
        deliverAs: { enum: ["steer", "followUp"] },
        composerDraftVersion: byteString(128),
      },
      ["text"],
    ),
    queue: "immediate",
  },
  {
    name: "abort",
    scope: "session",
    description: "Abort the current OMP turn",
    queue: "immediate",
  },
  {
    name: "newSession",
    scope: "session",
    description: "Create a new OMP session from the current runtime",
    paramsSchema: objectSchema({ parentSession: STRING }),
    queue: "serialized",
    replacement: true,
  },
  {
    name: "switchSession",
    scope: "session",
    description: "Switch the runtime to another OMP session file",
    paramsSchema: objectSchema({ sessionPath: STRING, cwdOverride: STRING }, [
      "sessionPath",
    ]),
    queue: "serialized",
    replacement: true,
  },
  {
    name: "moveSession",
    scope: "session",
    description: "Move the same native session to a registered Git worktree",
    paramsSchema: objectSchema({ path: STRING }, ["path"]),
    queue: "serialized",
  },
  {
    name: "fork",
    scope: "session",
    description: "Fork the current OMP session at an entry",
    paramsSchema: objectSchema(
      { entryId: STRING, position: { enum: ["before", "at"] } },
      ["entryId"],
    ),
    queue: "serialized",
    replacement: true,
  },
  {
    name: "importSession",
    scope: "session",
    description: "Import an OMP session file",
    paramsSchema: objectSchema({ inputPath: STRING, cwdOverride: STRING }, [
      "inputPath",
    ]),
    queue: "serialized",
    replacement: true,
  },
  {
    name: "setSessionName",
    scope: "session",
    description: "Set the current OMP session name",
    paramsSchema: objectSchema({ name: byteString(1024) }, ["name"]),
    queue: "serialized",
  },
  {
    name: "setModel",
    scope: "session",
    description: "Set provider and model for the current OMP session",
    paramsSchema: objectSchema({ provider: STRING, modelId: STRING }, [
      "provider",
      "modelId",
    ]),
    queue: "serialized",
  },
  {
    name: "cycleModel",
    scope: "session",
    description: "Cycle the selected model",
    paramsSchema: objectSchema({
      direction: { enum: ["forward", "backward"] },
    }),
    queue: "serialized",
  },
  {
    name: "setScopedModels",
    scope: "session",
    description: "Set scoped model patterns",
    paramsSchema: objectSchema({ patterns: STRING_ARRAY }),
    queue: "serialized",
  },
  {
    name: "setThinkingLevel",
    scope: "session",
    description: "Set the thinking level",
    paramsSchema: objectSchema({ level: STRING }, ["level"]),
    queue: "serialized",
  },
  {
    name: "cycleThinkingLevel",
    scope: "session",
    description: "Cycle the thinking level",
    queue: "serialized",
  },
  {
    name: "setSteeringMode",
    scope: "session",
    description: "Set steering queue delivery mode",
    paramsSchema: objectSchema({ mode: QUEUE_MODE }),
    queue: "immediate",
  },
  {
    name: "setFollowUpMode",
    scope: "session",
    description: "Set follow-up queue delivery mode",
    paramsSchema: objectSchema({ mode: QUEUE_MODE }),
    queue: "immediate",
  },
  {
    name: "setInterruptMode",
    scope: "session",
    description: "Set immediate or wait interruption behavior",
    paramsSchema: objectSchema({ mode: { enum: ["immediate", "wait"] } }, ["mode"]),
    queue: "immediate",
  },
  {
    name: "clearQueue",
    scope: "session",
    description: "Clear pending steering and follow-up queues",
    queue: "immediate",
  },
  {
    name: "removeQueuedMessage",
    scope: "session",
    description:
      "Remove one queued message without reuploading the remaining entries",
    paramsSchema: objectSchema(
      {
        kind: { enum: ["steering", "followUp"] },
        index: { type: "integer", minimum: 0 },
        entryId: STRING,
        returnContent: BOOLEAN,
      },
      ["kind", "index", "entryId"],
    ),
    queue: "immediate",
  },
  {
    name: "sendQueuedMessage",
    scope: "session",
    description: "Atomically submit one queued steering/follow-up message now",
    paramsSchema: objectSchema(
      {
        kind: { enum: ["steering", "followUp"] },
        index: { type: "integer", minimum: 0 },
        entryId: STRING,
      },
      ["kind", "index", "entryId"],
    ),
    queue: "immediate",
  },
  {
    name: "compact",
    scope: "session",
    description: "Start OMP compaction",
    paramsSchema: objectSchema({ customInstructions: STRING, mode: { enum: ["soft", "remote", "snapcompact"] } }),
    queue: "serialized",
    cancellable: true,
  },
  {
    name: "abortCompaction",
    scope: "session",
    description: "Abort active compaction",
    queue: "immediate",
  },
  {
    name: "abortBranchSummary",
    scope: "session",
    description: "Abort active branch summary",
    queue: "immediate",
  },
  {
    name: "setAutoCompaction",
    scope: "session",
    description: "Toggle automatic compaction",
    paramsSchema: objectSchema({ enabled: BOOLEAN }, ["enabled"]),
    queue: "serialized",
  },
  {
    name: "setAutoRetry",
    scope: "session",
    description: "Toggle automatic retry",
    paramsSchema: objectSchema({ enabled: BOOLEAN }, ["enabled"]),
    queue: "serialized",
  },
  {
    name: "abortRetry",
    scope: "session",
    description: "Abort active retry",
    queue: "immediate",
  },
  {
    name: "bash",
    scope: "session",
    description: "Run a bash command through OMP RPC",
    paramsSchema: objectSchema(
      { command: STRING, excludeFromContext: BOOLEAN, clientId: STRING },
      ["command"],
    ),
    queue: "serialized",
    cancellable: true,
  },
  {
    name: "abortBash",
    scope: "session",
    description: "Abort active bash execution",
    queue: "immediate",
  },
  {
    name: "setActiveTools",
    scope: "session",
    description: "Set active OMP tools",
    paramsSchema: objectSchema({ toolNames: STRING_ARRAY }),
    queue: "serialized",
  },
  {
    name: "invokeTool",
    scope: "session",
    source: "omp-extension",
    description: "Invoke a registered OMP tool by name",
    paramsSchema: objectSchema(
      { name: byteString(1024), arguments: { ...objectSchema({}, [], true), maxJsonBytes: 8 * 1024 * 1024 } },
      ["name"],
    ),
    queue: "serialized",
  },
  {
    name: "invokeCommand",
    scope: "session",
    source: "omp-extension",
    description: "Invoke a registered OMP slash command by name",
    paramsSchema: objectSchema({ name: STRING, args: STRING }, ["name"]),
    queue: "serialized",
  },
  {
    name: "goal",
    scope: "session",
    description:
      "Manage the official OMP goal lifecycle (create/get/replace/complete/pause/resume/drop/budget)",
    paramsSchema: objectSchema(
      {
        op: { enum: ["create", "get", "replace", "complete", "pause", "resume", "drop", "budget"] },
        objective: STRING,
        tokenBudget: { type: "integer", minimum: 1 },
        clearBudget: BOOLEAN,
      },
      ["op"],
    ),
    queue: "serialized",
  },
  {
    name: "commands.completions",
    scope: "session",
    description:
      "Resolve argument completions for a registered slash command (pi TUI getArgumentCompletions parity)",
    paramsSchema: objectSchema({ name: STRING, prefix: STRING }, ["name"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "navigateTree",
    scope: "session",
    description: "Navigate the OMP session tree",
    paramsSchema: objectSchema(
      {
        entryId: STRING,
        summarize: BOOLEAN,
        customInstructions: STRING,
        trackRedo: BOOLEAN,
        redoPlanId: STRING,
      },
      ["entryId"],
    ),
    queue: "serialized",
    cancellable: true,
  },
  {
    name: "setLabel",
    scope: "session",
    description: "Set an entry label",
    paramsSchema: objectSchema({ entryId: STRING, label: STRING }, ["entryId"]),
    queue: "serialized",
  },
  {
    name: "sendCustomMessage",
    scope: "session",
    description: "Send a custom OMP message",
    paramsSchema: objectSchema(
      {
        customType: STRING,
        content: {
          type: "array",
          items: {
            anyOf: [
              objectSchema({ type: { const: "text" }, text: STRING }, [
                "type",
                "text",
              ]),
              IMAGE_INPUT,
            ],
          },
        },
        display: BOOLEAN,
        details: ANY_JSON,
        triggerTurn: BOOLEAN,
        deliverAs: { enum: ["steer", "followUp", "nextTurn"] },
      },
      ["customType", "content", "display"],
    ),
    queue: "serialized",
  },
  {
    name: "appendCustomEntry",
    scope: "session",
    description: "Append a custom OMP entry",
    paramsSchema: objectSchema({ customType: STRING, data: ANY_JSON }, [
      "customType",
    ]),
    queue: "serialized",
  },
  {
    name: "exportHtml",
    scope: "session",
    description: "Export the session as HTML",
    paramsSchema: OUTPUT_PATH_PARAMS,
    queue: "serialized",
  },
  {
    name: "exportJsonl",
    scope: "session",
    description: "Export the session as JSONL",
    paramsSchema: OUTPUT_PATH_PARAMS,
    queue: "serialized",
  },
  {
    name: "waitForIdle",
    scope: "session",
    description: "Wait until the OMP runtime is idle",
    queue: "serialized",
  },
  {
    name: "reload",
    scope: "session",
    description: "Reload OMP runtime resources",
    queue: "serialized",
  },
  {
    name: "respondExtensionUi",
    scope: "session",
    description: "Respond to a pending OMP extension UI request",
    paramsSchema: objectSchema(
      { requestId: STRING, response: { ...objectSchema({}, [], true), maxJsonBytes: 1024 * 1024 } },
      ["requestId"],
    ),
    queue: "immediate",
  },
  {
    name: "setExtensionEditorState",
    scope: "session",
    description: "Set OMP extension editor state",
    paramsSchema: objectSchema({ text: byteString(256 * 1024) }, ["text"]),
    queue: "immediate",
  },
  {
    name: "extensionUi.tuiInput",
    scope: "session",
    description: "Send raw key input to the extension TUI mirror",
    paramsSchema: objectSchema({ data: STRING }, ["data"]),
    queue: "immediate",
  },
  {
    name: "extensionUi.tuiResize",
    scope: "session",
    description: "Resize the extension TUI mirror",
    paramsSchema: objectSchema(
      {
        cols: { type: "integer", minimum: 1, maximum: 1000 },
        rows: { type: "integer", minimum: 1, maximum: 1000 },
      },
      ["cols", "rows"],
    ),
    queue: "immediate",
  },
  {
    name: "extensionUi.tuiRedraw",
    scope: "session",
    description: "Request a full redraw of the extension TUI mirror",
    queue: "immediate",
  },
  {
    name: "state.get",
    scope: "session",
    description: "Read current OMP session state",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "subagent.messages",
    scope: "session",
    description:
      "Read OMP subagent transcript messages from disk (incremental via fromByte)",
    paramsSchema: objectSchema(
      {
        subagentId: STRING,
        sessionFile: STRING,
        fromByte: { type: "integer", minimum: 0 },
        sync: SUBAGENT_SYNC_SCHEMA,
      },
      [],
    ),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "subagent.steer",
    scope: "session",
    description: "Send a user message to a running native child without prompting the parent",
    paramsSchema: objectSchema(
      { subagentId: STRING, message: STRING, sessionFile: STRING },
      ["subagentId", "message"],
    ),
    queue: "immediate",
  },
  {
    name: "entries.get",
    scope: "session",
    description: "Read a page of OMP session entries",
    paramsSchema: pageParams(),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "entry.get",
    scope: "session",
    description: "Read a bounded chunk of an OMP session entry",
    paramsSchema: objectSchema(
      {
        entryId: byteString(4096),
        offset: { type: "integer", minimum: 0 },
        etag: byteString(128),
      },
      ["entryId"],
    ),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "branch.get",
    scope: "session",
    description: "Read a page of the active OMP branch",
    paramsSchema: pageParams({
      syncCursor: STRING,
      beforeId: STRING,
      includeLiveMessage: BOOLEAN,
    }),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "tree.get",
    scope: "session",
    description: "Read the OMP session tree",
    paramsSchema: pageParams(),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "registry.get",
    scope: "session",
    description: "Read runtime tools, commands, extensions, and handlers",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "resources.version",
    scope: "session",
    source: "ompiui-adapter",
    description: "Read the version of the loaded session resources",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "skills.list",
    scope: "session",
    description: "List loaded OMP skills",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "skills.get",
    scope: "session",
    source: "ompiui-adapter",
    description: "Read metadata of a discovered skill without starting an agent",
    paramsSchema: objectSchema({ name: byteString(4096), filePath: byteString(4096) }, ["name", "filePath"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "toolInteraction",
    scope: "session",
    source: "ompiui-adapter",
    description: "Interact with an existing model tool PTY; never start a runtime or command",
    paramsSchema: objectSchema({
      operation: { enum: ["list", "describe", "read", "claim", "release", "input", "resize", "cancel"] },
      runtimeId: byteString(256), sessionId: byteString(256),
      toolCallId: byteString(256), executionId: byteString(256),
      writerId: byteString(256), writerEpoch: byteString(256),
      sequence: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      data: byteString(32 * 1024),
      cursor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      maxBytes: { type: "integer", minimum: 1, maximum: 32 * 1024 },
      cols: { type: "integer", minimum: 2, maximum: 500 },
      rows: { type: "integer", minimum: 2, maximum: 200 },
    }, ["operation"]),
    queue: "immediate",
  },
  {
    name: "asyncJobs.get",
    scope: "session",
    description: "Read running and recent OMP background jobs",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "asyncJobs.inspect",
    scope: "session",
    description: "Read one OMP background job's command and output tail",
    paramsSchema: objectSchema({ jobId: STRING }, ["jobId"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "asyncJobs.cancel",
    scope: "session",
    description: "Cancel a running OMP background job",
    paramsSchema: objectSchema({ jobId: STRING }, ["jobId"]),
    queue: "immediate",
  },
  {
    name: "prompts.list",
    scope: "session",
    description: "List loaded OMP prompt templates",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "agentsFiles.list",
    scope: "session",
    description: "List loaded OMP AGENTS/CLAUDE context files",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "attachment.get",
    scope: "session",
    description: "Read an attachment chunk from an OMP entry",
    paramsSchema: objectSchema(
      {
        entryId: STRING,
        blockIndex: { type: "integer", minimum: 0 },
        offset: { type: "integer", minimum: 0 },
        source: { enum: ["content", "details"] },
      },
      ["entryId", "blockIndex"],
    ),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.list",
    scope: "global",
    description: "List OMP sessions for a workspace",
    paramsSchema: CWD_PARAMS,
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.listAll",
    scope: "global",
    description: "List all OMP sessions",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "preview.settings.get",
    scope: "global",
    description: "Read backend preview settings",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "preview.settings.set",
    scope: "global",
    description: "Persist backend preview settings",
    paramsSchema: objectSchema({ subagentThinking: BOOLEAN }, [
      "subagentThinking",
    ]),
    queue: "serialized",
  },
  {
    name: "title.settings.get",
    scope: "global",
    description: "Read automatic session title prompts and defaults",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "title.settings.set",
    scope: "global",
    description: "Persist automatic session title prompts",
    paramsSchema: objectSchema({ forkPrompt: STRING, tinyPrompt: STRING, cardPrompt: STRING }, [
      "forkPrompt", "tinyPrompt", "cardPrompt",
    ]),
    queue: "serialized",
  },
  {
    name: "session.create",
    scope: "global",
    description: "Create an OMP session without opening an agent runtime",
    paramsSchema: CWD_PARAMS,
    queue: "serialized",
  },
  {
    name: "session.preview",
    scope: "global",
    description: "Read an OMP session without opening an agent runtime",
    paramsSchema: SESSION_PREVIEW_PARAMS,
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.read",
    scope: "global",
    description:
      "Read persisted session data without creating a writable runtime",
    paramsSchema: objectSchema(
      {
        sessionId: STRING,
        query: {
          enum: [
            "state.get",
            "branch.get",
            "entries.get",
            "entry.get",
            "tree.get",
            "skills.list",
            "skills.get",
            "controls.get",
            "attachment.get",
            "subagent.messages",
          ],
        },
        params: {
          ...pageParams({
            name: byteString(4096),
            filePath: byteString(4096),
            syncCursor: byteString(4096),
            beforeId: byteString(4096),
            includeLiveMessage: BOOLEAN,
            entryId: byteString(4096),
            etag: byteString(128),
            blockIndex: { type: "integer", minimum: 0 },
            offset: { type: "integer", minimum: 0 },
            source: { enum: ["content", "details"] },
            sessionFile: byteString(4096),
            fromByte: { type: "integer", minimum: 0 },
            sync: SUBAGENT_SYNC_SCHEMA,
          }),
          maxJsonBytes: 64 * 1024,
        },
      },
      ["sessionId", "query"],
    ),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.copy",
    scope: "global",
    description: "Continue a session in an independent WebUI-owned copy",
    paramsSchema: objectSchema({ sessionId: STRING }, ["sessionId"]),
    queue: "serialized",
  },
  {
    name: "session.children",
    scope: "global",
    description:
      "List OMP subagent (child) session files nested under a parent session file",
    paramsSchema: objectSchema({ sessionFile: STRING }, ["sessionFile"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.findById",
    scope: "global",
    description:
      "Resolve a session id to its file, including OMP subagent (child) sessions",
    paramsSchema: objectSchema({ sessionId: STRING }, ["sessionId"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.findByFile",
    scope: "global",
    description:
      "Resolve an OMP session jsonl path to its disk identity without listing siblings",
    paramsSchema: objectSchema({ sessionFile: STRING }, ["sessionFile"]),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "session.delete",
    scope: "global",
    description: "Delete an OMP session file",
    paramsSchema: objectSchema({ cwd: STRING, sessionFile: STRING }, [
      "cwd",
      "sessionFile",
    ]),
    queue: "serialized",
  },
  {
    name: "models.list",
    scope: "global",
    description: "List OMP models",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "settings.get",
    scope: "global",
    description: "Read OMP settings for a workspace",
    paramsSchema: CWD_PARAMS,
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "settings.patch",
    scope: "global",
    description: "Patch OMP settings for a workspace",
    paramsSchema: objectSchema(
      { cwd: STRING, patch: { ...objectSchema({}, [], true), maxJsonBytes: 1024 * 1024 } },
      ["cwd", "patch"],
    ),
    queue: "serialized",
  },
  {
    name: "providers.list",
    scope: "global",
    description: "List OMP providers",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "providers.activeFlows",
    scope: "global",
    description:
      "List in-flight provider auth flows (refresh/reconnect recovery)",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "providers.startAuth",
    scope: "global",
    description: "Start provider authentication",
    paramsSchema: objectSchema(
      { providerId: STRING, authType: { enum: ["api_key", "oauth"] } },
      ["providerId"],
    ),
    queue: "serialized",
  },
  {
    name: "providers.respondAuth",
    scope: "global",
    description: "Respond to provider authentication prompt",
    paramsSchema: objectSchema(
      { flowId: STRING, promptId: STRING, value: STRING },
      ["flowId", "promptId", "value"],
    ),
    queue: "immediate",
  },
  {
    name: "providers.cancelAuth",
    scope: "global",
    description: "Cancel provider authentication",
    paramsSchema: objectSchema({ flowId: STRING }, ["flowId"]),
    queue: "immediate",
  },
  {
    name: "providers.logout",
    scope: "global",
    description: "Log out from a provider",
    paramsSchema: objectSchema({ providerId: STRING }, ["providerId"]),
    queue: "serialized",
  },
  {
    name: "modelRuntime.inspect",
    scope: "global",
    description: "Inspect the OMP model runtime",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "modelRuntime.setApiKey",
    scope: "global",
    description: "Set a runtime provider API key",
    paramsSchema: objectSchema({ providerId: STRING, apiKey: STRING }, [
      "providerId",
      "apiKey",
    ]),
    queue: "serialized",
  },
  {
    name: "modelRuntime.removeApiKey",
    scope: "global",
    description: "Remove a runtime provider API key",
    paramsSchema: objectSchema({ providerId: STRING }, ["providerId"]),
    queue: "serialized",
  },
  {
    name: "modelRuntime.reload",
    scope: "global",
    description: "Reload model runtime config",
    queue: "serialized",
  },
  {
    name: "modelRuntime.refresh",
    scope: "global",
    description: "Refresh model runtime state",
    paramsSchema: objectSchema({ options: { ...objectSchema({}, [], true), maxJsonBytes: 1024 * 1024 } }),
    queue: "serialized",
  },
  {
    name: "modelRoles.get",
    scope: "global",
    description: "Read OMP model role assignments (modelRoles config)",
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "modelRoles.set",
    scope: "global",
    description: "Write OMP model role assignments (whole record)",
    paramsSchema: objectSchema({ roles: { ...objectSchema({}, [], true), maxJsonBytes: 1024 * 1024 } }, [
      "roles",
    ]),
    queue: "serialized",
  },
  {
    name: "packages.list",
    scope: "global",
    description: "List configured OMP packages",
    paramsSchema: CWD_PARAMS,
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "packages.manage",
    scope: "global",
    description: "Install, remove, or update OMP packages",
    paramsSchema: objectSchema(
      {
        cwd: STRING,
        commandId: STRING,
        action: { enum: ["install", "link", "remove", "update", "enable", "disable"] },
        source: STRING,
        local: BOOLEAN,
      },
      ["cwd", "commandId"],
    ),
    queue: "serialized",
  },
  {
    name: "packages.resolve",
    scope: "global",
    description: "Resolve OMP packages for a workspace",
    paramsSchema: CWD_PARAMS,
    queue: "serialized",
  },
  {
    name: "packages.resolveSources",
    scope: "global",
    description: "Resolve explicit OMP package sources",
    paramsSchema: objectSchema(
      {
        cwd: STRING,
        sources: STRING_ARRAY,
        local: BOOLEAN,
      },
      ["cwd", "sources"],
    ),
    queue: "serialized",
  },
  {
    name: "packages.changeSource",
    scope: "global",
    description: "Add or remove an official OMP marketplace source",
    paramsSchema: objectSchema(
      {
        cwd: STRING,
        source: STRING,
        operation: { enum: ["add", "remove"] },
        commandId: STRING,
        local: BOOLEAN,
      },
      ["cwd", "source"],
    ),
    queue: "serialized",
  },
  {
    name: "packages.installedPath",
    scope: "global",
    description: "Read installed OMP package path",
    paramsSchema: objectSchema(
      { cwd: STRING, source: STRING, scope: { enum: ["user", "project"] } },
      ["cwd", "source"],
    ),
    queue: "immediate",
    idempotent: true,
  },
  {
    name: "packages.checkUpdates",
    scope: "global",
    description: "Check OMP package updates",
    paramsSchema: CWD_PARAMS,
    queue: "serialized",
  },
] as const satisfies readonly PiCommandSpec[];

/**
 * 会话命令 → SessionRuntime 方法的绑定清单（OMPiUI 驱动层对 Pi 的能力接缝）。
 * 这是"不手写第二份镜像"的关键：每条会话命令声明它驱动哪个驱动方法，
 * worker 启动时校验 RealPiSession 与 MockPiSession 都实现了它——加了命令
 * 忘实现（或反过来）会启动即炸，不允许静默漂移。
 */
export const RUNTIME_TARGETS = {
  prompt: "prompt",
  steer: "steer",
  followUp: "followUp",
  sendUserMessage: "sendUserMessage",
  abort: "abort",
  abortAndPrompt: "abortAndPrompt",
  newSession: "newSession",
  switchSession: "switchSession",
  moveSession: "moveSession",
  fork: "fork",
  importSession: "importSession",
  setSessionName: "setSessionName",
  setModel: "setModel",
  cycleModel: "cycleModel",
  setScopedModels: "setScopedModels",
  setThinkingLevel: "setThinkingLevel",
  cycleThinkingLevel: "cycleThinkingLevel",
  setSteeringMode: "setSteeringMode",
  setFollowUpMode: "setFollowUpMode",
  setInterruptMode: "setInterruptMode",
  clearQueue: "clearQueue",
  removeQueuedMessage: "removeQueuedMessage",
  sendQueuedMessage: "sendQueuedMessage",
  compact: "compact",
  abortCompaction: "abortCompaction",
  abortBranchSummary: "abortBranchSummary",
  setAutoCompaction: "setAutoCompaction",
  setAutoRetry: "setAutoRetry",
  abortRetry: "abortRetry",
  bash: "bash",
  abortBash: "abortBash",
  setActiveTools: "setActiveTools",
  invokeTool: "invokeTool",
  invokeCommand: "invokeCommand",
  goal: "manageGoal",
  "commands.completions": "getCommandCompletions",
  navigateTree: "navigateTree",
  setLabel: "setLabel",
  sendCustomMessage: "sendCustomMessage",
  appendCustomEntry: "appendCustomEntry",
  exportHtml: "exportHtml",
  exportJsonl: "exportJsonl",
  waitForIdle: "waitForIdle",
  reload: "reload",
  respondExtensionUi: "respondExtensionUi",
  setExtensionEditorState: "setExtensionEditorState",
  "extensionUi.tuiInput": "extensionTuiInput",
  "extensionUi.tuiResize": "extensionTuiResize",
  "extensionUi.tuiRedraw": "extensionTuiRedraw",
  "state.get": "getState",
  "entries.get": "getEntriesPage",
  "entry.get": "getEntryContent",
  "branch.get": "getBranchPage",
  "tree.get": "getTree",
  "registry.get": "getRegistry",
  "resources.version": "getResourceVersions",
  "skills.list": "listSkills",
  // The adapter authorizes metadata reads against the runtime's discovered skills.
  "skills.get": "listSkills",
  "asyncJobs.get": "getAsyncJobs",
  "asyncJobs.inspect": "inspectAsyncJob",
  "asyncJobs.cancel": "cancelAsyncJob",
  toolInteraction: "toolInteraction",
  "prompts.list": "listPrompts",
  "agentsFiles.list": "listAgentsFiles",
  "attachment.get": "getAttachment",
  "subagent.messages": "getSubagentMessages",
  "subagent.steer": "steerSubagent",
} as const;

export type RuntimeTarget =
  (typeof RUNTIME_TARGETS)[keyof typeof RUNTIME_TARGETS];

export type PiCommandName = (typeof PI_COMMAND_SPECS)[number]["name"];

export type PiPageParams = {
  cursor?: string | null;
  limit?: number;
  maxBytes?: number;
};

/**
 * 每条命令的 TS 入参类型——与上面的 paramsSchema 住在同一文件，
 * 改 schema 时类型就在旁边，漂移一眼可见。core 38 条的参数类型
 * 复用 commands.ts 的 CoreCommandParams。
 */
export type PiCommandParams = CoreCommandParams & {
  "preview.settings.get": Record<string, never>;
  "preview.settings.set": { subagentThinking: boolean };
  "title.settings.get": Record<string, never>;
  "title.settings.set": { forkPrompt: string; tinyPrompt: string; cardPrompt: string };
  removeQueuedMessage: { kind: "steering" | "followUp"; index: number; entryId: string; returnContent?: boolean };
  "state.get": Record<string, never>;
  "entries.get": PiPageParams;
  "entry.get": { entryId: string; offset?: number; etag?: string };
  "branch.get": PiPageParams & BranchSyncRequest;
  "tree.get": PiPageParams;
  "registry.get": Record<string, never>;
  "resources.version": Record<string, never>;
  "skills.list": Record<string, never>;
  "skills.get": { name: string; filePath: string };
  "asyncJobs.get": Record<string, never>;
  "asyncJobs.inspect": { jobId: string };
  "asyncJobs.cancel": { jobId: string };
  toolInteraction: ToolInteractionOperation;
  "prompts.list": Record<string, never>;
  "agentsFiles.list": Record<string, never>;
  "attachment.get": { entryId: string; blockIndex: number; offset?: number; source?: "content" | "details" };
  "subagent.messages": SubagentMessagesParams;
  "commands.completions": { name: string; prefix: string };
  goal: {
    op: "create" | "get" | "replace" | "complete" | "pause" | "resume" | "drop" | "budget";
    objective?: string;
    /** 官方 GoalRuntime 的可选 token 预算（#354） */
    tokenBudget?: number;
    clearBudget?: boolean;
  };
  "session.list": { cwd: string };
  "session.listAll": Record<string, never>;
  "session.create": { cwd: string };
  "session.preview": { sessionId: string } & PiPageParams & BranchSyncRequest;
  "session.read": {
    sessionId: string;
    query:
      | "state.get"
      | "branch.get"
      | "entries.get"
      | "entry.get"
      | "tree.get"
      | "skills.list"
      | "skills.get"
      | "controls.get"
      | "attachment.get"
      | "subagent.messages";
    params?: JsonObject;
  };
  "session.copy": { sessionId: string };
  "session.children": { sessionFile: string };
  "session.findById": { sessionId: string };
  "session.findByFile": { sessionFile: string };
  "session.delete": { cwd: string; sessionFile: string };
  "models.list": Record<string, never>;
  "settings.get": { cwd: string };
  "settings.patch": { cwd: string; patch: JsonObject };
  "providers.list": Record<string, never>;
  "providers.activeFlows": Record<string, never>;
  "providers.startAuth": { providerId: string; authType?: "api_key" | "oauth" };
  "providers.respondAuth": { flowId: string; promptId: string; value: string };
  "providers.cancelAuth": { flowId: string };
  "providers.logout": { providerId: string };
  "modelRuntime.inspect": Record<string, never>;
  "modelRuntime.setApiKey": { providerId: string; apiKey: string };
  "modelRuntime.removeApiKey": { providerId: string };
  "modelRuntime.reload": Record<string, never>;
  "modelRuntime.refresh": { options?: JsonObject };
  "modelRoles.get": Record<string, never>;
  "modelRoles.set": { roles: Record<string, string> };
  "packages.list": { cwd: string };
  "packages.manage": {
    cwd: string;
    commandId: string;
    action?: "install" | "link" | "remove" | "update" | "enable" | "disable";
    source?: string;
    local?: boolean;
  };
  "packages.resolve": { cwd: string };
  "packages.resolveSources": {
    cwd: string;
    sources: string[];
    local?: boolean;
  };
  "packages.changeSource": {
    cwd: string;
    source: string;
    operation?: "add" | "remove";
    commandId?: string;
    local?: boolean;
  };
  "packages.installedPath": {
    cwd: string;
    source: string;
    scope?: "user" | "project";
  };
  "packages.checkUpdates": { cwd: string };
};

/** server 适配层额外暴露的全局命令（不经 worker 命令表） */
export type PiServerGlobalCommandName =
  "session.open" | "session.attached" | "registry.describe";
export type PiGlobalCommandName = PiCommandName | PiServerGlobalCommandName;

/** 命令名对应的入参类型；不在表里的 server 命令回退到通用 JsonObject */
export type PiParamsFor<K extends string> = K extends keyof PiCommandParams
  ? PiCommandParams[K]
  : JsonObject;

// 编译期防漂移：参数映射表的键必须与声明表的命令名完全一致，
// 加了命令忘了补类型（或反过来）会直接 typecheck 失败。
type Assert<Condition extends true> = Condition;
type _PiParamsCoverAllSpecs = Assert<
  PiCommandName extends keyof PiCommandParams ? true : false
>;
type _PiParamsHaveNoExtras = Assert<
  Exclude<keyof PiCommandParams, PiCommandName> extends never ? true : false
>;

// 编译期防漂移：RUNTIME_TARGETS 的键必须是已声明的命令名（不能指向不存在的命令）。
type _RuntimeTargetsNameKnownCommands = Assert<
  keyof typeof RUNTIME_TARGETS extends PiCommandName ? true : false
>;

// 运行时防漂移（worker 启动时再校验一次）：每条 session 作用域命令都必须有 runtime
// target，且 target 只指向 session 命令（global 命令走 catalog/auth/packages）。
export function assertSessionCommandsTargeted(): string[] {
  const missing: string[] = [];
  for (const spec of PI_COMMAND_SPECS) {
    if (spec.scope !== "session") continue;
    if (!(spec.name in RUNTIME_TARGETS)) missing.push(spec.name);
  }
  return missing;
}
