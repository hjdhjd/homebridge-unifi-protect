/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * recording-transmit.test.ts: Behavior coverage of the HKSV recording delegate's segment-producing transmit path - the net the decline-only suite deferred.
 *
 * recording-delegate.test.ts proved the decline contract but could not reach the transmit path: against a segment-less livestream stub the timeshift buffer never fills,
 * so the gate always declines, and reaching transmit at all would spawn a real FFmpeg child. This suite clears both blockers FFmpeg-free. It fills the timeshift buffer
 * with the harness's segment-yielding livestream double (real keyframe-bearing fMP4 the production findKeyframe check accepts), and it constructs the FFmpeg process
 * through the platform's recording-process factory interface - injecting an FFmpeg-free TestRecordingProcess - so the delegate runs its full accept-path logic
 * with no child.
 *
 * Pacing is made deterministic by the injected clock, not by node:test mock timers (which cannot reach the production node:timers/promises delay) and not by mocking
 * Date: the delegate reads platform.clock for both its delay() and its now(), and the test holds that exact TestClock instance (returned by makeTestCameraHost). The
 * drainPaced helper advances virtual time by exactly the pacing interval per pull, so lastPacingDelay computes to exactly that interval and the telemetry is exactly
 * assertable. The assertions are behavior-first throughout: yielded RecordingPackets, the factory's createCalls, the host's livestreamCalls, the process's stdinWrites,
 * and captured log telemetry - never a private session field.
 */
import { AudioRecordingCodecType, AudioRecordingSamplerate, HDSProtocolSpecificErrorReason, HKSV_TIMEOUT } from "homebridge-plugin-utils";
import type { CameraRecordingConfiguration, RecordingPacket } from "homebridge";
import type { LivestreamDescription, LivestreamInit, LivestreamSubscriptionState, Segment } from "unifi-protect";
import type { Nullable, RecordingProcessFactory } from "homebridge-plugin-utils";
import { PROTECT_SEGMENT_RESOLUTION, PROTECT_TIMESHIFT_BUFFER_MAXDURATION } from "../settings.ts";
import type { TestClock, TestLogEntry, TestRecordingProcessInit } from "homebridge-plugin-utils/testing";
import { TestRecordingProcess, TestRecordingProcessFactory, formatLogEntry, logCount, present, settle } from "homebridge-plugin-utils/testing";
import { after, describe, test } from "node:test";
import { makeChannelProfile, makeLivestreamSubscriptionDouble, makeTestCameraHost } from "./testing.helpers.ts";
import type { ChannelProfile } from "./resolution.ts";
import type { LivestreamSubscription } from "./livestream.ts";
import { ProtectRecordingDelegate } from "./record.ts";
import { ProtectTimeshiftSupervisor } from "./timeshift-supervisor.ts";
import type { TestCameraHost } from "./testing.helpers.ts";
import type { TestProtectNvr } from "../nvr/testing.helpers.ts";
import { TestStreamingDelegate } from "../testing.helpers.ts";
import assert from "node:assert/strict";

// The exact pacing interval the delegate computes between yields: HKSV_TIMEOUT minus the 500ms HomeKit-timeout safety margin. Because the injected clock is
// advanced by exactly this much per pull, lastPacingDelay and maxPacingDelay both compute to exactly this value, so the pacing telemetry is exactly assertable.
const PACING_INTERVAL = HKSV_TIMEOUT - 500;

// Every host this suite builds shares the one makeTestNvr AbortController. Aborting them in teardown releases the harness signals so any leaked observer (none here -
// the recording delegate spawns none at construction) could never outlive the suite.
const controllers: AbortController[] = [];

after(() => {

  for(const controller of controllers) {

    controller.abort();
  }
});

// The audio codec HomeKit selects for a recording: AAC-LC, one channel, at the rate this suite's default recording selects. A row about the copy-or-transcode
// decision passes its own.
const SELECTED_AUDIO = { audioChannels: 1, bitrate: 0, samplerate: AudioRecordingSamplerate.KHZ_16, type: AudioRecordingCodecType.AAC_LC };

// A minimal-but-truthy recording configuration cast to the HAP type at this confined boundary - the same harness discipline the decline suite uses. The transmit path
// reads videoCodec.parameters.bitRate (the enable-ack config log), prebufferLength, and the selected audio codec (the filter rate and the copy-or-transcode decision);
// videoCodec.resolution is present solely to satisfy the CameraRecordingConfiguration shape and is not consumed by the code under test. prebufferLength is well below
// the filled buffer time (10000ms) so the early-end telemetry gate's time >= prebufferLength conjunct stays satisfied.
function makeRecordingConfig(audioCodec: { audioChannels?: number; bitrate: number; samplerate: AudioRecordingSamplerate; type: AudioRecordingCodecType } =
  SELECTED_AUDIO): CameraRecordingConfiguration {

  return { audioCodec, prebufferLength: 4000, videoCodec: { parameters: { bitRate: 2000 }, resolution: [ 1920, 1080, 30 ] } } as unknown as
    CameraRecordingConfiguration;
}

// An init description carrying one video track and the given audio track, the shape the library reads from a camera's livestream init.
function describedWith(audio: { channels: number; codec: "aac" | "opus"; sampleRate: number }): LivestreamDescription {

  return { tracks: [ { codec: "h264", height: 1080, id: 1, kind: "video", level: 40, profile: 77, width: 1920 }, { ...audio, id: 2, kind: "audio" } ] };
}

