import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@ompiui/protocol";
import { EventHub } from "../event-hub.ts";
import { attachEventWebSocket, closeEventWebSocket } from "../ws.ts";
import { diagnostics, type DiagnosticFields } from "./recorder.ts";

test("refresh reconnect records correlated subscription/resync/state without disturbing agent events", async (t) => {
  const records: Array<{ event: string; fields: DiagnosticFields }> = [];
  t.mock.method(
    diagnostics,
    "record",
    (event: string, fields: DiagnosticFields = {}) => {
      records.push({ event, fields });
    },
  );
  const server = createServer();
  const hub = new EventHub();
  const wss = attachEventWebSocket(server, { eventHub: hub, authToken: null });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    closeEventWebSocket(wss);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function connect() {
    const socket = new WebSocket(
      `ws://127.0.0.1:${typeof address === "object" ? address!.port : 0}/api/v1/events`,
    );
    const frames: any[] = [];
    socket.on("message", (data) => frames.push(JSON.parse(String(data))));
    await once(socket, "open");
    socket.send(
      JSON.stringify({
        type: "subscribe",
        protocolVersion: PROTOCOL_VERSION,
        streams: [{ kind: "session", id: "s1" }],
        cursors: {},
      }),
    );
    await waitFor(() =>
      frames.some((frame) => frame.type === "resync_required"),
    );
    return { socket, frames };
  }

  const first = await connect();
  const firstClosed = once(first.socket, "close");
  first.socket.close();
  await firstClosed;
  await waitFor(() =>
    records.some((record) => record.event === "connection.closed"),
  );
  const second = await connect();
  second.socket.send(
    JSON.stringify({
      type: "diagnostic",
      protocolVersion: PROTOCOL_VERSION,
      event: "connected",
      clientId: "reload-page",
      navigation: "reload",
    }),
  );
  second.socket.send(
    JSON.stringify({
      type: "diagnostic",
      protocolVersion: PROTOCOL_VERSION,
      event: "state",
      clientId: "reload-page",
      sessionId: "s1",
      state: { isStreaming: true },
    }),
  );
  hub.publish({ kind: "session", id: "s1" }, "pi.event", {
    event: { type: "message_update" },
  });
  await waitFor(
    () =>
      records.some((record) => record.event === "browser.state") &&
      second.frames.some((frame) => frame.channel === "event"),
  );
  const opens = records.filter(
    (record) => record.event === "connection.opened",
  );
  assert.equal(opens.length, 2);
  assert.notEqual(opens[0].fields.connectionId, opens[1].fields.connectionId);
  const restored = records.find((record) => record.event === "browser.state")!;
  assert.equal(restored.fields.connectionId, opens[1].fields.connectionId);
  assert.equal(restored.fields.sessionId, "s1");
  assert.equal(restored.fields.state?.isStreaming, true);
  assert.equal(
    records.find((record) => record.event === "browser.connected")?.fields
      .navigation,
    "reload",
  );
  assert.equal(
    records.some((record) => record.event === "session.close.requested"),
    false,
  );

  // Assistant diagnostics must pass the WebSocket boundary, not just the recorder.
  for (const [status, sequence] of [
    ["message_end", undefined],
    ["message_end", 0],
    ["agent_settled", 42],
  ] as const) {
    second.frames.length = 0;
    second.socket.send(JSON.stringify({
      type: "diagnostic", protocolVersion: PROTOCOL_VERSION,
      event: "assistant_event", clientId: "reload-page", sessionId: "s1",
      status, sequence,
    }));
    second.socket.send(JSON.stringify({ type: "ping", protocolVersion: PROTOCOL_VERSION }));
    await waitFor(() => second.frames.some((frame) => frame.type === "pong"));
    hub.publish({ kind: "session", id: "s1" }, "pi.event", { event: { type: status } });
    await waitFor(() => second.frames.some((frame) =>
      frame.channel === "event" && frame.event.payload.event.type === status,
    ));
    const recorded = records.filter((record) => record.event === "browser.assistant_event").at(-1)!;
    assert.equal(recorded.fields.status, status);
    assert.equal(recorded.fields.sequence, sequence);
    assert.equal(recorded.fields.connectionId, opens[1].fields.connectionId);
    assert.equal(second.socket.readyState, WebSocket.OPEN);
  }
  assert.equal(records.some((record) => record.event === "connection.close_requested"), false);

  // 未订阅的会话、未知事件和超频诊断均不能绕过边界。
  second.socket.send(
    JSON.stringify({
      type: "diagnostic",
      protocolVersion: PROTOCOL_VERSION,
      event: "state",
      clientId: "reload-page",
      sessionId: "s2",
      state: { isStreaming: false },
    }),
  );
  for (let index = 0; index < 125; index++) {
    second.socket.send(
      JSON.stringify({
        type: "diagnostic",
        protocolVersion: PROTOCOL_VERSION,
        event: "visibility",
        clientId: "reload-page",
        visibility: "hidden",
      }),
    );
  }
  second.socket.send(JSON.stringify({ type: "ping", protocolVersion: PROTOCOL_VERSION }));
  await waitFor(() => second.frames.some((frame) => frame.type === "pong"));
  assert.ok(
    records.filter((record) => record.event === "browser.visibility").length <=
      120,
  );
  assert.equal(
    records.some((record) => record.fields.sessionId === "s2"),
    false,
  );
  const closed = once(second.socket, "close");
  second.socket.close();
  await closed;
});

