/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-talkback.test.ts: A talker's two-way audio on HAP-NodeJS's multi-tier camera stack (stream-tier-talkback.ts), driven over the camera host's double.
 *
 * Every row starts a talk through startTalkback over makeTestCameraHost, whose platform clock is a TestClock a row advances, and whose talkback factory connects
 * unifi-protect's real talkback session over the fake socket its testing entry ships, which checks each chunk it takes as the camera's own Opus socket does. A talker
 * stand-in carries the talk's end, registered as the tier delegate registers it, and writes each packet to the talk's sink as HAP-NodeJS writes one. A row reads what
 * reached the camera from the socket's record of what it sent, and what the talk said from the camera's captured log, its lines transcribed rather than referenced so
 * a sentence that drifts by a character in its one home reddens a row. Every camera, packet, timestamp and voice here is invented.
 */
import type { TestClock, TestLogEntry } from "homebridge-plugin-utils/testing";
import { TestTalker, talkbackPacket } from "../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { expectAt, logCount, present, settle, settleUntil } from "homebridge-plugin-utils/testing";
import { AsyncQueue } from "homebridge-plugin-utils";
import type { TestCameraHost } from "./testing.helpers.ts";
import { TestTalkbackFactory } from "unifi-protect/testing";
import type { TestTalkbackSocket } from "unifi-protect/testing";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { makeTestCameraHost } from "./testing.helpers.ts";
import { startTalkback } from "./stream-tier-talkback.ts";

// The lines a talk writes, each at its own level.
const OPENED_LINE = "Return audio channel opened.";
const CLOSED_LINE = "Return audio channel closed.";
const FAULTED_LINE = "The return audio channel encountered an error: ";
const OPEN_FAILED_LINE = "Unable to connect to the return audio channel: ";
const STOPPED_LINE = "The talkback connection was stopped.";

// The RTP ticks of one 20 millisecond Opus packet, at the 48 kHz clock every Opus packet is stamped on.
const PACKET_TICKS = 960;

// What a row holds of one talk: the host's clock and captured log, the host, the talker's own controller and the talker.
interface Talk {

  clock: TestClock;
  controller: AbortController;
  host: TestCameraHost;
  logEntries: readonly TestLogEntry[];
  talker: TestTalker;
}

// Every controller a row's talk and its host hold, each aborted after the row, the talk's first, which ends any talk a row left running.
const controllers: AbortController[] = [];

afterEach(() => {

  for(const controller of controllers.splice(0)) {

    controller.abort();
  }
});

// Start a talk over a fresh camera host: its talker's end aborts the talk's own controller, as the tier delegate registers it, and the talker writes to the sink the
// talk answered. A row that drives the session's open itself asks for a factory whose sockets do not open on their own.
function startTalk(options: { holdOpen?: boolean } = {}): Talk {

  const { clock, controller: context, host, logEntries } = makeTestCameraHost();
  const controller = new AbortController();
  const talker = new TestTalker("invented-sensor");

  if(options.holdOpen) {

    host.talkbackFactory = new TestTalkbackFactory({ autoOpen: false });
  }

  talker.defer(() => controller.abort());
  talker.sink = startTalkback({ controller, host });
  controllers.push(controller, context);

  return { clock, controller, host, logEntries, talker };
}

// The socket the talk's session dialed, read through a flag its connect call's socket sets, which fails a row whose session never dials at once rather than at the
// suite's timeout.
async function dialedSocket(talk: Talk): Promise<TestTalkbackSocket> {

  const dialed: { socket?: TestTalkbackSocket } = {};

  void expectAt(talk.host.talkbackFactory.connectCalls, 0, "the talkback connect").socket.then((socket) => {

    dialed.socket = socket;
  }, () => undefined);

  await settleUntil(() => dialed.socket !== undefined, { description: "the talkback session to dial" });

  return present(dialed.socket, "the socket the talkback session dialed");
}

// Start a talk whose session opens on its own, and hand back the socket once the session is open and sending.
async function openTalk(): Promise<{ socket: TestTalkbackSocket; talk: Talk }> {

  const talk = startTalk();
  const socket = await dialedSocket(talk);

  await settle();

  return { socket, talk };
}

// An invented Opus packet that names itself: a table of contents byte naming one 20 millisecond frame, and the packet's own number.
function voice(index: number): Buffer {

  return Buffer.from([ 0x78, index ]);
}

// What the socket sent, each chunk in hex.
function sentHex(socket: TestTalkbackSocket): string[] {

  return socket.sent.map((chunk) => Buffer.from(chunk).toString("hex"));
}

// Every line the talk wrote, each as its level and its sentence before any argument is put into it, in order.
function linesOf(talk: Talk): string[] {

  return talk.logEntries.map(({ level, message }) => level + ": " + message);
}