// A test-local recording-process factory that hands back a FRESH configured TestRecordingProcess per create call, in sequence, recording every create.
// homebridge-plugin-utils' TestRecordingProcessFactory returns either one shared process (which aborts at the first close, so a second event or a discontinuity restart
// receives an inert aborted process) or fresh DEFAULTS (no segments) - neither gives fresh-CONFIGURED-per-create, which a multi-event or restart test needs so each
// event's process yields its own segments. (A possible future refinement: homebridge-plugin-utils' factory could grow a sequenced variant so this lives in the
// library; it is kept test-local here for now.)
function makeSequencedRecordingFactory(inits: TestRecordingProcessInit[]): RecordingProcessFactory & { createCalls: { process: TestRecordingProcess }[] } {

  let index = 0;
  const createCalls: { process: TestRecordingProcess }[] = [];

  return {

    create: (): TestRecordingProcess => {

      const process = new TestRecordingProcess(inits[index++] ?? {});

      createCalls.push({ process });

      return process;
    },
    createCalls
  };
}

// Drain a transmitting request generator, advancing the injected clock by exactly the pacing interval per pull so each paced yield (the init segment is paced too)
// releases instantly. For each pull: kick off gen.next(), settle() to walk the generator to its next clock.delay registration (or to completion), advance the clock to
// cross that delay's deadline (a no-op on a completed generator), then await the pull. lastPacingDelay computes to exactly PACING_INTERVAL every segment, so the pacing
// telemetry is exact. maxPulls bounds the loop so a regression that fails to terminate surfaces as a bounded array rather than a hang. The await is intentionally serial,
// each pacing pull must release before the next, so the in-loop await is the correct shape here, not a parallelizable one.
async function drainPaced(gen: AsyncGenerator<RecordingPacket>, clock: TestClock, maxPulls = 30): Promise<RecordingPacket[]> {

  const packets: RecordingPacket[] = [];

  for(let pull = 0; pull < maxPulls; pull++) {

    const next = gen.next();

    // eslint-disable-next-line no-await-in-loop -- The pacing pulls are intentionally serial: each yield must be released before the next is requested.
    await settle();
    clock.advance(PACING_INTERVAL);

    // eslint-disable-next-line no-await-in-loop -- The pacing pulls are intentionally serial: each yield must be released before the next is requested.
    const result = await next;

    if(result.done) {

      break;
    }

    packets.push(result.value);
  }

  return packets;
}

/* A livestream subscription that establishes and delivers media normally, and can then be told its initialization segment is gone.
 *
 * That is the state a livestream which dies between the buffer's reconcile and the recording delegate's transmit attempt leaves behind: the buffer still holds its
 * committed channel profile and a full window of media, so every gate ahead of the transmit attempt clears, while the subscription underneath can no longer produce the
 * initialization segment a fresh transmit needs. It is the one arrangement that reaches transmitStart's own decline rather than one of the earlier gates. Every other
 * member delegates to the harness's own subscription double, so the initialization segment is the single thing that differs.
 */
function makeInitLosingSubscription(mediaSegments: number): { loseInitSegment: () => void; subscription: LivestreamSubscription } {

  const backing = makeLivestreamSubscriptionDouble({ mediaSegments });

  let initLost = false;

  return {

    loseInitSegment: (): void => { initLost = true; },
    subscription: {

      get id(): string {

        return backing.id;
      },
      get initSegment(): LivestreamInit | null {

        return initLost ? null : backing.initSegment;
      },
      reassess: (): void => backing.reassess(),
      get state(): LivestreamSubscriptionState {

        return backing.state;
      },
      whenEstablished: (): Promise<boolean> => backing.whenEstablished(),
      [Symbol.asyncIterator]: (): AsyncIterator<Segment> => backing[Symbol.asyncIterator](),
      [Symbol.asyncDispose]: async (): Promise<void> => { await backing[Symbol.asyncDispose](); }
    }
  };
}

// The arranged transmitting delegate plus the handles a test asserts against. The clock is the controllable TestClock the delegate's pacing awaits; logEntries captures
// the telemetry log; host exposes the interface call logs; nvr is the controller double backing the context.
interface TransmittingArrange {

  clock: TestClock;
  delegate: ProtectRecordingDelegate;
  host: TestCameraHost;
  logEntries: readonly TestLogEntry[];
  nvr: TestProtectNvr;
}

// Arrange an armed, buffer-filled, transmit-ready delegate from a supplied recording-process factory. Sets the host's stream and channel selector, fills the timeshift
// buffer past its configured duration with the segment-yielding livestream double, enables the telemetry feature so the reserve sampling and the early-end telemetry
// fragment run, then arms recording and settles so the consume loop drains the (parking) iterator and timeshift.time reaches the configured duration. The options
// steer the copy-or-transcode decision: the description the buffer's init carries, and the recording configuration HomeKit selected.
async function buildTransmittingDelegate(factory: RecordingProcessFactory, options: { config?: CameraRecordingConfiguration; description?: LivestreamDescription } = {}):
Promise<TransmittingArrange> {

  const { clock, controller, host, logEntries, nvr } = makeTestCameraHost({ recordingProcessFactory: factory });

  controllers.push(controller);

  host.stream = new TestStreamingDelegate();
  host.selectSubstrateChannel = (): ChannelProfile => makeChannelProfile(host);

  // Over-fill the buffer: the timeshift caps at its segment count (100), so any value at or above that fills time to exactly the configured duration. We over-fill by a
  // margin so the strict time < configuredDuration gate clears with room to spare.
  const mediaSegments = Math.ceil(PROTECT_TIMESHIFT_BUFFER_MAXDURATION / PROTECT_SEGMENT_RESOLUTION) + 10;

  host.livestreamMediaSegments = mediaSegments;
  host.livestreamSubscriptions = (options.description === undefined) ? [] : [makeLivestreamSubscriptionDouble({ description: options.description, mediaSegments })];
  host.hasFeature = (option: string): boolean => option === "Debug.Video.HKSV.Telemetry";

  const supervisor = new ProtectTimeshiftSupervisor(host);
  const delegate = new ProtectRecordingDelegate(host, supervisor);

  delegate.updateRecordingConfiguration(options.config ?? makeRecordingConfig());
  delegate.updateRecordingActive(true);

  // Drain the background consume loop up to the iterator's park, so the buffer reaches the configured duration before the first request.
  await settle();

  return { clock, delegate, host, logEntries, nvr };
}

