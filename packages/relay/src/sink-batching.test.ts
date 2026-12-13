import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WebSocket } from "ws";
import { BodySink } from "./sink.ts";
import { decodeFrameMessage } from "./protocol.ts";

test("idle writes flush next turn while sustained writes keep batching and finish drains immediately", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const order: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(data: Buffer) { order.push(decodeFrameMessage(data)!.payload.toString()); },
  };
  const sink = new BodySink(socket as unknown as WebSocket);
  try {
    sink.write(1, Buffer.from("a"), null);
    sink.write(1, Buffer.from("b"), null);
    await nextTurn();
    assert.deepEqual(order, ["ab"]);

    sink.write(1, Buffer.from("c"), null);
    await nextTurn();
    assert.deepEqual(order, ["ab"]);
    sink.write(1, Buffer.from("d"), null);
    t.mock.timers.tick(2);
    assert.deepEqual(order, ["ab", "cd"]);

    t.mock.timers.tick(10);
    sink.write(1, Buffer.from("e"), null);
    await nextTurn();
    assert.deepEqual(order, ["ab", "cd", "e"]);

    t.mock.timers.tick(10);
    sink.write(1, Buffer.from("tail"), null);
    sink.finish(1, () => order.push("end"));
    assert.deepEqual(order, ["ab", "cd", "e", "tail", "end"]);
    await nextTurn();
    assert.deepEqual(order, ["ab", "cd", "e", "tail", "end"]);
  } finally { sink.dispose(); }
});

test("concurrent sinks share admission before sending and drain large chunks in order", async () => {
  const frames: Buffer[] = [];
  const socket = {
    readyState: WebSocket.OPEN, bufferedAmount: 1024 * 1024 - 32786,
    send(data: Buffer) { frames.push(data); this.bufferedAmount += data.length + 14; },
  };
  const sinks = Array.from({ length: 4 }, () => new BodySink(socket as unknown as WebSocket));
  const source = { pause() {}, resume() {} };
  try {
    sinks.forEach((sink, index) => sink.write(index + 1, Buffer.alloc(32768, index), source));
    assert.equal(frames.length, 1);
    assert.ok(socket.bufferedAmount <= 1024 * 1024);
    socket.bufferedAmount = 0;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(frames.length, 4);
    assert.deepEqual(frames.map(frame => decodeFrameMessage(frame)!.connId).sort(), [1, 2, 3, 4]);
    socket.bufferedAmount = 0;
    const data = Buffer.alloc(2 * 1024 * 1024, 7);
    sinks[0]!.write(5, data, source);
    let ended = false;
    sinks[0]!.finish(5, () => { ended = true; });
    for (let i = 0; i < 5 && !ended; i++) {
      assert.ok(socket.bufferedAmount <= 1024 * 1024);
      socket.bufferedAmount = 0;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(ended, true);
    assert.deepEqual(Buffer.concat(frames.map(frame => decodeFrameMessage(frame)!).filter(frame => frame.connId === 5).map(frame => frame.payload)), data);
  } finally { sinks.forEach(sink => sink.dispose()); }
});

test("rate-limited batches pause the source and send the end marker only after the body", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "setImmediate"] });
  const frames: Buffer[] = [];
  const order: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: (data: Buffer) => {
      frames.push(data);
      order.push("body");
    },
  };
  let available = false;
  const attempts: Array<[number, number]> = [];
  let pauses = 0;
  let resumes = 0;
  const source = { pause: () => pauses++, resume: () => resumes++ };
  const sink = new BodySink(socket as unknown as WebSocket, (bytes, count) => {
    attempts.push([bytes, count]);
    return available || 60;
  });
  const concatenate = t.mock.method(Buffer, "concat");
  try {
    sink.write(1, Buffer.from("one"), source);
    sink.write(1, Buffer.from("two"), source);
    sink.finish(1, () => order.push("end"));
    assert.ok(pauses > 0);
    assert.deepEqual(order, []);
    // finish 已安排重试，首批的即时回调不能提前消耗配额。
    assert.deepEqual(attempts, [[6 + 18, 1]]);
    const beforeRetry = attempts.length;
    available = true;
    t.mock.timers.tick(59);
    assert.equal(attempts.length, beforeRetry);
    assert.equal(concatenate.mock.callCount(), 0);
    assert.deepEqual(order, []);
    t.mock.timers.tick(1);
    assert.equal(attempts.length, beforeRetry + 1);
    assert.deepEqual(order, ["body", "end"]);
    assert.equal(decodeFrameMessage(frames[0]!)?.payload.toString(), "onetwo");
    t.mock.timers.tick(10);
    assert.ok(resumes > 0);
  } finally {
    sink.dispose();
  }
});