describe("a talker's talk", () => {

  test("a talk opens one Opus session, says so once at debug, and hands the session each packet's payload with its header taken off, in order", async () => {

    const { socket, talk } = await openTalk();
    const call = expectAt(talk.host.talkbackFactory.connectCalls, 0, "the talkback connect");

    assert.equal(talk.host.talkbackFactory.connectCalls.length, 1, "the talk connects one session");
    assert.equal(call.audio, "opus", "in Opus");
    assert.equal(call.signal, talk.controller.signal, "under the talker's own signal");
    assert.equal(logCount(talk.logEntries, "debug", OPENED_LINE), 1, "the opened line is written once at debug");

    for(const index of [ 0, 1, 2 ]) {

      talk.talker.write(talkbackPacket({ payload: voice(index), timestamp: index * PACKET_TICKS }));
      // eslint-disable-next-line no-await-in-loop -- Each packet is written as it is spoken, a packet's length after the one before it.
      await settle();
      talk.clock.advance(20);
    }

    await settle();

    assert.deepEqual(sentHex(socket), [ "7800", "7801", "7802" ], "each payload reached the camera without its header, in order");
    assert.equal(socket.closeRequested, false, "the vacuity guard: the session stands while the talker talks");
  });

  test("packets written before the session opens are dropped, and packets after it are sent", async () => {

    const talk = startTalk({ holdOpen: true });
    const socket = await dialedSocket(talk);

    talk.talker.write(talkbackPacket({ payload: voice(1), timestamp: 0 }));
    talk.talker.write(talkbackPacket({ payload: voice(2), timestamp: PACKET_TICKS }));
    socket.emitOpen();
    await settle();
    talk.talker.write(talkbackPacket({ payload: voice(3), timestamp: 2 * PACKET_TICKS }));
    await settle();

    assert.deepEqual(sentHex(socket), ["7803"], "only the packet written once the session opened reached the camera");
  });

  test("a clump of packets written in one turn reaches the camera whole and in order, with nothing asked of the clock and no line past the opened one", async () => {

    const { socket, talk } = await openTalk();
    const { pending } = talk.clock;
    const requested = talk.clock.requested.length;

    // A clump of a hundred and fifty packets lands at once, three seconds of voice that arrives well behind the moment it was spoken.
    for(let index = 0; index < 150; index++) {

      talk.talker.write(talkbackPacket({ payload: voice(index), timestamp: index * PACKET_TICKS }));
    }

    await settle();

    assert.deepEqual(sentHex(socket), Array.from({ length: 150 }, (_unused, index) => voice(index).toString("hex")), "every packet reached the camera, in order");
    assert.equal(talk.clock.requested.length, requested, "with no wait asked of the clock");
    assert.equal(talk.clock.pending, pending, "and none pending on it");
    assert.deepEqual(linesOf(talk), ["debug: " + OPENED_LINE], "the opened line is the talk's one line");
  });

  test("a talker's end aborts the talk's signal, closes the session and says so once at debug, with nothing at error", async (context) => {

    const { socket, talk } = await openTalk();
    const sink = present(talk.talker.sink, "the sink the talk answered");

    talk.talker.write(talkbackPacket({ timestamp: 0 }));
    await settle();

    assert.equal(socket.sent.length, 1, "the vacuity guard: the talk sends while its talker talks");

    talk.talker.release();
    await settle();

    assert.equal(talk.controller.signal.aborted, true, "the talker's end aborts the talk's signal");
    assert.equal(socket.closeRequested, true, "and closes the session's socket");
    assert.equal(socket.listenerCount(), 0, "leaving no listener on it");
    assert.equal(logCount(talk.logEntries, "debug", CLOSED_LINE), 1, "the closed line is written once at debug");
    assert.deepEqual(talk.logEntries.filter(({ level }) => level === "error"), [], "and nothing at error");

    // The talker writes nothing once it has ended, and a packet written to the talk's own sink is the one that reaches the talk. An ended talk drops it at the sink:
    // nothing reads the talk's queue again, and the queue takes no limit of its own, which leaves the sink's drop as all that keeps it empty.
    const push = context.mock.method(AsyncQueue.prototype, "push");

    sink.write(talkbackPacket({ timestamp: PACKET_TICKS }));
    await settle();

    assert.equal(push.mock.callCount(), 0, "a packet written after the end is dropped at the sink and queued nowhere");
    assert.equal(socket.sent.length, 1, "and reaches nothing");
  });

  test("a talker's end with nothing queued settles the source, which keeps one listener on the talker's signal while it waits, however many packets it waited for",
    async () => {

      const { socket, talk } = await openTalk();
      const waiting = getEventListeners(talk.controller.signal, "abort").length;

      for(let index = 0; index < 20; index++) {

        talk.talker.write(talkbackPacket({ payload: voice(index), timestamp: index * PACKET_TICKS }));
        // eslint-disable-next-line no-await-in-loop -- Each packet is written as it is spoken, a packet's length after the one before it.
        await settle();
        talk.clock.advance(20);
      }

      await settle();

      assert.equal(socket.sent.length, 20, "the vacuity guard: every packet reached the source and was sent");
      assert.equal(getEventListeners(talk.controller.signal, "abort").length, waiting, "each wait took its listener off as its packet arrived");

      talk.talker.release();
      await settle();

      // The closed line waits on the source's end: a source left waiting past the talker's end would never let it be written.
      assert.equal(logCount(talk.logEntries, "debug", CLOSED_LINE), 1, "the source settled and the talk closed");
    });

  test("a session that fails to open says so once at error, and writes no opened line", async () => {

    const talk = startTalk({ holdOpen: true });
    const socket = await dialedSocket(talk);

    socket.emitError(new Error("An invented talkback connection fault."));
    await settle();

    assert.equal(logCount(talk.logEntries, "error", OPEN_FAILED_LINE), 1, "the failed open is said once at error");
    assert.equal(logCount(talk.logEntries, "debug", OPENED_LINE) + logCount(talk.logEntries, "debug", CLOSED_LINE), 0, "with no opened or closed line");
    assert.equal(talk.controller.signal.aborted, true, "and the talk has ended");
  });

  test("a send that faults says so once at error, closes the session at debug once, and sends nothing more", async () => {

    const { socket, talk } = await openTalk();

    // A table of contents byte of frame count code 3 with no count after it is no Opus packet, which the camera's socket refuses.
    talk.talker.write(talkbackPacket({ payload: Buffer.from([0x7b]), timestamp: 0 }));
    await settle();

    assert.equal(logCount(talk.logEntries, "error", FAULTED_LINE), 1, "the fault is said once at error");
    assert.equal(logCount(talk.logEntries, "debug", CLOSED_LINE), 1, "and the close once at debug");
    assert.equal(socket.closeRequested, true, "the session's socket is closed");

    talk.talker.write(talkbackPacket({ timestamp: PACKET_TICKS }));
    await settle();

    assert.deepEqual(socket.sent, [], "and a later packet reaches nothing");
  });

  test("a socket fault while the talk waits for its next packet says so once at error, closes the session at debug once, and aborts the talk's signal", async () => {

    const { socket, talk } = await openTalk();

    talk.talker.write(talkbackPacket({ timestamp: 0 }));
    await settle();

    assert.equal(socket.sent.length, 1, "the vacuity guard: one packet is sent, and the talk waits for the next");

    socket.emitError(new Error("An invented talkback socket fault."));
    await settle();

    assert.equal(logCount(talk.logEntries, "error", FAULTED_LINE), 1, "the fault is said once at error");
    assert.equal(logCount(talk.logEntries, "debug", CLOSED_LINE), 1, "and the close once at debug");
    assert.equal(talk.controller.signal.aborted, true, "and the talk's signal is aborted");
  });

  test("a talk stopped before its session opens says so once at info, and nothing else", async () => {

    const talk = startTalk({ holdOpen: true });
    const socket = await dialedSocket(talk);

    talk.talker.release();
    await settle();

    assert.deepEqual(linesOf(talk), ["info: " + STOPPED_LINE], "the stopped line, once at info, is the talk's one line");
    assert.equal(socket.closeRequested, true, "and the session's socket is closed");
  });

  /* The open lands in the same turn as the talker's end, ahead of it, and the session finishes opening only once the end has closed it. The talk says it opened, its
   * send meets the closed session, and the talk says it closed.
   */
  test("a session that opens after its talker ended writes the opened and the closed lines once each at debug, never the stopped line and nothing at error",
    async () => {

      const talk = startTalk({ holdOpen: true });
      const socket = await dialedSocket(talk);

      socket.emitOpen();
      talk.talker.release();
      await settle();

      assert.deepEqual(linesOf(talk), [ "debug: " + OPENED_LINE, "debug: " + CLOSED_LINE ],
        "the opened line and the closed line, once each at debug, are the talk's lines, with no stopped line and nothing at error");
      assert.equal(socket.closeRequested, true, "the session's socket is closed");
      assert.equal(socket.listenerCount(), 0, "leaving no listener on it");
    });

  test("a packet too short for its header, or with no payload, is dropped without a throw", async () => {

    const { socket, talk } = await openTalk();

    for(const packet of [ "806e0001000003c0112233", "806e0001000003c011223344" ]) {

      assert.doesNotThrow(() => talk.talker.write(Buffer.from(packet, "hex")), packet + " is taken without a throw");
    }

    await settle();

    assert.deepEqual(socket.sent, [], "and neither reaches the camera");

    talk.talker.write(talkbackPacket({ timestamp: 0 }));
    await settle();

    assert.equal(socket.sent.length, 1, "the vacuity guard: a whole packet after them is sent");
  });
});