// Find the early-end telemetry log a closeRecordingStream emitted. record.ts logs ("HKSV: event footage ended early. %s%s", reason, telemetry) at the reason's level, so
// the log's first parameter is the format string and the telemetry payload is the THIRD parameter (the %s%s template's second substitution) - never a pre-formatted
// string.
function findEndedEarlyTelemetry(logEntries: readonly TestLogEntry[], fromIndex = 0): string {

  const entry = logEntries.slice(fromIndex).find((e) => (e.level !== "debug") && e.message.includes("ended early"));

  assert.ok(entry, "Expected an early-end telemetry log entry.");

  return String(entry.params[1]);
}

describe("recording delegate transmit-path behavior", () => {

  // Test A - the accept path. The delegate constructs its FFmpeg process through the factory exactly once, opens the livestream on the resolved channel, feeds the
  // timeshift's concatenated buffer to the process's stdin, and yields the init segment plus the three media segments the process produces, each NOT marked last. After
  // the close, the early-end telemetry reports the media yield count (the init segment is transmitted but not counted, so three media = three), the exact deterministic
  // pacing delay, and the finite reserve depth (proving the POSITIVE_INFINITY reserveMin sentinel was overwritten and never logged).
  test("accepts a recording event, constructs the FFmpeg process once, and yields paced fMP4 packets with exact telemetry", async () => {

    const ffmpegProcess = new TestRecordingProcess({ bufferedSegments: 5, initSegment: Buffer.from("init"),
      segments: [ Buffer.from("seg1"), Buffer.from("seg2"), Buffer.from("seg3") ] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate, host, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    const packets = await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    // Exactly four packets - the init segment plus the three media segments - none marked last (the accept path never yields the one-byte end-of-stream marker).
    assert.equal(packets.length, 4);

    for(const packet of packets) {

      assert.equal(packet.isLast, false);
    }

    // The factory was constructed exactly once, with the host's own ffmpegOptions.
    assert.equal(recordingProcessFactory.createCalls.length, 1);
    assert.equal(recordingProcessFactory.createCalls[0]?.options, host.stream?.ffmpegOptions);

    // The timeshift's concatenated buffer was fed to FFmpeg, and the buffer was opened on the resolved channel.
    assert.ok(ffmpegProcess.stdinWrites.length >= 1);
    assert.equal(host.livestreamCalls.length, 1);

    // Drive the early-end telemetry log via a non-normal close.
    delegate.closeRecordingStream(1, HDSProtocolSpecificErrorReason.TIMEOUT);

    const telemetry = findEndedEarlyTelemetry(logEntries);

    // The event id, the media yield count (three media fragments; the init segment was transmitted but not counted), the exact deterministic pacing delay, and the finite
    // reserve (min(Infinity, 5) = 5, NOT "Infinity").
    assert.ok(telemetry.includes("event: 1"), telemetry);
    assert.ok(telemetry.includes("segments yielded: 3"), telemetry);
    assert.ok(telemetry.includes("pacing delay: 4000/4000ms"), telemetry);
    assert.ok(telemetry.includes("reserve: 5"), telemetry);
  });

  // Test B - the decline negative control. With an empty buffer (no media segments) the transmit gate declines: the delegate yields exactly one one-byte end-of-stream
  // packet and NEVER constructs the FFmpeg process. This is the accept-vs-decline pair against Test A.
  test("declines an event on an empty buffer and never constructs the FFmpeg process", async () => {

    const recordingProcessFactory = new TestRecordingProcessFactory();
    const { controller, host } = makeTestCameraHost({ recordingProcessFactory });

    controllers.push(controller);

    host.stream = new TestStreamingDelegate();
    host.selectSubstrateChannel = (): ChannelProfile => makeChannelProfile(host);

    // Leave the buffer empty so timeshift.time stays 0, below the configured duration.
    host.livestreamMediaSegments = 0;

    const supervisor = new ProtectTimeshiftSupervisor(host);
    const delegate = new ProtectRecordingDelegate(host, supervisor);

    delegate.updateRecordingConfiguration(makeRecordingConfig());
    delegate.updateRecordingActive(true);
    await settle();

    const packets: RecordingPacket[] = [];

    for await(const packet of delegate.handleRecordingStreamRequest(1, new AbortController().signal)) {

      packets.push(packet);
    }

    // Exactly one packet, marked last, one byte - the decline contract. And the factory was never constructed.
    assert.equal(packets.length, 1);
    assert.equal(packets[0]?.isLast, true);
    assert.equal(packets[0].data.length, 1);
    assert.equal(recordingProcessFactory.createCalls.length, 0);
  });

  /* The HKSV recording switch's decline, the accept-path arrange with one difference: the camera's recording signal reads aborted, which is how the camera's switch,
   * or a package camera's doorbell's, reads off. The accessory's context holds no switch state of its own, which makes the decline proof that the delegate reads the
   * signal.
   */
  test("declines a transmit-ready event while the camera's HKSV recording signal reads aborted, and never constructs the FFmpeg process", async () => {

    const recordingProcessFactory = new TestRecordingProcessFactory(new TestRecordingProcess({ initSegment: Buffer.from("init"), segments: [Buffer.from("seg1")] }));
    const { clock, delegate, host } = await buildTransmittingDelegate(recordingProcessFactory);

    assert.equal(host.accessory.context.hksvRecordingDisabled, undefined, "the vacuity guard: the accessory's context holds no switch state");

    host.hksvRecording.abort();

    const packets = await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    assert.deepEqual(packets.map(({ data, isLast }) => [ data.length, isLast ]), [[ 1, true ]], "the event declines with the one end-of-stream packet");
    assert.equal(recordingProcessFactory.createCalls.length, 0, "and the FFmpeg process is never constructed");
  });

  /* The transmit path's last gate, and the buffer revival that rides it.
   *
   * The buffer holds a committed profile and a full window of media, so every earlier gate clears, but the subscription underneath can no longer produce an
   * initialization segment and the transmit attempt declines. Reaching this gate at all REQUIRES a committed buffer: the gate ahead of it returns on a null channel
   * profile, the body between them is synchronous, and the buffer commits and clears its subscription and profile as one pair. So the stop this branch runs is a
   * genuine teardown, its "stopped" report reaches the supervisor's listener, and that is what asks supervision to re-establish the buffer for the next attempt.
   *
   * The pin is therefore two-sided against the emission contract. Exactly one reconcile means the teardown was reported once and revival was requested once; zero would
   * mean an over-broad emission gate had silenced a report of a teardown that genuinely happened, taking the revival with it, and two would mean the revival was being
   * requested twice over. The error-log assertion runs first and proves THIS gate was the one reached rather than one of the ones ahead of it, which is what keeps the
   * reconcile count from being a coincidence.
   */
  test("a transmit attempt that finds no usable buffer tears the buffer down and revives supervision exactly once", async (t) => {

    const recordingProcessFactory = new TestRecordingProcessFactory();
    const { controller, host, logEntries } = makeTestCameraHost({ recordingProcessFactory });

    controllers.push(controller);

    host.stream = new TestStreamingDelegate();
    host.selectSubstrateChannel = (): ChannelProfile => makeChannelProfile(host);

    // Over-fill the buffer so the time gate clears with room to spare, exactly as the transmitting arrange does.
    const { loseInitSegment, subscription } = makeInitLosingSubscription(Math.ceil(PROTECT_TIMESHIFT_BUFFER_MAXDURATION / PROTECT_SEGMENT_RESOLUTION) + 10);

    host.livestreamSubscriptions.push(subscription);

    const supervisor = new ProtectTimeshiftSupervisor(host);
    const delegate = new ProtectRecordingDelegate(host, supervisor);

    delegate.updateRecordingConfiguration(makeRecordingConfig());
    delegate.updateRecordingActive(true);
    await settle();

    assert.equal(supervisor.buffer.isStarted, true, "the arrange left the buffer running with its profile committed");
    assert.equal(host.livestreamCalls.length, 1, "exactly one livestream backs the buffer, so the arranged subscription is the committed one");

    // The livestream underneath dies: the buffer keeps its profile and its media, while a fresh transmit can no longer be initialized.
    loseInitSegment();

    const reconcileSpy = t.mock.method(supervisor, "reconcile");
    const packets: RecordingPacket[] = [];

    for await(const packet of delegate.handleRecordingStreamRequest(1, new AbortController().signal)) {

      packets.push(packet);
    }

    assert.equal(logCount(logEntries, "error", "the livestream connection is not ready"), 1,
      "the attempt declined at the transmit gate, not at one of the gates ahead of it");
    assert.equal(reconcileSpy.mock.callCount(), 1, "the genuine teardown was reported once and asked supervision to re-establish the buffer once");
    assert.equal(packets.length, 1, "the event declined with the single end-of-stream marker");
  });

  // Test C - per-event RecordingSession reset. Two successive events on one armed delegate, each create handing back a fresh configured process (3 media for event 1, 1
  // for event 2) via the sequenced factory. The two telemetry logs carry distinct event ids AND distinct yield counts - event 2's count is its own (1, not 3 and not an
  // accumulation of event 1's) - which is the behavior-first proof a fresh RecordingSession is established per request. Event 2's telemetry also carries its own reserve
  // fragment, re-seeded from POSITIVE_INFINITY to a finite value (here 0, since the sequenced inits set no bufferedSegments) - what proves the reset is the
  // per-event re-seed away from the Infinity sentinel, not a positive count.
  test("establishes a fresh per-event session so successive events report independent telemetry", async () => {

    const factory = makeSequencedRecordingFactory([
      { segments: [ Buffer.from("seg1"), Buffer.from("seg2"), Buffer.from("seg3") ] },
      { segments: [Buffer.from("seg1")] }
    ]);
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(factory);

    // Event 1: three media segments yielded, then closed.
    const firstPackets = await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    assert.equal(firstPackets.length, 4);

    delegate.closeRecordingStream(1, HDSProtocolSpecificErrorReason.TIMEOUT);

    const firstTelemetry = findEndedEarlyTelemetry(logEntries);
    const afterFirst = logEntries.length;

    assert.ok(firstTelemetry.includes("event: 1"), firstTelemetry);
    assert.ok(firstTelemetry.includes("segments yielded: 3"), firstTelemetry);

    // Event 2: a fresh process yields a single media segment, then closed.
    const secondPackets = await drainPaced(delegate.handleRecordingStreamRequest(2, new AbortController().signal), clock);

    assert.equal(secondPackets.length, 2);

    delegate.closeRecordingStream(2, HDSProtocolSpecificErrorReason.TIMEOUT);

    const secondTelemetry = findEndedEarlyTelemetry(logEntries, afterFirst);

    // Event 2's id and yield count are its own - one, the single media segment it produced, not three and not an accumulation.
    assert.ok(secondTelemetry.includes("event: 2"), secondTelemetry);
    assert.ok(secondTelemetry.includes("segments yielded: 1"), secondTelemetry);

    // Event 2 carries its own reserve fragment, re-seeded from the POSITIVE_INFINITY sentinel to a finite value (never logged as "Infinity").
    assert.ok(secondTelemetry.includes("reserve:"), secondTelemetry);
    assert.ok(!secondTelemetry.includes("Infinity"), secondTelemetry);
  });

  // Test D - discontinuity restart. While the generator is parked in its pacing delay (after settle(), before advancing the clock, so the abort interrupts the in-flight
  // delay), a timeshift discontinuity fires: the delegate aborts the first process, breaks the segment loop, re-enters the do-while, and creates a SECOND process through
  // the factory. With the sequenced factory the second create returns a fresh working process, so packets continue to be yielded after the restart - proving the restart
  // both fired (a second create) and resumed (post-restart segments reach HomeKit).
  test("restarts the FFmpeg process on a livestream discontinuity and resumes yielding", async () => {

    const factory = makeSequencedRecordingFactory([
      { segments: [ Buffer.from("seg1"), Buffer.from("seg2"), Buffer.from("seg3"), Buffer.from("seg4") ] },
      { segments: [ Buffer.from("seg5"), Buffer.from("seg6") ] }
    ]);
    const { clock, delegate } = await buildTransmittingDelegate(factory);

    const gen = delegate.handleRecordingStreamRequest(1, new AbortController().signal);
    const packets: RecordingPacket[] = [];

    // Pull the first packet (the init segment) to completion.
    const first = gen.next();

    await settle();
    clock.advance(PACING_INTERVAL);

    const firstResult = await first;

    if(!firstResult.done) {

      packets.push(firstResult.value);
    }

    // Walk the generator to its next pacing delay, then - while parked in that delay - fire the discontinuity so the abort interrupts the in-flight pace.
    const interrupted = gen.next();

    await settle();
    delegate.timeshift.emit("discontinuity");

    const interruptedResult = await interrupted;

    if(!interruptedResult.done) {

      packets.push(interruptedResult.value);
    }

    // Continue draining the restarted stream to completion.
    const rest = await drainPaced(gen, clock);

    packets.push(...rest);

    // The restart fired a second create, and the resumed process's segments reached HomeKit. We assert on rest (the packets drained AFTER the discontinuity) rather than
    // the running total, so the resume half genuinely tells the cases apart: packets already held the pre-restart init and in-flight segment, so a total >= 2 would pass
    // even if the restarted process yielded nothing.
    assert.equal(factory.createCalls.length, 2);
    assert.ok(rest.length >= 1, "Expected the restarted process to resume yielding segments after the discontinuity.");
  });

  // Test D2 - #25 restart accounting. A discontinuity restart must UNCOUNT the restarted process's fresh init item AND ACCUMULATE its prebuffer blob onto the running
  // tally rather than reset it. We drive an event, restart it on a discontinuity, drain to completion, and read the close telemetry: "segments to FFmpeg"
  // (timeshiftedSegments) carries BOTH prebuffer blobs - each the 40-fragment keyframe window (prebufferLength / segmentLength = 4000 / 100), so 80 - proving the
  // restart's blob incremented rather than reset the tally (a reset would show 40). "segments yielded" (transmittedSegments) counts only media across both processes,
  // with both fresh init items uncounted.
  test("a discontinuity restart accumulates the restart blob and leaves the fresh init uncounted", async () => {

    const factory = makeSequencedRecordingFactory([
      { initSegment: Buffer.from("init1"), segments: [ Buffer.from("s1"), Buffer.from("s2") ] },
      { initSegment: Buffer.from("init2"), segments: [ Buffer.from("s3"), Buffer.from("s4") ] }
    ]);
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(factory);

    const gen = delegate.handleRecordingStreamRequest(1, new AbortController().signal);

    // Pull the first process's init.
    const first = gen.next();

    await settle();
    clock.advance(PACING_INTERVAL);
    await first;

    // Park in the next pace, then fire the discontinuity so the delegate restarts through the second process.
    const interrupted = gen.next();

    await settle();
    delegate.timeshift.emit("discontinuity");
    await interrupted;

    // Drain the restarted stream to completion, then close to emit the telemetry carrying the per-event counters.
    await drainPaced(gen, clock);

    delegate.closeRecordingStream(1, HDSProtocolSpecificErrorReason.TIMEOUT);

    const telemetry = findEndedEarlyTelemetry(logEntries);

    // Two 40-fragment prebuffer blobs accumulated onto the tally (a reset would show 40).
    assert.ok(telemetry.includes("segments to FFmpeg: 80"), telemetry);

    // Media only in the yield count: one media from the first process before the discontinuity interrupts, two from the restarted process, and NEITHER process's fresh
    // init item - counting the two inits would show five, not three.
    assert.ok(telemetry.includes("segments yielded: 3"), telemetry);
    assert.equal(factory.createCalls.length, 2, "the restart created a second process");
  });

  // Test E - terminated exit. While the generator is parked in its pacing delay, timeshift.stop() fires (the real public method): finalizeSubscription emits terminated
  // since the delegate is transmitting, and disposes the subscription (releasing the parked livestream double). The post-loop teardown yields a final end-of-stream
  // marker on the terminated branch.
  test("yields a final end-of-stream marker when the timeshift subscription terminates", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"),
      segments: [ Buffer.from("seg1"), Buffer.from("seg2"), Buffer.from("seg3") ] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate } = await buildTransmittingDelegate(recordingProcessFactory);

    const gen = delegate.handleRecordingStreamRequest(1, new AbortController().signal);
    const packets: RecordingPacket[] = [];

    // Pull the first packet to completion.
    const first = gen.next();

    await settle();
    clock.advance(PACING_INTERVAL);

    const firstResult = await first;

    if(!firstResult.done) {

      packets.push(firstResult.value);
    }

    // Walk the generator to its next pacing delay, then - while parked - terminate the subscription.
    const interrupted = gen.next();

    await settle();
    delegate.timeshift.stop();

    const interruptedResult = await interrupted;

    if(!interruptedResult.done) {

      packets.push(interruptedResult.value);
    }

    // Drain the rest to completion.
    const rest = await drainPaced(gen, clock);

    packets.push(...rest);

    // The final yielded packet is the end-of-stream marker on the terminated branch.
    assert.equal(packets.at(-1)?.isLast, true);
    assert.equal(packets.at(-1)?.data.length, 1);
  });

  // Test K - the recorded-event summary is session-scoped. An accepted event whose buffer dies mid-flight is still a recording HomeKit accepted: when HomeKit closes it
  // normally and HKSV event logging is enabled, the summary line fires from the per-event counters alone, even though the buffer's channel profile has already cleared
  // at teardown. This pins the summary against the session, not against live buffer state.
  test("logs the recorded-event summary on a normal close even when the buffer died mid-event", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"),
      segments: [ Buffer.from("seg1"), Buffer.from("seg2"), Buffer.from("seg3") ] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate, host, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    // Enable the HKSV event-summary logging the summary line is gated on.
    host.hints.logHksv = true;

    const gen = delegate.handleRecordingStreamRequest(1, new AbortController().signal);

    // Pull the first packet to completion.
    const first = gen.next();

    await settle();
    clock.advance(PACING_INTERVAL);
    await first;

    // Feed two more segments through the transmit listener while the event is live, so the per-event timeshifted counter survives the header discount at the close.
    delegate.timeshift.emit("segment", Buffer.from("live1"), "live");
    delegate.timeshift.emit("segment", Buffer.from("live2"), "live");
    await settle();

    // Walk the generator to its next pacing delay, then - while parked - terminate the subscription out from under the event. The source is gone (no further segments),
    // so when the stop emits its cause the supervisor's re-establish attempt cannot succeed and the buffer stays down.
    const interrupted = gen.next();

    await settle();
    host.livestreamMediaSegments = 0;
    delegate.timeshift.stop();
    await interrupted;
    await drainPaced(gen, clock);
    await settle();

    // The buffer's channel profile has cleared with the teardown and, the source being gone, stays null - the exact state the summary must not depend on.
    assert.equal(delegate.timeshift.channelProfile, null);

    // HomeKit accepted what it received and closes the event normally.
    delegate.closeRecordingStream(1, HDSProtocolSpecificErrorReason.NORMAL);

    // The summary fires from the session's own counters, and reports transmitted-video seconds exactly (finding #25). The tally is the prebuffer blob's real fragment
    // count plus the two live fragments: the blob is the keyframe-aligned prebuffer window, prebufferLength / segmentLength = 4000 / 100 = 40 fragments, so the tally is
    // 40 + 2 = 42 fragments at 100ms each = 4.2 seconds, rounded to 4.
    const summary = logEntries.find((e) => (e.level === "info") && (e.message === "HKSV: transmitted a %s %s recording to HomeKit."));

    assert.ok(summary, "Expected the recorded-event summary log entry.");
    assert.equal(summary.params[0], "4");
    assert.equal(summary.params[1], "second");
  });

  // Test F - FFmpeg-timeout exit. With a process that yields no media and reports isTimedOut, the segments() generator ends immediately; the init segment is still paced
  // (so the drain must advance the clock), and the post-loop teardown yields a final end-of-stream marker on the FFmpeg-timeout branch.
  test("yields a final end-of-stream marker when the FFmpeg process times out", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"), isTimedOut: true, segments: [] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate } = await buildTransmittingDelegate(recordingProcessFactory);

    const packets = await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    // The final yielded packet is the end-of-stream marker on the FFmpeg-timeout branch.
    assert.equal(packets.at(-1)?.isLast, true);
    assert.equal(packets.at(-1)?.data.length, 1);
  });

  // Test H - the fed-but-stuck warning. A recording the watchdog reaped (isTimedOut) while the camera was STILL delivering segments is a genuine local stall, not a
  // starved source. We drain the timed-out event (advancing the clock past the watchdog window, so the transmit-start arrival goes stale), then emit one fresh segment
  // to mark the source alive at the close, so the finalization sees a recent arrival under a timeout and warns once. acknowledgeStream closes with no HAP reason - the
  // production-faithful close for a timed-out event - so the early-end telemetry error stays gated off and only this warning can fire.
  test("warns once when a recording times out while the camera is still delivering segments", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"), isTimedOut: true, segments: [Buffer.from("seg1")] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    // The camera is still streaming: a fresh segment arrives at the current clock, just before HomeKit closes the event.
    delegate.timeshift.emit("segment", Buffer.from("live"), "live");
    delegate.acknowledgeStream();

    assert.equal(logCount(logEntries, "warn", "while the camera was still streaming"), 1);
  });

  // Test I - the starved source stays calm. The same timed-out recording, but no fresh segment arrives before the close: the source has gone quiet, so the only
  // arrival was the transmit-start one, now stale after the drain advanced the clock past the watchdog window. The finalization sees a stale arrival under a timeout
  // and says nothing - the benign starve the offline/deferred path already narrates. What tells this apart from Test H is exactly the absence of the fresh arrival.
  test("stays quiet when a recording times out after the source has gone quiet", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"), isTimedOut: true, segments: [Buffer.from("seg1")] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    // No fresh segment arrives - the source quieted - so the last arrival is the now-stale transmit-start one.
    delegate.acknowledgeStream();

    assert.equal(logCount(logEntries, "warn", "while the camera was still streaming"), 0);
  });

  // Test J - a recording that did not time out is unaffected. Even with a fresh arrival right before the close, a recording the watchdog did NOT reap (isTimedOut
  // false) never warns: the warning is gated on the timeout, since a recent arrival alone is the normal healthy case, not a stall. What tells this apart from Test H
  // is exactly the timeout flag.
  test("stays quiet when the recording did not time out even though the source is still delivering segments", async () => {

    const ffmpegProcess = new TestRecordingProcess({ initSegment: Buffer.from("init"), isTimedOut: false, segments: [Buffer.from("seg1")] });
    const recordingProcessFactory = new TestRecordingProcessFactory(ffmpegProcess);
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    // A fresh segment arrives (recent arrival), but the watchdog did not reap this event, so there is no stall to warn about.
    delegate.timeshift.emit("segment", Buffer.from("live"), "live");
    delegate.acknowledgeStream();

    assert.equal(logCount(logEntries, "warn", "while the camera was still streaming"), 0);
  });
});