test("invalid diagnostics retain requested close metadata separately from the socket result", async (t) => {
  for (const { name, extra, terminate } of [
    { name: "string sequence", extra: '"sequence":"42"' },
    { name: "null sequence", extra: '"sequence":null' },
    { name: "object sequence", extra: '"sequence":{}' },
    { name: "non-finite sequence", extra: '"sequence":1e400' },
    { name: "unknown field", extra: '"unexpected":42' },
    { name: "abnormal transport close", extra: '"sequence":"42"', terminate: true },
  ]) {
    await t.test(name, { timeout: 5000 }, async (t) => {
      const records: Array<{ event: string; fields: DiagnosticFields }> = [];
      t.mock.method(diagnostics, "record", (event: string, fields: DiagnosticFields = {}) => {
        records.push({ event, fields });
      });
      const server = createServer();
      const wss = attachEventWebSocket(server, { eventHub: new EventHub(), authToken: null });
      t.after(async () => {
        closeEventWebSocket(wss);
        const closed = once(server, "close");
        server.close();
        await closed;
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const connected = once(wss, "connection");
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/v1/events`);
      const opened = once(socket, "open");
      let receivedPong = false;
      socket.on("message", (data) => {
        const frame: unknown = JSON.parse(String(data));
        if (frame && typeof frame === "object" && "type" in frame && frame.type === "pong") {
          receivedPong = true;
        }
      });
      const [peer] = await connected;
      await opened;
      socket.send(JSON.stringify({
        type: "subscribe", protocolVersion: PROTOCOL_VERSION,
        streams: [{ kind: "session", id: "s1" }], cursors: {},
      }));
      socket.send(JSON.stringify({
        type: "diagnostic", protocolVersion: PROTOCOL_VERSION,
        event: "connected", clientId: "page-invalid",
      }));
      socket.send(JSON.stringify({ type: "ping", protocolVersion: PROTOCOL_VERSION }));
      await waitFor(() => receivedPong);
      if (terminate) {
        // Simulate losing the transport before the close handshake completes.
        t.mock.method(peer, "close", () => peer.terminate());
      }
      const closed = once(socket, "close");
      socket.send(`{"type":"diagnostic","protocolVersion":${PROTOCOL_VERSION},"event":"assistant_event","clientId":"page-invalid","sessionId":"s1","status":"message_end",${extra}}`);
      const [code, reason] = await closed;
      assert.equal(code, terminate ? 1006 : 1008);
      if (!terminate) assert.equal(String(reason), "invalid diagnostic frame");
      const requested = records.filter((record) => record.event === "connection.close_requested");
      assert.equal(requested.length, 1);
      assert.equal(requested[0].fields.code, 1008);
      assert.equal(requested[0].fields.reason, "invalid diagnostic frame");
      assert.equal(requested[0].fields.clientId, "page-invalid");
      assert.deepEqual(requested[0].fields.sessionIds, ["s1"]);
      // 上一个用例的连接可能在 mock 换成当前数组之后才补记 close，按 connectionId 取本连接的终态。
      const connectionId = requested[0].fields.connectionId;
      await waitFor(() => records.some((record) =>
        record.event === "connection.closed" && record.fields.connectionId === connectionId,
      ));
      const final = records.find((record) =>
        record.event === "connection.closed" && record.fields.connectionId === connectionId,
      )!;
      assert.equal(final.fields.connectionId, requested[0].fields.connectionId);
      assert.equal(final.fields.code, code);
      assert.equal(final.fields.reason, terminate ? "abnormal_disconnect" : "socket_closed");
      assert.equal(records.some((record) => record.event === "browser.assistant_event"), false);
    });
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("timed out waiting for websocket diagnostics");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