describe("the recording's audio: copied when the stream is the selected format, transcoded otherwise", () => {

  // Drive one recording event to its process construction and read what the recording asked of the process: whether it transcodes its audio, and the filters it runs.
  async function transcodeFor(options: { config?: CameraRecordingConfiguration; description: LivestreamDescription }): Promise<boolean | undefined> {

    const recordingProcessFactory = new TestRecordingProcessFactory(new TestRecordingProcess({ initSegment: Buffer.from("init"), segments: [Buffer.from("seg1")] }));
    const { clock, delegate } = await buildTransmittingDelegate(recordingProcessFactory, options);

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);

    assert.equal(recordingProcessFactory.createCalls.length, 1, "the recording constructed its process once");

    return recordingProcessFactory.createCalls[0]?.init.recording?.transcodeAudio;
  }

  // The first-party camera's case: the stream's audio already is AAC-LC at the rate and channel count HomeKit selected, so the recording copies it untouched.
  test("a stream whose audio is the selected AAC format is copied, with no transcode", async () => {

    assert.equal(await transcodeFor({ description: describedWith({ channels: 1, codec: "aac", sampleRate: 16000 }) }), false, "a matching stream copies its audio");
  });

  test("a stream that differs from the selected format by rate, by channels, by codec, or has no audio track transcodes to it", async () => {

    assert.equal(await transcodeFor({ description: describedWith({ channels: 1, codec: "aac", sampleRate: 8000 }) }), true, "an 8000 Hz stream transcodes to 16000 Hz");
    assert.equal(await transcodeFor({ description: describedWith({ channels: 2, codec: "aac", sampleRate: 16000 }) }), true, "a stereo stream transcodes to mono");
    assert.equal(await transcodeFor({ description: describedWith({ channels: 1, codec: "opus", sampleRate: 16000 }) }), true,
      "an Opus stream at the selected rate transcodes to AAC");
    assert.equal(await transcodeFor({ description: { tracks: [] } }), true, "a stream with no readable audio track transcodes");
  });

  // The selected rate, not the stream's, decides a match: the same 8000 Hz stream copies once HomeKit selected 8000 Hz.
  test("an 8000 Hz stream copies when HomeKit selected 8000 Hz", async () => {

    const config = makeRecordingConfig({ ...SELECTED_AUDIO, samplerate: AudioRecordingSamplerate.KHZ_8 });

    assert.equal(await transcodeFor({ config, description: describedWith({ channels: 1, codec: "aac", sampleRate: 8000 }) }), false,
      "a stream at the selected 8000 Hz copies its audio");
  });

  // A transcode is the recording doing its job, not an event worth a line: nothing at info or warn names the audio, on the first recording or the next.
  test("a recording whose audio is transcoded logs no line about it, across two recordings of one camera", async () => {

    const recordingProcessFactory = new TestRecordingProcessFactory(new TestRecordingProcess({ initSegment: Buffer.from("init"), segments: [Buffer.from("seg1")] }));
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(recordingProcessFactory,
      { description: describedWith({ channels: 1, codec: "aac", sampleRate: 8000 }) });

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);
    delegate.closeRecordingStream(1);
    await drainPaced(delegate.handleRecordingStreamRequest(2, new AbortController().signal), clock);
    delegate.closeRecordingStream(2);

    assert.equal(recordingProcessFactory.createCalls.length, 2, "both recordings constructed their process");
    assert.ok(recordingProcessFactory.createCalls.every((call) => call.init.recording?.transcodeAudio === true), "both recordings transcoded their audio");

    const audioLines = logEntries.filter((entry) => [ "info", "warn" ].includes(entry.level) && /audio/i.test(entry.message));

    assert.deepEqual(audioLines, [], "no line at info or warn names the recording's audio");
  });
});

/* The early-end line says why HomeKit ended a recording, at the level the reason warrants. Each reason HomeKit defines for an early end carries its own sentence and
 * level, a reason outside them reads the default's at error, and HomeKit no longer allowing the camera to record is told in a line of its own at info, so the line
 * never prints an empty description. The line fires only for a reason HomeKit gave: a close with none is the acknowledgment path, which logs no early-end line at
 * all, so the default is reached on the line only by a reason HomeKit gives that we do not recognize.
 */
describe("the early-end line describes every reason HomeKit gives for ending a recording early", () => {

  // A reason value outside every member HomeKit defines, the shape a reason we do not recognize arrives in. The home hub sends the reason as a number on the wire, so
  // a value the enum does not name is one the delegate can receive, and the cast is the only way to hand the delegate one.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- A wire value outside the enum is the case under test.
  const UNRECOGNIZED_REASON = 99 as HDSProtocolSpecificErrorReason;

  // The markers an early-end line opens with, whichever reason wrote it.
  const MARKERS = [ "HKSV: event footage ended early.", "HKSV: stopped sending event footage." ];

  // Drive one accepted recording event, close it with the given reason, and return the early-end line as the log renders it with its level, or null when no
  // early-end line fired.
  async function endedEarlyLine(reason?: HDSProtocolSpecificErrorReason): Promise<Nullable<{ level: string; line: string }>> {

    const recordingProcessFactory = new TestRecordingProcessFactory(new TestRecordingProcess({ initSegment: Buffer.from("init"), segments: [Buffer.from("seg1")] }));
    const { clock, delegate, logEntries } = await buildTransmittingDelegate(recordingProcessFactory);

    await drainPaced(delegate.handleRecordingStreamRequest(1, new AbortController().signal), clock);
    delegate.closeRecordingStream(1, reason);

    const entry = logEntries.find((e) => (e.level !== "debug") && MARKERS.some((marker) => formatLogEntry(e).startsWith(marker)));

    return entry ? { level: entry.level, line: formatLogEntry(entry) } : null;
  }

  const rows: { level: string; name: string; reason: HDSProtocolSpecificErrorReason; sentence: string }[] = [

    { level: "info", name: "not allowed", reason: HDSProtocolSpecificErrorReason.NOT_ALLOWED,
      sentence: "HKSV: stopped sending event footage. HomeKit no longer allows this camera to record." },
    { level: "warn", name: "busy", reason: HDSProtocolSpecificErrorReason.BUSY, sentence: "HKSV: event footage ended early. HomeKit reported that it was busy." },
    { level: "info", name: "canceled", reason: HDSProtocolSpecificErrorReason.CANCELLED, sentence: "HKSV: event footage ended early. HomeKit canceled the request." },
    { level: "info", name: "slow to respond", reason: HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE,
      sentence: "HKSV: event footage ended early. The request was slow to respond." },
    { level: "info", name: "timed out", reason: HDSProtocolSpecificErrorReason.TIMEOUT, sentence: "HKSV: event footage ended early. The request timed out." },
    { level: "error", name: "unsupported", reason: HDSProtocolSpecificErrorReason.UNSUPPORTED,
      sentence: "HKSV: event footage ended early. HomeKit reported that the recording request is unsupported." },
    { level: "error", name: "bad data", reason: HDSProtocolSpecificErrorReason.BAD_DATA,
      sentence: "HKSV: event footage ended early. HomeKit could not use the event footage it received." },
    { level: "error", name: "protocol error", reason: HDSProtocolSpecificErrorReason.PROTOCOL_ERROR,
      sentence: "HKSV: event footage ended early. HomeKit reported a protocol error in the recording stream." },
    { level: "error", name: "invalid configuration", reason: HDSProtocolSpecificErrorReason.INVALID_CONFIGURATION,
      sentence: "HKSV: event footage ended early. HomeKit reported that the camera's recording configuration is invalid." },
    { level: "error", name: "unrecognized", reason: UNRECOGNIZED_REASON, sentence: "HKSV: event footage ended early. HomeKit did not report a reason we recognize." }
  ];

  for(const { level, name, reason, sentence } of rows) {

    test("the " + name + " reason is described by its own sentence at " + level + ", never as undefined", async () => {

      const ended = present(await endedEarlyLine(reason), "an early-end line for the " + name + " reason");

      assert.equal(ended.level, level, "the early-end line is written at the reason's level");
      assert.ok(ended.line.startsWith(sentence), "the early-end line carries the reason's sentence: " + ended.line);
      assert.ok(!ended.line.includes("undefined"), "the early-end line never reads undefined: " + ended.line);
    });
  }

  test("a close with no reason logs no early-end line", async () => {

    assert.equal(await endedEarlyLine(), null, "the acknowledgment path's close is not an early end");
  });
});
