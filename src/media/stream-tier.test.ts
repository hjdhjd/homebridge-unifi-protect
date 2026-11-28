/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier.test.ts: The tier delegate (stream-tier.ts) against a stand-in host whose HAP-NodeJS carries the multi-tier camera stack.
 *
 * CI loads a released HAP-NodeJS, which carries none of the stack, and every row here builds the real ProtectTierDelegate over the TestCameraHost double on a stand-in
 * host: the released exports with the stack's enumerations, its problems channel and a stand-in controller a row raises the stack's events through. The stand-in goes
 * onto the API double before the context is built, since every owner copies `api.hap` as it is constructed. Each tier's livestream is a controllable double a row
 * feeds, and a row reads what the delegate wrote to the stack, what it released and when, every line it wrote at the edge that owes it, each write and put-back of
 * the status light and night vision it asked of the camera, and the talkback session each talker the stand-in starts opened through the host's talkback factory. The
 * event HAP-NodeJS's recorder publishes as a recording ends is published by hand, on the recorder's own channel, since no stand-in records.
 *
 * Every camera, channel and stream here is invented.
 */
import type { CameraSourceState, OperatingModeField } from "@homebridge/hap-nodejs";
import type { ControllableLivestreamDouble, TestCameraHost } from "./testing.helpers.ts";
import { DELEGATE_LINES, recordingLength } from "./stream-delegate.ts";
import { PROTECT_HKSV_PREBUFFER, PROTECT_KEYFRAME_STALE_AGE, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS } from "../settings.ts";
import { ProtectTierDelegate, TIER_LINES, TierSnapshotUnavailableError } from "./stream-tier.ts";
import { REAL_TIER_STACK_SKIP, TestTierStream, cameraControllerOptions, hap, makeTierHost, talkbackPacket } from "../testing.helpers.ts";
import type { TestClock, TestLogEntry } from "homebridge-plugin-utils/testing";
import type { TestTierController, TestTierHost } from "../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { expectAt, formatLogEntry, logCount, settle } from "homebridge-plugin-utils/testing";
import { makeControllableLivestreamDouble, makeKeyframeFragment, makeMediaSegment, makeTestCameraHost } from "./testing.helpers.ts";
import type { AdvertisedStreams } from "../devices/cameras/camera.ts";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import { ProtectLivestreamUnavailableError } from "unifi-protect";
import { ProtectReservedNames } from "../types.ts";
import { TIER_RECORDER_CHANNEL } from "./stream-tier-policy.ts";
import type { TestProtectNvr } from "../nvr/testing.helpers.ts";
import type { TierSelection } from "./stream-tier-policy.ts";
import assert from "node:assert/strict";
import diagnosticsChannel from "node:diagnostics_channel";
import { makeCameraConfig } from "../devices/testing.helpers.ts";
import { makeChannel } from "../camera.fixtures.ts";

// The invented channels every delegate here describes, each of its own size, which rank by size into the tiers with the largest one recorded.
const CHANNELS: ProtectCameraChannelConfig[] = [

  { ...makeChannel({ fps: 30, height: 1080, id: 0, name: "High", width: 1920 }), bitrate: 4000000 },
  { ...makeChannel({ fps: 25, height: 720, id: 1, name: "Medium", width: 1280 }), bitrate: 1500000 },
  { ...makeChannel({ fps: 15, height: 360, id: 2, name: "Low", width: 640 }), bitrate: 300000 }
];

// What a row holds of one delegate it built: the delegate, the stand-in controller it built, the host and its context, and the captured log.
interface BuiltDelegate {

  abort: AbortController;
  clock: TestClock;
  control: TestTierController;
  delegate: ProtectTierDelegate;
  host: TestCameraHost;
  logEntries: readonly TestLogEntry[];
  nvr: TestProtectNvr;
  tier: TestTierHost;
}

// Every delegate a row built, shut down and its context released after the row.
const built: BuiltDelegate[] = [];

afterEach(() => {

  for(const { abort, delegate } of built.splice(0)) {

    delegate.shutdown();
    abort.abort();
  }
});

// The stand-in host and a camera host over it, with the motion sensor the stack needs, an HEVC record with a microphone, and audio on. A row that asks for it stands
// an occupancy sensor beside the motion sensor, and a row that asks for two-way audio stands the hint a camera with a speaker derives, with the direct option's hint
// beside it where the row asks for that. A row that makes a stream-quality selection of its own stands it in place of the catalog's default one.
function makeHost(options: { features?: string[]; isDark?: boolean; isPackage?: boolean; motionSensor?: boolean; occupancySensor?: boolean;
  selection?: TierSelection; twoWay?: "direct" | "relayed"; userOptions?: string[]; } = {}): Omit<BuiltDelegate, "control" | "delegate"> &
  { derived: AdvertisedStreams } {

  const tier = makeTierHost();
  const { accessory, clock, controller: abort, host, logEntries, nvr } = makeTestCameraHost({ api: tier.api, userOptions: options.userOptions });
  const features = options.features ?? ["Audio"];

  if(options.motionSensor ?? true) {

    accessory.addService(new tier.hap.Service.MotionSensor("Tier Camera"));
  }

  if(options.occupancySensor) {

    accessory.addService(new tier.hap.Service.OccupancySensor("Tier Camera"));
  }

  if(options.isPackage) {

    accessory.context.packageCamera = "TIERCAMERA01";
    accessory.addService(new tier.hap.Service.Lightbulb("Tier Camera Flashlight", ProtectReservedNames.LIGHTBULB_PACKAGE_FLASHLIGHT));
  }

  host.hasFeature = (option: string): boolean => features.includes(option);
  host.hints.twoWayAudio = options.twoWay !== undefined;
  host.hints.twoWayAudioDirect = options.twoWay === "direct";
  host.hints.tierSelection = options.selection ?? host.hints.tierSelection;
  host.ufp = { ...makeCameraConfig({ channels: CHANNELS, featureFlags: { hasMic: true }, videoCodec: "h265" }), isDark: options.isDark ?? false };
  host.videoCodecName = "HEVC";

  const profiles = CHANNELS.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
    url: "rtsps://tier.test/" + channel.id.toString() }));

  return { abort, clock, derived: { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) }, host, logEntries, nvr,
    tier };
}

// Build the real tier delegate over a fresh stand-in host, installed as the host's stream as the camera installs it.
function buildDelegate(options: Parameters<typeof makeHost>[0] = {}): BuiltDelegate {

  const { derived, ...context } = makeHost(options);
  const delegate = new ProtectTierDelegate(context.host, derived);
  const result = { ...context, control: expectAt(context.tier.controllers, 0, "the delegate built one controller"), delegate };

  context.host.stream = delegate;
  built.push(result);

  return result;
}

// Raise a tier's demand over a controllable livestream the row then feeds.
function demandWithFeed(target: BuiltDelegate, tierId: number): { feed: ControllableLivestreamDouble; stream: TestTierStream } {

  const feed = makeControllableLivestreamDouble();

  target.host.livestreamSubscriptions.push(feed);

  return { feed, stream: target.control.demand(tierId) };
}

// One invented media segment, marked as a reconnect's first where a row asks.
function segment(discontinuity = false): ReturnType<typeof makeMediaSegment> {

  return makeMediaSegment(makeKeyframeFragment(), { discontinuity });
}

// The rendered lines at a level that contain a substring.
function lines(entries: readonly TestLogEntry[], level: TestLogEntry["level"], substring: string): string[] {

  return entries.filter((entry) => entry.level === level).map((entry) => formatLogEntry(entry)).filter((line) => line.includes(substring));
}

// Raise HomeKit's recording switch to a value, as the stack raises an operating-mode change.
function switchRecording(control: TestTierController, allowed: boolean): void {

  control.recordingAllowed = allowed;
  control.changeOperatingMode({ field: "eventSnapshotsActive", reason: "update", value: allowed });
}

/* Publish by hand, on HAP-NodeJS's recorder channel, the event its recorder publishes as a recording ends: frozen, with every field HAP-NodeJS promises, naming the
 * camera a row built and telling of an ended recording that carried segments and states a length, each field a row gives standing in place of the event's own. A
 * row's fields are laid on by their descriptors, which carries a getter onto the event without reading it.
 */
function publishRecordingEnded(target: BuiltDelegate, fields: Readonly<Record<string, unknown>> = {}): void {

  const event = { accessoryUUID: target.host.accessory.UUID, dropped: 0, kind: "recording-ended", outcome: "ended", seconds: 12.5, segments: 3, sensorUUID: "sensor",
    sentence: "The invented recording ended.", streamId: 1, tierId: 0 };

  diagnosticsChannel.channel(TIER_RECORDER_CHANNEL).publish(Object.freeze(Object.defineProperties(event, Object.getOwnPropertyDescriptors(fields))));
}

// The order HAP-NodeJS writes a restored operating mode in: the recording and snapshot switches, the camera's own switch, and then the camera-wide fields.
const RESTORE_ORDER: readonly OperatingModeField[] = [ "recordingActive", "recordingAudioActive", "eventSnapshotsActive", "periodicSnapshotsActive",
  "homeKitCameraActive", "globalStreamingEnabled", "operatingModeIndicator", "manuallyDisabled", "nightVision", "thirdPartyCameraActive", "motionEnabled" ];

/* Restore a camera's saved operating mode with every saved setting back before the first change: each field the state defines raises its own change with the reason
 * `restore`, in the stack's write order, and the recording switch reads the fully restored switches at each. A switch the state leaves out reads its default:
 * recording off, the camera on, and the camera not manually disabled.
 */
function restoreOperatingMode(control: TestTierController, state: Partial<Record<OperatingModeField, boolean>>): void {

  control.recordingAllowed = (state.recordingActive ?? false) && (state.homeKitCameraActive ?? true) && !(state.manuallyDisabled ?? false);

  for(const field of RESTORE_ORDER) {

    const value = state[field];

    if(value === undefined) {

      continue;
    }

    control.changeOperatingMode({ field, reason: "restore", value });
  }
}

// The value HAP-NodeJS gives each field at a reset: the snapshots, the camera, its streaming, its status light and motion on, and recording, its sound, the manual
// disable, night vision and third-party use off.
const RESET_DEFAULTS: Readonly<Record<OperatingModeField, boolean>> = { eventSnapshotsActive: true, globalStreamingEnabled: true, homeKitCameraActive: true,
  manuallyDisabled: false, motionEnabled: true, nightVision: false, operatingModeIndicator: true, periodicSnapshotsActive: true, recordingActive: false,
  recordingAudioActive: false, thirdPartyCameraActive: false };

// Reset a camera's operating mode as HAP-NodeJS's factory reset does: every field raises its own change with the reason `reset` and its default value, in the stack's
// write order, and the recording switch reads off at each, recording's default.
function resetOperatingMode(control: TestTierController): void {

  control.recordingAllowed = false;

  for(const field of RESTORE_ORDER) {

    control.changeOperatingMode({ field, reason: "reset", value: RESET_DEFAULTS[field] });
  }
}

describe("the tier delegate's construction", () => {

  test("it subscribes to the camera's problems, builds the controller from the camera's description, and states the source", () => {

    const { control, delegate, host, tier } = buildDelegate();
    const options = control.options;

    assert.ok(options, "the controller was built for the stack");
    assert.equal(tier.problemSubscribers(host.accessory.UUID), 1, "the problems channel holds the delegate's subscription");
    assert.equal(options.cameraCapabilities.streaming.delegate, delegate, "the stack streams through the delegate");
    assert.deepEqual(options.cameraCapabilities.videoSensors[0]?.tiers.map(({ id }) => id), [ 0, 1, 2 ], "one tier for each channel, ranked by size");
    assert.equal(options.cameraCapabilities.recording?.prebuffer, PROTECT_HKSV_PREBUFFER, "a recording reaches back the stack's prebuffer");
    assert.equal(PROTECT_HKSV_PREBUFFER, 5000, "which is HAP-NodeJS's own default");
    assert.equal(options.sensors?.motion, host.accessory.getService(tier.hap.Service.MotionSensor), "the stack holds the accessory's motion sensor");

    const shouldRecord = options.cameraCapabilities.recording.shouldRecord;

    assert.ok(shouldRecord, "the recording options carry the plugin's recording switch");
    const start = { sensorUUID: "sensor", streamId: 1, tierId: 0 };

    assert.equal(shouldRecord(start), true, "a camera records while its recording switch is on");

    host.accessory.context.hksvRecordingDisabled = true;

    assert.equal(shouldRecord(start), false, "and not while it is off");
    assert.deepEqual(control.sourceStates, ["available"], "the source is stated as the delegate is built");
    assert.equal(delegate.builtFor.hksvCapable && delegate.builtFor.isDoorbell && delegate.builtFor.twoWayAudio, true, "every term reads as built");
    assert.equal(cameraControllerOptions(delegate.controller).delegate, undefined, "and the controller carries no streaming delegate of the single-tier camera stack");
  });

  test("the stack holds the accessory's occupancy sensor beside its motion sensor where one stands", () => {

    const { control, host, tier } = buildDelegate({ occupancySensor: true });
    const occupancy = host.accessory.getService(tier.hap.Service.OccupancySensor);

    assert.ok(occupancy, "the vacuity guard: the accessory stands an occupancy sensor");
    assert.equal(control.options?.sensors?.occupancy, occupancy, "the stack holds the accessory's occupancy sensor");
    assert.equal(buildDelegate().control.options?.sensors?.occupancy, undefined, "and an accessory without one hands the stack none");
  });

  test("a constructor that throws releases the problems subscription, a refusal and a missing motion sensor alike", () => {

    const refused = makeHost();

    refused.tier.refusal = new Error("The stack refused the description.");

    assert.throws(() => new ProtectTierDelegate(refused.host, refused.derived), /refused the description/, "the refusal reaches the caller");
    assert.equal(refused.tier.problemSubscribers(refused.host.accessory.UUID), 0, "and the subscription is released");

    const motionless = makeHost({ motionSensor: false });

    assert.throws(() => new ProtectTierDelegate(motionless.host, motionless.derived), /needs a motion sensor/, "a camera without a motion sensor is refused");
    assert.equal(motionless.tier.problemSubscribers(motionless.host.accessory.UUID), 0, "and its subscription is released too");

    refused.abort.abort();
    motionless.abort.abort();
  });

  test("a constructor that throws leaves the recorder's channel with no subscriber, a refusal and a missing motion sensor alike", () => {

    const refused = makeHost();
    const motionless = makeHost({ motionSensor: false });

    refused.tier.refusal = new Error("The stack refused the description.");

    assert.throws(() => new ProtectTierDelegate(refused.host, refused.derived), /refused the description/, "the refusal reaches the caller");
    assert.equal(diagnosticsChannel.hasSubscribers(TIER_RECORDER_CHANNEL), false, "and the recorder's channel holds no subscriber");
    assert.throws(() => new ProtectTierDelegate(motionless.host, motionless.derived), /needs a motion sensor/, "a camera without a motion sensor is refused");
    assert.equal(diagnosticsChannel.hasSubscribers(TIER_RECORDER_CHANNEL), false, "and the channel still holds none");

    buildDelegate();

    assert.equal(diagnosticsChannel.hasSubscribers(TIER_RECORDER_CHANNEL), true, "where a delegate built in full holds one, which makes each silence above the throw's");

    refused.abort.abort();
    motionless.abort.abort();
  });

  test("a problem reaches the camera's log on a later microtask at its level, and a snapshot with no source is written at debug", async () => {

    const { host, logEntries, tier } = buildDelegate();
    const uuid = host.accessory.UUID;

    tier.raiseProblem({ accessoryUUID: uuid, kind: "tier-stalled", level: "warning", sensorUUID: "sensor", sentence: "The invented tier stalled.", tierId: 0 });

    assert.equal(logCount(logEntries, "warn", "The invented tier stalled."), 0, "nothing is written in the turn the problem is raised");

    await settle();

    assert.equal(logCount(logEntries, "warn", "The invented tier stalled."), 1, "a warning is written at warn");

    tier.raiseProblem({ accessoryUUID: uuid, kind: "stream-failed", level: "error", sensorUUID: "sensor", sentence: "The invented stream failed.", tierId: 0 });
    tier.raiseProblem({ accessoryUUID: uuid, error: new TierSnapshotUnavailableError(), kind: "plugin-failure", level: "error",
      sentence: "The invented snapshot failed." });
    tier.raiseProblem({ accessoryUUID: "another-camera", kind: "store-full", level: "error", sensorUUID: "sensor", sentence: "Another camera's problem." });
    await settle();

    assert.equal(logCount(logEntries, "error", "The invented stream failed."), 1, "an error is written at error");
    assert.equal(logCount(logEntries, "debug", "The invented snapshot failed."), 1, "a snapshot with no source is written at debug");
    assert.equal(logCount(logEntries, "error", "The invented snapshot failed."), 0, "and at no other level");
    assert.equal(lines(logEntries, "error", "Another camera's problem.").length, 0, "another camera's problem is not this camera's");
  });
});

describe("the tier delegate's demands", () => {

  test("a demand opens the tier's livestream with Opus and writes each segment, a discontinuity ahead of the segment that carries the mark", async () => {

    const target = buildDelegate();
    const { feed, stream } = demandWithFeed(target, 1);
    const call = expectAt(target.host.livestreamCalls, 0, "the demand opened a livestream");

    assert.equal(call.channelProfile.channel.id, 1, "on the tier's channel");
    assert.equal(call.opts?.audio, "opus", "with Opus audio for a camera with a microphone and audio on");

    const init = { codec: "h265", data: Buffer.from("invented-init"), description: { tracks: [] }, type: "init" as const };
    const first = segment();
    const marked = segment(true);

    feed.push(init);
    feed.push(first);
    feed.push(marked);
    await settle();

    assert.deepEqual(stream.events.map((event) => event.kind), [ "write", "write", "discontinuity", "write" ], "the mark comes ahead of its segment");
    assert.deepEqual(stream.events.filter((event) => event.kind === "write").map(({ data }) => data), [ init.data, first.data, marked.data ],
      "each segment's bytes are written as they arrive");
  });

  test("a demand carries no audio where audio is off or the camera has no microphone", () => {

    const muted = buildDelegate({ features: [] });

    demandWithFeed(muted, 0);

    assert.equal(expectAt(muted.host.livestreamCalls, 0).opts?.audio, undefined, "audio off asks for no audio");

    const silent = buildDelegate();

    silent.host.ufp = { ...silent.host.ufp, featureFlags: { ...silent.host.ufp.featureFlags, hasMic: false } };
    demandWithFeed(silent, 0);

    assert.equal(expectAt(silent.host.livestreamCalls, 0).opts?.audio, undefined, "and so does a camera without a microphone");
  });

  test("a released demand disposes its livestream and writes nothing after its end", async () => {

    const target = buildDelegate();
    const { feed, stream } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();
    stream.release();

    assert.equal(feed.disposed, true, "the release disposes the livestream");

    feed.push(segment());
    await settle();

    assert.equal(stream.writesAfterRelease, 0, "nothing is written after the demand's end");
    assert.equal(stream.events.length, 1, "the segment before the release was written");
  });

  test("a livestream that ends in an error fails the tier with its reason, and the stack's release disposes it", async () => {

    const target = buildDelegate();
    const { feed, stream } = demandWithFeed(target, 0);

    feed.throwError(new Error("The invented livestream broke."));
    await settle();

    assert.equal(stream.failures.length, 1, "the tier is failed once");
    assert.match(expectAt(stream.failures, 0), /invented livestream broke/, "with the livestream's reason");
    assert.equal(stream.released, true, "the stack ends the failed demand");
    assert.equal(feed.disposed, true, "which disposes the livestream");
  });

  test("the stack's warning of a stream the delegate failed itself is written at debug, and a later one for the tier at its level", async () => {

    const target = buildDelegate();
    const { feed } = demandWithFeed(target, 0);
    const warning = { accessoryUUID: target.host.accessory.UUID, kind: "stream-failed", level: "warning", sensorUUID: "sensor",
      sentence: "The plugin failed the invented stream.", tierId: 0 } as const;

    feed.throwError(new Error("The invented livestream broke."));
    await settle();
    target.tier.raiseProblem(warning);
    await settle();

    assert.equal(logCount(target.logEntries, "error", "Camera livestream iteration terminated unexpectedly: The invented livestream broke."), 1,
      "the delegate tells the failure itself, above debug");
    assert.equal(logCount(target.logEntries, "warn", warning.sentence), 0, "the warning of the delegate's own failure is not written at warn");
    assert.equal(logCount(target.logEntries, "debug", warning.sentence), 1, "it is written at debug");

    target.tier.raiseProblem(warning);
    await settle();

    assert.equal(logCount(target.logEntries, "warn", warning.sentence), 1, "a later warning for the tier, which the delegate did not cause, is written at warn");
  });

  test("a warning that never came for a failed stream is owed no longer once the tier is asked for again", async () => {

    const target = buildDelegate();
    const { feed } = demandWithFeed(target, 0);

    feed.throwError(new Error("The invented livestream broke."));
    await settle();
    demandWithFeed(target, 0);
    target.tier.raiseProblem({ accessoryUUID: target.host.accessory.UUID, kind: "stream-failed", level: "warning", sensorUUID: "sensor",
      sentence: "The library refused the invented stream.", tierId: 0 });
    await settle();

    assert.equal(logCount(target.logEntries, "warn", "The library refused the invented stream."), 1, "the stack's own warning for the new stream is written at warn");
  });

  test("a livestream whose recovery gives up says so, and reboots a reachable camera under Device.SelfHealing alone", async () => {

    const healing = buildDelegate({ features: [ "Audio", "Device.SelfHealing" ] });
    const healed = demandWithFeed(healing, 0);

    healed.feed.throwError(new ProtectLivestreamUnavailableError("The invented livestream gave up.", { attempts: 10, phase: "recovering" }));
    await settle();

    assert.equal(logCount(healing.logEntries, "warn", "Camera livestream could not be recovered after repeated attempts."), 1, "the give-up is told at warn");
    assert.equal(logCount(healing.logEntries, "warn", "Rebooting the camera to recover its livestream"), 1, "and the reboot with it");
    assert.equal(healing.host.rebootCalls.length, 1, "the camera is rebooted once");
    assert.equal(healed.stream.failures.length, 1, "and the tier is failed");

    const plain = buildDelegate();

    demandWithFeed(plain, 0).feed.throwError(new ProtectLivestreamUnavailableError("The invented livestream gave up.", { attempts: 10, phase: "recovering" }));
    await settle();

    assert.equal(logCount(plain.logEntries, "warn", "Camera livestream could not be recovered after repeated attempts."), 1, "without the option the give-up is told");
    assert.equal(plain.host.rebootCalls.length, 0, "and the camera is not rebooted");
  });

  test("a shutdown disposes every running livestream, states the source away, releases the problems subscription, and repeats as a no-op", async () => {

    const target = buildDelegate();
    const first = demandWithFeed(target, 0);
    const second = demandWithFeed(target, 2);

    target.delegate.shutdown();
    await settle();

    assert.equal(first.feed.disposed && second.feed.disposed, true, "both livestreams are disposed");
    assert.deepEqual(target.control.sourceStates, [ "available", "away" ], "the source is stated away");
    assert.equal(target.tier.problemSubscribers(target.host.accessory.UUID), 0, "the problems subscription is released");

    target.delegate.shutdown();

    assert.deepEqual(target.control.sourceStates, [ "available", "away" ], "a repeat states nothing");
  });

  // A note arrives inside the controller's connection loop and its membership reconcile, where a throw would end the loop for every device.
  test("a fault from the stack as the source is stated is written once at error and leaves the note, and a shutdown through it still releases what the delegate holds",
    async () => {

      const target = buildDelegate();
      const { feed } = demandWithFeed(target, 0);

      target.control.updateSourceState = (): void => {

        throw new Error("An invented stack fault.");
      };

      assert.doesNotThrow(() => target.delegate.noteSourceChanged(), "the note returns");
      assert.deepEqual(target.logEntries.filter(({ level }) => level === "error").map((entry) => formatLogEntry(entry)),
        ["Unable to update the camera's state in HomeKit: An invented stack fault."], "the fault is written once at error, with its reason");

      target.delegate.shutdown();
      await settle();

      assert.equal(feed.disposed, true, "a shutdown through the fault still disposes the livestream");
      assert.equal(target.tier.problemSubscribers(target.host.accessory.UUID), 0, "and releases the problems subscription");
    });

  // The stack throws a TypeError for a word that is none of its source states, which the note catches as it catches any fault of the stack's.
  test("a source word the stack does not take is told once at error, with the stack's reason, and leaves the note", () => {

    const target = buildDelegate();
    const update = target.control.updateSourceState.bind(target.control);

    target.control.updateSourceState = (): void => update("offline" as unknown as CameraSourceState);

    assert.doesNotThrow(() => target.delegate.noteSourceChanged(), "the note returns");
    assert.deepEqual(target.logEntries.filter(({ level }) => level === "error").map((entry) => formatLogEntry(entry)),
      ["Unable to update the camera's state in HomeKit: The source state offline is none of 'available', 'recovering' and 'away'."],
      "the stack's refusal is written once at error, with its reason");
    assert.deepEqual(target.control.sourceStates, ["available"], "and the stack took no statement from it");
  });

  test("a demand raised again in the turn the previous one's release ran writes to the new stream alone", async () => {

    const target = buildDelegate();
    const first = demandWithFeed(target, 0);

    first.stream.release();

    const second = demandWithFeed(target, 0);

    second.feed.push(segment());
    await settle();

    assert.equal(first.feed.disposed, true, "the released demand's livestream is disposed");
    assert.equal(second.feed.disposed, false, "the new one's stands");
    assert.equal(second.stream.events.length, 1, "and the new stream takes the segment");
    assert.equal(first.stream.writesAfterRelease + first.stream.events.length, 0, "the released stream takes nothing");
  });

  // The stack fails a stream it refuses as it fails one the delegate fails: from the failure on it ignores what the delegate writes, and it ends the demand once the
  // sessions on the tier let it go, while the tier's livestream can still be draining a segment.
  test("a segment after the stack fails a stream reaches nothing, and the feed writes nothing once the failed demand ends", async () => {

    const target = buildDelegate();
    const { feed, stream } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(stream.events.length, 1, "the vacuity guard: the segment before the failure was written");

    stream.fail("The invented stream was refused.");
    feed.push(segment(true));
    await settle();

    assert.equal(stream.released, true, "the stack ended the failed demand");
    assert.equal(stream.events.length, 1, "the segment after the failure, and its mark, reached nothing");
    assert.equal(stream.writesAfterRelease, 0, "the feed wrote nothing once the failed demand ended");
    assert.equal(feed.disposed, true, "and the demand's end disposed the livestream");
  });

  // The stack releases a registration made after a demand ended on a later microtask, never inside the registering call.
  test("a start handed a stream whose demand has ended has its livestream disposed on a later microtask, and writes nothing", async () => {

    const target = buildDelegate();
    const ended = new TestTierStream(target.control.demand(0).tier);
    const feed = makeControllableLivestreamDouble();

    ended.release();
    target.host.livestreamSubscriptions.push(feed);
    target.delegate.tierDemandStarted(ended);

    assert.equal(feed.disposed, false, "nothing is released inside the start");

    feed.push(segment());
    await settle();

    assert.equal(feed.disposed, true, "the livestream registered after the demand's end is released on a later microtask");
    assert.equal(ended.events.length + ended.writesAfterRelease, 0, "and the feed writes nothing to the ended stream");
  });

  test("a tier's livestream is urgent while a view or a recording uses it, a view from away using every tier, and idle otherwise", () => {

    const target = buildDelegate();

    demandWithFeed(target, 0);
    demandWithFeed(target, 1);

    const urgency = (index: number): number | undefined => expectAt(target.host.livestreamCalls, index).opts?.urgency?.();

    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS ], "no consumer, both idle");

    target.control.startLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });

    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "a view at home uses its tier");

    target.control.endLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });
    target.control.startRecording({ streamId: 7, tierId: 0 });

    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS ], "a recording uses its tier");

    target.control.endRecording({ outcome: "ended", segments: 0, streamId: 7, tierId: 0 });
    target.control.startLiveView({ sessionIdentifier: "away-view", where: "away" });

    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "a view from away uses both");
  });
});

describe("the tier delegate's snapshots and keyframes", () => {

  test("the snapshot function answers through the camera's snapshot acquisition, and rejects with one error class while the source recovers", async () => {

    const target = buildDelegate();

    assert.deepEqual(await target.control.snapshot({ height: 360, width: 640 }), target.host.snapshotResult, "an available camera answers from its controller");

    target.nvr.client.connection.isHealthy = false;
    target.host.isReachable = false;
    target.delegate.noteSourceChanged();

    assert.equal(target.control.sourceStates.at(-1), "recovering", "the source recovers");

    await assert.rejects(target.control.snapshot({ height: 360, width: 640 }), TierSnapshotUnavailableError, "and the snapshot answers nothing");
  });

  test("the newest keyframe is fresh at its channel's frame rate, stale past the buffer's stale age, and empty where the stack holds none", () => {

    const { control, delegate } = buildDelegate();

    assert.deepEqual(delegate.latestKeyframe(), { kind: "empty" }, "no keyframe");

    control.keyframe = { age: 500, height: 720, movie: Buffer.from("invented-movie"), width: 1280 };

    assert.deepEqual(delegate.latestKeyframe(), { data: Buffer.from("invented-movie"), fps: 25, kind: "fresh" }, "the medium channel's frame rate");

    control.keyframe = { age: PROTECT_KEYFRAME_STALE_AGE + 1, height: 720, movie: Buffer.from("invented-movie"), width: 1280 };

    assert.deepEqual(delegate.latestKeyframe(), { kind: "stale" }, "past the stale age");
    assert.equal(delegate.keyframeSource, "newest keyframe", "and its label names the keyframe");
  });
});

describe("the tier delegate's recordings", () => {

  test("two recordings in flight light the status light once and darken it as the last ends", () => {

    const { control, delegate, host } = buildDelegate();

    host.hints.hksvRecordingIndicator = true;
    host.setStatusLed = async (value: boolean): Promise<boolean> => {

      host.setStatusLedCalls.push(value);
      host.statusLed = value;

      return true;
    };

    control.startRecording({ streamId: 1, tierId: 0 });
    control.startRecording({ streamId: 2, tierId: 0 });

    assert.deepEqual(host.setStatusLedCalls, [true], "the first recording lights the light, the second leaves it");
    assert.equal(delegate.isRecordingTransmitting, true, "a recording is in flight");

    control.endRecording({ outcome: "ended", segments: 2, streamId: 1, tierId: 0 });

    assert.deepEqual(host.setStatusLedCalls, [true], "the light stays while a recording is in flight");
    assert.equal(delegate.isRecordingTransmitting, true, "one still is");

    control.endRecording({ outcome: "ended", segments: 2, streamId: 2, tierId: 0 });

    assert.deepEqual(host.setStatusLedCalls, [ true, false ], "the last recording's end darkens it");
    assert.equal(delegate.isRecordingTransmitting, false, "and none is in flight");
  });

  test("a shutdown during a recording ends it with its event, which darkens the status light and writes no ended-early line", () => {

    const { control, delegate, host, logEntries } = buildDelegate();

    host.hints.hksvRecordingIndicator = true;
    control.startRecording({ streamId: 3, tierId: 0 });
    host.statusLed = true;
    delegate.shutdown();

    assert.deepEqual(host.setStatusLedCalls, [ true, false ], "the status light follows the recording through the shutdown");
    assert.equal(delegate.isRecordingTransmitting, false, "the count returns to zero");
    assert.equal(logCount(logEntries, "error", "ended early"), 0, "a recording a shutdown ended is not told as ending early");
  });

  test("a recording HomeKit finished with is told under the HKSV log option, its length the one HAP-NodeJS's recorder states", () => {

    const target = buildDelegate();

    target.host.hints.logHksv = true;
    target.control.startRecording({ streamId: 4, tierId: 0 });
    target.clock.advance(12000);
    publishRecordingEnded(target, { seconds: 83.6, streamId: 4 });
    target.control.endRecording({ outcome: "ended", segments: 3, streamId: 4, tierId: 0 });

    const { time, unit } = recordingLength(83.6);

    assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted a " + time + " " + unit + " recording to HomeKit."), 1, "the line tells the recorder's length");
    assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted"), 1, "and the controller's event that follows writes no second line");
  });

  test("the recorder's event for another camera writes nothing on this one", () => {

    const named = buildDelegate();
    const other = buildDelegate();

    named.host.hints.logHksv = true;
    other.host.hints.logHksv = true;
    publishRecordingEnded(named);

    assert.equal(logCount(named.logEntries, "info", "HKSV: transmitted"), 1, "the camera the event names tells it");
    assert.equal(logCount(other.logEntries, "info", "HKSV: transmitted"), 0, "and another camera on the stack tells nothing");
  });

  test("the recorder's event of another outcome, of no segment or without a length writes nothing", () => {

    const target = buildDelegate();
    const cases: { fields: Readonly<Record<string, unknown>>; label: string }[] = [

      { fields: { outcome: "cancelled" }, label: "a cancelled recording" },
      { fields: { outcome: "failed" }, label: "a recording that failed" },
      { fields: { outcome: "gap" }, label: "a recording whose video stopped" },
      { fields: { segments: 0 }, label: "a recording that carried no segment" },
      { fields: { seconds: undefined }, label: "an event without a length" },
      { fields: { seconds: Number.NaN }, label: "an event whose length is NaN" }
    ];

    target.host.hints.logHksv = true;

    for(const { fields, label } of cases) {

      publishRecordingEnded(target, fields);

      assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted"), 0, label + " is not told");
    }

    publishRecordingEnded(target);

    assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted"), 1, "and the event as it stands is told, which makes each silence above its field's own");
  });

  // Node raises a subscriber's throw as an uncaught exception on a later tick, never out of the publish, which is why the row listens for one across a turn.
  test("a message whose read throws is caught inside the listener, which writes one debug line and raises no uncaught exception", async () => {

    const target = buildDelegate();
    const hostile = {

      get kind(): string {

        throw new Error("An invented hostile read.");
      }
    };
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => void uncaught.push(error);

    target.host.hints.logHksv = true;
    process.once("uncaughtException", onUncaught);
    publishRecordingEnded(target, hostile);
    await settle();
    process.removeListener("uncaughtException", onUncaught);

    assert.deepEqual(uncaught, [], "no throw leaves the listener");
    assert.deepEqual(lines(target.logEntries, "debug", "An invented hostile read"), ["Unable to read a message from HAP-NodeJS's recorder: An invented hostile read."],
      "the fault is written once at debug, with its message");
    assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted"), 0, "and nothing is told");
  });

  test("after a shutdown the recorder's event writes nothing and the recorder's channel holds no subscriber", () => {

    const target = buildDelegate();

    target.host.hints.logHksv = true;

    assert.equal(diagnosticsChannel.hasSubscribers(TIER_RECORDER_CHANNEL), true, "the delegate subscribes to the recorder's channel as it is built");

    target.delegate.shutdown();
    publishRecordingEnded(target);

    assert.equal(logCount(target.logEntries, "info", "HKSV: transmitted"), 0, "an event after the shutdown writes nothing");
    assert.equal(diagnosticsChannel.hasSubscribers(TIER_RECORDER_CHANNEL), false, "and the channel holds no subscriber");
  });

  test("a recording that ended early is told at error with its outcome's reason, and its telemetry suffix under the telemetry option", () => {

    const plain = buildDelegate();
    const expected = { cancelled: DELEGATE_LINES.recordingNotAllowed, failed: TIER_LINES.endedFailed, gap: TIER_LINES.endedGap } as const;

    for(const [ outcome, reason ] of Object.entries(expected) as [keyof typeof expected, string][]) {

      plain.control.startRecording({ streamId: 6, tierId: 0 });

      // HomeKit's recording switch reads off as the stack cancels a recording the Home app stopped.
      if(outcome === "cancelled") {

        switchRecording(plain.control, false);
      }

      plain.control.endRecording({ outcome, segments: 1, streamId: 6, tierId: 0 });

      assert.equal(logCount(plain.logEntries, "error", "HKSV recording event ended early: " + reason), 1, outcome + " names its reason");
    }

    assert.equal(logCount(plain.logEntries, "error", "(stream:"), 0, "no telemetry suffix without the option");

    const telemetry = buildDelegate({ features: [ "Audio", "Debug.Video.HKSV.Telemetry" ] });

    telemetry.control.startRecording({ streamId: 9, tierId: 0 });
    telemetry.clock.advance(1500);
    telemetry.control.endRecording({ outcome: "gap", segments: 4, streamId: 9, tierId: 0 });

    assert.equal(logCount(telemetry.logEntries, "error", "HKSV recording event ended early: " + TIER_LINES.endedGap + " (stream: 9, duration: 1.500s, segments: 4)"),
      1, "the suffix carries the stream, the duration and the segment count");
  });

  test("a recording the stack cancels while HomeKit still allows the camera to record is silent, as at a Homebridge shutdown", () => {

    const target = buildDelegate();

    switchRecording(target.control, true);
    target.control.startRecording({ streamId: 12, tierId: 0 });
    target.control.endRecording({ outcome: "cancelled", segments: 2, streamId: 12, tierId: 0 });

    assert.equal(logCount(target.logEntries, "error", "ended early"), 0, "a cancelled recording is not the Home app's while recording is still allowed");
  });

  test("a recording that ended early is silent while the source is away or the controller is not running", () => {

    const target = buildDelegate();

    target.host.isOnline = false;
    target.delegate.noteSourceChanged();
    target.control.startRecording({ streamId: 10, tierId: 0 });
    target.control.endRecording({ outcome: "gap", segments: 1, streamId: 10, tierId: 0 });

    assert.equal(logCount(target.logEntries, "error", "ended early"), 0, "an away source ends a recording in silence");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();
    target.nvr.phase = "rebooting";
    target.control.startRecording({ streamId: 11, tierId: 0 });
    target.control.endRecording({ outcome: "failed", segments: 1, streamId: 11, tierId: 0 });

    assert.equal(logCount(target.logEntries, "error", "ended early"), 0, "and so does a controller that is not running");
  });

  test("the acknowledgment is written once each time recording turns on, as the recorded stream delivers after it turns on or as it turns on while delivering",
    async () => {

      const target = buildDelegate();
      const acknowledgment = "HKSV: High [HEVC], recording 1920x1080@30fps at 4 Mbps.";

      switchRecording(target.control, false);
      switchRecording(target.control, true);

      assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 0, "nothing is acknowledged before the recorded stream delivers");

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      feed.push(segment());
      await settle();

      assert.deepEqual(lines(target.logEntries, "info", "HKSV: High"), [acknowledgment], "the recorded stream's first segment acknowledges it once");

      switchRecording(target.control, false);
      switchRecording(target.control, true);

      assert.equal(logCount(target.logEntries, "info", acknowledgment), 2, "recording turning on while the stream delivers acknowledges it at once");

      feed.push(segment());
      await settle();

      assert.equal(logCount(target.logEntries, "info", acknowledgment), 2, "and a later segment writes nothing more");
    });

  test("a selection recording Medium names the channel named Medium in the acknowledgment", async () => {

    const target = buildDelegate({ selection: { alwaysOn: [], available: [ "HIGH", "MEDIUM", "LOW" ], recorded: "MEDIUM" } });

    switchRecording(target.control, false);
    switchRecording(target.control, true);

    const { feed } = demandWithFeed(target, 1);

    feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), ["HKSV: Medium [HEVC], recording 1280x720@25fps at 1.5 Mbps."],
      "the recorded stream's first segment acknowledges recording from Medium");
  });

  test("a first change that finds recording off writes no line, and recording turning off writes the disable line and clears Motion Detected", () => {

    const target = buildDelegate();
    const motion = target.host.accessory.getService(target.tier.hap.Service.MotionSensor);

    switchRecording(target.control, false);

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingDisabled), 0, "the first change, finding recording off, is silent");

    switchRecording(target.control, true);
    motion?.updateCharacteristic(target.tier.hap.Characteristic.MotionDetected, true);
    switchRecording(target.control, false);

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingDisabled), 1, "recording turning off writes the disable line");
    assert.equal(motion?.getCharacteristic(target.tier.hap.Characteristic.MotionDetected).value, false, "and clears Motion Detected");

    switchRecording(target.control, false);

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingDisabled), 1, "a reading that stays off writes nothing more");
  });

  test("a restore that reads recording on owes the acknowledgment, written as the recorded stream delivers its first segment", async () => {

    const target = buildDelegate();

    restoreOperatingMode(target.control, { eventSnapshotsActive: true, homeKitCameraActive: true, periodicSnapshotsActive: true, recordingActive: true,
      recordingAudioActive: true });

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 0, "the restore writes nothing itself");

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", "HKSV: High"), ["HKSV: High [HEVC], recording 1920x1080@30fps at 4 Mbps."],
      "the recorded stream's first segment acknowledges it once");
  });

  test("recording turned on by a write, as the first change the delegate hears and with the recorded stream already delivering, acknowledges at once", async () => {

    const target = buildDelegate();
    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 0, "nothing is acknowledged before recording turns on");

    target.control.recordingAllowed = true;
    target.control.changeOperatingMode({ field: "recordingActive", reason: "write", value: true });

    assert.deepEqual(lines(target.logEntries, "info", "HKSV: High"), ["HKSV: High [HEVC], recording 1920x1080@30fps at 4 Mbps."], "the write acknowledges it at once");

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 1, "and a later segment writes nothing more");
  });

  test("recording turned off by a write after a restore writes the disable line and clears Motion Detected", () => {

    const target = buildDelegate();
    const motion = target.host.accessory.getService(target.tier.hap.Service.MotionSensor);

    restoreOperatingMode(target.control, { homeKitCameraActive: true, recordingActive: true });
    motion?.updateCharacteristic(target.tier.hap.Characteristic.MotionDetected, true);
    target.control.recordingAllowed = false;
    target.control.changeOperatingMode({ field: "recordingActive", reason: "write", value: false });

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingDisabled), 1, "HomeKit's write writes the disable line");
    assert.equal(motion?.getCharacteristic(target.tier.hap.Characteristic.MotionDetected).value, false, "and clears Motion Detected");
  });

  test("the deferral pair is written at warn as the camera goes away and its recorded stream next delivers, and at debug for a disruption the controller expected",
    async () => {

      const organic = buildDelegate();

      switchRecording(organic.control, true);
      organic.host.isOnline = false;
      organic.delegate.noteSourceChanged();
      organic.delegate.noteSourceChanged();

      assert.equal(logCount(organic.logEntries, "warn", DELEGATE_LINES.recordingDeferred), 1, "a camera going away defers recording once");

      organic.host.isOnline = true;
      organic.delegate.noteSourceChanged();

      const { feed } = demandWithFeed(organic, 0);

      feed.push(segment());
      await settle();

      assert.equal(logCount(organic.logEntries, "warn", DELEGATE_LINES.recordingResumed), 1, "the recorded stream's next delivery starts it");

      const expected = buildDelegate();

      switchRecording(expected.control, true);
      expected.nvr.phase = "rebooting";
      expected.nvr.client.connection.isRebooting = true;
      expected.delegate.noteSourceChanged();

      assert.equal(logCount(expected.logEntries, "debug", DELEGATE_LINES.recordingDeferred), 1, "an expected disruption defers at debug");

      expected.nvr.phase = "running";
      expected.nvr.client.connection.isRebooting = false;
      expected.delegate.noteSourceChanged();

      const resumed = demandWithFeed(expected, 0);

      resumed.feed.push(segment());
      await settle();

      assert.equal(logCount(expected.logEntries, "debug", DELEGATE_LINES.recordingResumed), 1, "and starts at debug");
      assert.equal(logCount(expected.logEntries, "warn", "HomeKit Secure Video event recording"), 0, "with nothing at warn");
    });

  test("no deferral is written for a codec leaving HEVC, a recovering blip, a shutdown, or recording switched off", () => {

    // Each case but the last turns recording on first, which a deferral needs, and defers nothing for its own reason alone.
    const codec = buildDelegate();

    switchRecording(codec.control, true);
    codec.host.ufp = { ...codec.host.ufp, videoCodec: "h264" };
    codec.delegate.noteSourceChanged();

    const blip = buildDelegate();

    switchRecording(blip.control, true);
    blip.nvr.client.connection.isHealthy = false;
    blip.delegate.noteSourceChanged();

    const stopped = buildDelegate();

    switchRecording(stopped.control, true);
    stopped.delegate.shutdown();

    const off = buildDelegate();

    switchRecording(off.control, true);
    switchRecording(off.control, false);
    off.host.isOnline = false;
    off.delegate.noteSourceChanged();

    // A camera whose recording was never turned on, as HomeKit reads a camera until a restore or a write turns it on.
    const never = buildDelegate();

    never.host.isOnline = false;
    never.delegate.noteSourceChanged();

    for(const [ label, target ] of [ [ "the codec", codec ], [ "a recovering blip", blip ], [ "a shutdown", stopped ], [ "recording off", off ],
      [ "recording never turned on", never ] ] as const) {

      assert.equal(logCount(target.logEntries, "warn", "deferred") + logCount(target.logEntries, "debug", "deferred"), 0, label + " defers nothing");
    }

    assert.deepEqual(codec.control.sourceStates, [ "available", "away" ], "the codec takes the camera away");
    assert.deepEqual(blip.control.sourceStates, [ "available", "recovering" ], "the blip is stated as recovering");
  });

  test("with the recording status light option off, a recording's start and its end leave the status light alone", () => {

    const { control, host } = buildDelegate();

    control.startRecording({ streamId: 12, tierId: 0 });

    assert.deepEqual(host.setStatusLedCalls, [], "a recording's start lights nothing with the light off");

    host.statusLed = true;
    control.endRecording({ outcome: "ended", segments: 2, streamId: 12, tierId: 0 });

    assert.deepEqual(host.setStatusLedCalls, [], "and its end darkens nothing with the light on");
  });

  test("a recording HomeKit finished with is not told with the HKSV log option off, nor with the camera's recording switch off", () => {

    const quiet = buildDelegate();

    quiet.control.startRecording({ streamId: 13, tierId: 0 });
    publishRecordingEnded(quiet, { streamId: 13 });
    quiet.control.endRecording({ outcome: "ended", segments: 3, streamId: 13, tierId: 0 });

    assert.equal(logCount(quiet.logEntries, "info", "HKSV: transmitted"), 0, "the log option off tells nothing");

    const switchedOff = buildDelegate();

    switchedOff.host.hints.logHksv = true;
    switchedOff.host.accessory.context.hksvRecordingDisabled = true;
    switchedOff.control.startRecording({ streamId: 14, tierId: 0 });
    publishRecordingEnded(switchedOff, { streamId: 14 });
    switchedOff.control.endRecording({ outcome: "ended", segments: 3, streamId: 14, tierId: 0 });

    assert.equal(logCount(switchedOff.logEntries, "info", "HKSV: transmitted"), 0, "and neither does the camera's recording switch off");
  });

  test("recording turned off while the camera is away closes the deferral, and the camera's return and its recorded stream's delivery write no started line",
    async () => {

      const target = buildDelegate();

      switchRecording(target.control, true);
      target.host.isOnline = false;
      target.delegate.noteSourceChanged();

      assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingDeferred), 1, "the camera going away defers recording");

      switchRecording(target.control, false);
      target.host.isOnline = true;
      target.delegate.noteSourceChanged();

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();

      assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingResumed) + logCount(target.logEntries, "debug", DELEGATE_LINES.recordingResumed), 0,
        "nothing waits to record, so nothing is said to start");
    });

  test("a later demand on the recorded tier after the acknowledgment acknowledges nothing more", async () => {

    const target = buildDelegate();

    switchRecording(target.control, true);

    const first = demandWithFeed(target, 0);

    first.feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 1, "the recorded stream's first segment acknowledges recording");

    first.stream.release();

    const second = demandWithFeed(target, 0);

    second.feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 1, "and the next demand's first segment acknowledges nothing more");
  });

  test("a first segment on an unrecorded tier acknowledges nothing, and the recorded tier's first segment still does", async () => {

    const target = buildDelegate();

    switchRecording(target.control, true);
    demandWithFeed(target, 1).feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 0, "an unrecorded tier's delivery acknowledges nothing");

    demandWithFeed(target, 0).feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", "HKSV: High"), 1, "and the recorded tier's acknowledges recording once");
  });

  // The stack asks the recording options whether to record before it answers a hub's open, and a recording they decline is refused with no event at all.
  test("a recording the camera's recording switch declines starts nothing, and one it allows starts", () => {

    const declined = buildDelegate();

    declined.host.hints.hksvRecordingIndicator = true;
    declined.host.accessory.context.hksvRecordingDisabled = true;
    declined.control.startRecording({ streamId: 15, tierId: 0 });

    assert.equal(declined.delegate.isRecordingTransmitting, false, "a declined recording is not in flight");
    assert.deepEqual(declined.host.setStatusLedCalls, [], "and lights nothing");

    const allowed = buildDelegate();

    allowed.host.hints.hksvRecordingIndicator = true;
    allowed.control.startRecording({ streamId: 16, tierId: 0 });

    assert.equal(allowed.delegate.isRecordingTransmitting, true, "a recording the switch allows is in flight");
    assert.deepEqual(allowed.host.setStatusLedCalls, [true], "and lights the status light");
  });
});

describe("the tier delegate's notes and switches", () => {

  test("a codec leaving HEVC is told once, by the parent camera, and never by its package camera", () => {

    const parent = buildDelegate();

    parent.host.ufp = { ...parent.host.ufp, videoCodec: "h264" };
    parent.host.videoCodecName = "H.264";
    parent.delegate.noteSourceChanged();
    parent.delegate.noteSourceChanged();

    assert.deepEqual(lines(parent.logEntries, "warn", "video codec"), [TIER_LINES.codecLeft.replace("%s", "H.264") + " " + TIER_LINES.codecUnavailable],
      "the warning is written once, naming the codec");

    const pkg = buildDelegate({ isPackage: true });

    pkg.host.ufp = { ...pkg.host.ufp, videoCodec: "h264" };
    pkg.delegate.noteSourceChanged();

    assert.equal(logCount(pkg.logEntries, "warn", "video codec"), 0, "the package camera leaves the warning to its parent");
    assert.equal(pkg.control.sourceStates.at(-1), "away", "and is stated away all the same");
  });

  test("a note on a camera whose record has gone states it away without throwing or telling a codec", () => {

    const target = buildDelegate();

    Object.defineProperty(target.host, "videoCodec", { get: (): null => null });
    target.host.isOnline = false;

    assert.doesNotThrow(() => target.delegate.noteSourceChanged(), "the note reads nothing that throws");
    assert.equal(target.control.sourceStates.at(-1), "away", "the source is away");
    assert.equal(logCount(target.logEntries, "warn", "video codec"), 0, "and no codec is told");
  });

  test("a write of the status light or night vision reaches the camera, and a change of any other reason does not", () => {

    const { control, host } = buildDelegate();

    control.changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
    control.changeOperatingMode({ field: "nightVision", reason: "write", value: true });
    control.changeOperatingMode({ field: "operatingModeIndicator", reason: "update", value: true });
    control.changeOperatingMode({ field: "eventSnapshotsActive", reason: "write", value: true });

    assert.deepEqual(host.operatingModeWrites, [ { field: "operatingModeIndicator", value: false }, { field: "nightVision", value: true } ],
      "only HomeKit's writes of the status light and night vision reach the camera");
  });

  test("a camera unadopted with its record present and recording on is stated away and writes no deferral line, where the same camera disconnected writes it",
    () => {

      const unadopted = buildDelegate();

      switchRecording(unadopted.control, true);
      unadopted.host.isAdopted = false;
      unadopted.delegate.noteSourceChanged();

      assert.equal(unadopted.control.sourceStates.at(-1), "away", "a camera this controller no longer adopts is stated away");
      assert.equal(logCount(unadopted.logEntries, "warn", "deferred") + logCount(unadopted.logEntries, "debug", "deferred"), 0, "with no deferral line");

      const disconnected = buildDelegate();

      switchRecording(disconnected.control, true);
      disconnected.host.isOnline = false;
      disconnected.delegate.noteSourceChanged();

      assert.equal(disconnected.control.sourceStates.at(-1), "away", "a disconnected camera is stated away");
      assert.equal(logCount(disconnected.logEntries, "warn", DELEGATE_LINES.recordingDeferred), 1, "and defers recording at warn");
    });

  test("a reset change and a restore change of the status light and of night vision each ask the camera to put its own state back once", () => {

    for(const reason of [ "reset", "restore" ] as const) {

      const { control, host } = buildDelegate();

      control.changeOperatingMode({ field: "operatingModeIndicator", reason, value: true });
      control.changeOperatingMode({ field: "nightVision", reason, value: false });

      assert.deepEqual(host.operatingModePutBacks, [ "operatingModeIndicator", "nightVision" ], "a " + reason + " asks for each setting's put-back once");
      assert.deepEqual(host.operatingModeWrites, [], "and commands nothing");
    }
  });

  test("a reset or a restore change of any other field, and a change of reason update, ask for no put-back", () => {

    const { control, host } = buildDelegate();

    for(const reason of [ "reset", "restore" ] as const) {

      for(const field of RESTORE_ORDER.filter((candidate) => (candidate !== "nightVision") && (candidate !== "operatingModeIndicator"))) {

        control.changeOperatingMode({ field, reason, value: true });
      }
    }

    control.changeOperatingMode({ field: "operatingModeIndicator", reason: "update", value: false });
    control.changeOperatingMode({ field: "nightVision", reason: "update", value: true });

    assert.deepEqual(host.operatingModePutBacks, [], "no other field's reset or restore, and no update, asks for one");
  });

  test("a reset that finds recording on writes the disable line once, clears Motion Detected, and asks for the status light's and night vision's put-backs", () => {

    const target = buildDelegate();
    const motion = target.host.accessory.getService(target.tier.hap.Service.MotionSensor);

    switchRecording(target.control, true);
    motion?.updateCharacteristic(target.tier.hap.Characteristic.MotionDetected, true);
    resetOperatingMode(target.control);

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingDisabled), 1, "the reset writes the disable line once");
    assert.equal(motion?.getCharacteristic(target.tier.hap.Characteristic.MotionDetected).value, false, "and clears Motion Detected");
    assert.deepEqual(target.host.operatingModePutBacks, [ "operatingModeIndicator", "nightVision" ], "and asks for the status light's and night vision's put-backs");
  });

  test("a reset heard after the delegate's shutdown asks for no put-back", () => {

    const target = buildDelegate();

    target.delegate.shutdown();
    resetOperatingMode(target.control);

    assert.deepEqual(target.host.operatingModePutBacks, [], "a reset after the shutdown puts nothing back");
  });

  test("a package camera's view lights its flashlight in the dark and leaves it alone in the light", () => {

    for(const isDark of [ true, false ]) {

      const pkg = buildDelegate({ isDark, isPackage: true });

      pkg.control.startLiveView({ sessionIdentifier: "package-view", tierId: 0, where: "home" });

      assert.deepEqual(pkg.host.driveFlashlightCalls, isDark ? [true] : [], isDark ? "a dark scene lights the flashlight" : "a lit scene leaves it alone");
    }
  });

  test("live views write their lines, the audio line for a camera without sound, and drive a package camera's flashlight", () => {

    const muted = buildDelegate({ features: [] });

    muted.control.startLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });
    muted.control.startLiveView({ sessionIdentifier: "away-view", where: "away" });
    muted.control.endLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });

    assert.deepEqual(muted.logEntries.filter(({ level }) => level === "info").map((entry) => formatLogEntry(entry)), [ DELEGATE_LINES.audioDisabled,
      "Streaming Medium [HEVC], 1.5 Mbps.", DELEGATE_LINES.audioDisabled, "Streaming remotely [HEVC]: High, 4 Mbps; Medium, 1.5 Mbps; Low, 300 kbps.",
      DELEGATE_LINES.streamingStopped ], "each view's lines, in order, a view from away naming every tier it is sent in the stack's rank order");

    const pkg = buildDelegate({ isDark: true, isPackage: true });
    const flashlight = pkg.host.accessory.getServiceById(pkg.tier.hap.Service.Lightbulb, ProtectReservedNames.LIGHTBULB_PACKAGE_FLASHLIGHT);

    // The double records the drive, and the light turns on as the camera's own set body turns it on.
    pkg.host.driveFlashlight = (on: boolean): void => {

      pkg.host.driveFlashlightCalls.push(on);
      flashlight?.updateCharacteristic(pkg.tier.hap.Characteristic.On, on);
    };

    pkg.control.startLiveView({ sessionIdentifier: "package-view", tierId: 0, where: "home" });
    pkg.control.startLiveView({ sessionIdentifier: "second-view", tierId: 0, where: "home" });

    assert.equal(logCount(pkg.logEntries, "info", DELEGATE_LINES.audioDisabled), 0, "a camera with sound writes no audio line");
    assert.deepEqual(pkg.host.driveFlashlightCalls, [true], "the first view lights the dark package camera's flashlight");

    pkg.control.endLiveView({ sessionIdentifier: "second-view", tierId: 0, where: "home" });
    pkg.control.endLiveView({ sessionIdentifier: "package-view", tierId: 0, where: "home" });

    assert.deepEqual(pkg.host.driveFlashlightCalls, [ true, false ], "and the view that lit it darkens it");
  });
});

/* The stack takes a camera out of service where its source is stated away or its accessory is unpublished, and inside that call it ends each recording with the
 * outcome cancelled, ends each live view, and lets each tier's demand end. Each row here reads what the delegate makes of those ends. A case that holds a recording
 * open while recording reads off holds a state only the stand-in reaches, since HAP-NodeJS refuses a recording while recording is off and ends an open one as
 * recording turns off. The away rows keep such a case because it alone shows the delegate stating its source ahead of the stack's call, and the unpublish row keeps
 * one for the line a recording HomeKit stopped allowing writes.
 */
describe("the tier delegate as the camera leaves service", () => {

  /* The delegate reads the source it stated before the stack's end arrives. With recording on, as HomeKit reads it while a recording runs, HomeKit still allowing
   * the camera to record keeps the line out too, and with it off the source the note stated keeps it out alone.
   */
  test("a camera stated away during a recording has it ended inside the note, which darkens the status light and writes no ended-early line, with recording on " +
    "or off", () => {

    for(const recording of [ true, false ]) {

      const target = buildDelegate();
      const label = recording ? "with recording on" : "with recording off";

      target.host.hints.hksvRecordingIndicator = true;
      switchRecording(target.control, recording);
      target.control.startRecording({ streamId: 21, tierId: 0 });
      target.host.statusLed = true;
      target.host.isOnline = false;
      target.delegate.noteSourceChanged();

      assert.equal(target.delegate.isRecordingTransmitting, false, label + ": the note ended the recording");
      assert.deepEqual(target.host.setStatusLedCalls, [ true, false ], label + ": which darkened the status light");
      assert.equal(logCount(target.logEntries, "error", "ended early"), 0, label + ": and wrote no ended-early line");
    }
  });

  test("a codec leaving HEVC during a recording ends it inside the note, which writes the codec lines and no ended-early line, with recording on or off", () => {

    for(const recording of [ true, false ]) {

      const target = buildDelegate();
      const label = recording ? "with recording on" : "with recording off";

      switchRecording(target.control, recording);
      target.control.startRecording({ streamId: 22, tierId: 0 });
      target.host.ufp = { ...target.host.ufp, videoCodec: "h264" };
      target.host.videoCodecName = "H.264";
      target.delegate.noteSourceChanged();

      assert.equal(target.delegate.isRecordingTransmitting, false, label + ": the note ended the recording");
      assert.deepEqual(lines(target.logEntries, "warn", "video codec"), [TIER_LINES.codecLeft.replace("%s", "H.264") + " " + TIER_LINES.codecUnavailable],
        label + ": the codec lines are written once");
      assert.equal(logCount(target.logEntries, "error", "ended early"), 0, label + ": with no ended-early line");
    }
  });

  test("a camera stated away during live views ends each inside the note, writing each one's stopped line, idling every tier and darkening the flashlight a view " +
    "lit", () => {

    const target = buildDelegate({ isDark: true, isPackage: true });
    const flashlight = target.host.accessory.getServiceById(target.tier.hap.Service.Lightbulb, ProtectReservedNames.LIGHTBULB_PACKAGE_FLASHLIGHT);

    // The double records the drive, and the light turns on and off as the camera's own set body turns it.
    target.host.driveFlashlight = (on: boolean): void => {

      target.host.driveFlashlightCalls.push(on);
      flashlight?.updateCharacteristic(target.tier.hap.Characteristic.On, on);
    };

    const streams = [ demandWithFeed(target, 0).stream, demandWithFeed(target, 1).stream ];
    const urgencies = (): (number | undefined)[] => target.host.livestreamCalls.map(({ opts }) => opts?.urgency?.());

    target.control.startLiveView({ sessionIdentifier: "home-view", tierId: 0, where: "home" });
    target.control.startLiveView({ sessionIdentifier: "away-view", where: "away" });

    assert.deepEqual(target.host.driveFlashlightCalls, [true], "the vacuity guard: the first view lit the flashlight");
    assert.deepEqual(urgencies(), [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "and the views use each tier demanded");

    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.streamingStopped), 2, "each view's stopped line is written");
    assert.deepEqual(urgencies(), [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS ], "every tier reads idle again");
    assert.deepEqual(target.host.driveFlashlightCalls, [ true, false ], "the view that lit the flashlight darkened it");
    assert.deepEqual(streams.map(({ released }) => released), [ true, true ], "and each demand ended");
  });

  /* Homebridge unpublishes every accessory ahead of telling a plugin of its shutdown, and the stack cancels a recording in flight there while the source the delegate
   * stated still reads available. A recording HomeKit still allows was not stopped from the Home app, and one HomeKit stopped allowing was.
   */
  test("an unpublish during a recording with recording on writes no ended-early line, and one after recording was turned off writes it once", () => {

    const allowed = buildDelegate();

    switchRecording(allowed.control, true);
    allowed.control.startRecording({ streamId: 23, tierId: 0 });
    allowed.control.unpublish();

    assert.equal(allowed.delegate.isRecordingTransmitting, false, "the unpublish ended the recording");
    assert.deepEqual(allowed.control.sourceStates, ["available"], "stating nothing of the source");
    assert.equal(logCount(allowed.logEntries, "error", "ended early"), 0, "and a recording HomeKit still allows writes no ended-early line");

    const stopped = buildDelegate();

    switchRecording(stopped.control, true);
    stopped.control.startRecording({ streamId: 24, tierId: 0 });
    switchRecording(stopped.control, false);
    stopped.control.unpublish();

    assert.deepEqual(lines(stopped.logEntries, "error", "ended early"), ["HKSV recording event ended early: " + DELEGATE_LINES.recordingNotAllowed],
      "one HomeKit stopped allowing writes the line once");
  });
});

describe("the tier delegate's talkback", () => {

  // The member is declared on every delegate and reads undefined where it was never set: whether it stands is read by its type, never by its presence.
  test("with two-way audio on, the delegate carries talkbackStarted and the stack would publish a Speaker, and with it off, neither", () => {

    const on = buildDelegate({ twoWay: "relayed" });
    const off = buildDelegate();

    assert.equal(typeof on.delegate.talkbackStarted, "function", "a camera with two-way audio on carries the talkback start");
    assert.equal(on.control.publishesSpeaker, true, "and the stack would publish its Speaker");
    assert.equal(typeof off.delegate.talkbackStarted, "undefined", "a camera with it off carries none");
    assert.equal(off.control.publishesSpeaker, false, "and the stack would publish no Speaker");
  });

  test("a package camera's talker with two-way audio on, and a talker on a camera with the direct option on, each open an Opus session", async () => {

    const cases: { label: string; options: Parameters<typeof buildDelegate>[0] }[] = [ { label: "the package camera", options: { isPackage: true, twoWay: "relayed" } },
      { label: "the camera with the direct option on", options: { features: [ "Audio", "Audio.TwoWay.Direct" ], twoWay: "direct" } } ];

    for(const { label, options } of cases) {

      const target = buildDelegate(options);
      const talker = target.control.talk();

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      await settle();

      assert.ok(talker.sink, label + " takes its talker");
      assert.equal(expectAt(target.host.talkbackFactory.connectCalls, 0, label + "'s talkback connect").audio, "opus", label + " opens an Opus session");
    }
  });

  test("two talkers open two sessions, each under its own signal on its own socket, and one talker's end ends its own session alone", async () => {

    const target = buildDelegate({ twoWay: "relayed" });
    const first = target.control.talk();

    target.control.talk();
    await settle();

    const [ firstCall, secondCall ] = target.host.talkbackFactory.connectCalls;

    assert.ok(firstCall && secondCall && (target.host.talkbackFactory.connectCalls.length === 2), "two talkers open two sessions");
    assert.notEqual(firstCall.signal, secondCall.signal, "each under its own signal");

    const [ firstSocket, secondSocket ] = await Promise.all([ firstCall.socket, secondCall.socket ]);

    assert.notEqual(firstSocket, secondSocket, "each on its own socket");

    first.release();
    await settle();

    assert.deepEqual([ firstCall.signal?.aborted, secondCall.signal?.aborted ], [ true, false ], "the first talker's end aborts its own signal alone");
    assert.deepEqual([ firstSocket.closeRequested, secondSocket.closeRequested ], [ true, false ], "and closes its own session alone");
  });

  test("a shutdown aborts every talker's session and closes each socket", async () => {

    const target = buildDelegate({ twoWay: "relayed" });

    target.control.talk();
    target.control.talk();
    await settle();

    const calls = target.host.talkbackFactory.connectCalls;
    const sockets = await Promise.all(calls.map(({ socket }) => socket));

    assert.equal(calls.length, 2, "the vacuity guard: two talkers opened two sessions");

    target.delegate.shutdown();
    await settle();

    assert.deepEqual(calls.map(({ signal }) => signal?.aborted), [ true, true ], "the shutdown aborts both talkers' signals");
    assert.deepEqual(sockets.map(({ closeRequested }) => closeRequested), [ true, true ], "and closes both sockets");
  });

  // The stack starts a talker at its first packet and writes that packet to the sink it is answered, before the talker's session can have opened.
  test("a talker's first packet, written as the stack starts the talker, is dropped while its session opens, and a packet after the open is sent", async () => {

    const target = buildDelegate({ twoWay: "relayed" });
    const talker = target.control.talk(talkbackPacket({ payload: Buffer.from([ 0x78, 0x01 ]), timestamp: 0 }));

    await settle();

    const socket = await expectAt(target.host.talkbackFactory.connectCalls, 0, "the talker opened a session").socket;

    talker.write(talkbackPacket({ payload: Buffer.from([ 0x78, 0x02 ]), timestamp: 960 }));
    await settle();

    assert.deepEqual(socket.sent.map((chunk) => Buffer.from(chunk).toString("hex")), ["7802"], "only the packet after the open reached the camera");
  });

  test("a talker the stack starts after the shutdown is declined, and opens nothing", async () => {

    const target = buildDelegate({ twoWay: "relayed" });

    target.delegate.shutdown();

    const talker = target.control.talk();

    await settle();

    assert.equal(talker.released, true, "the talker is declined, which releases it");
    assert.equal(talker.sink, null, "with no sink to write to");
    assert.equal(target.host.talkbackFactory.connectCalls.length, 0, "and no session is opened");
  });
});

describe("the tier delegate on HAP-NodeJS's own multi-tier camera stack", () => {

  // The descriptions the real controller takes: three channels of distinct sizes, two, three of one size, and a doorbell's package camera over its one channel.
  const descriptions: { channels: ProtectCameraChannelConfig[]; isPackage: boolean; label: string }[] = [

    { channels: CHANNELS, isPackage: false, label: "three channels" },
    { channels: CHANNELS.slice(0, 2), isPackage: false, label: "two channels" },
    { channels: CHANNELS.map((channel) => ({ ...channel, height: 720, width: 1280 })), isPackage: false, label: "three channels of one size" },
    { channels: [{ ...makeChannel({ fps: 2, height: 1200, id: 3, name: "Package Camera", width: 1600 }), bitrate: 500000 }], isPackage: true,
      label: "a package camera" }
  ];

  test("the real controller takes each description, stands the stack's services on the accessory, and accepts each source statement", { skip: REAL_TIER_STACK_SKIP },
    () => {

      for(const { channels, isPackage, label } of descriptions) {

        const { accessory, controller: abort, host, nvr } = makeTestCameraHost();

        accessory.addService(new hap.Service.MotionSensor("Real Camera"));

        if(isPackage) {

          accessory.context.packageCamera = "REALCAMERA01";
        }

        host.ufp = makeCameraConfig({ channels, featureFlags: { hasMic: true }, videoCodec: "h265" });
        host.videoCodecName = "HEVC";

        const profiles = channels.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
          url: "rtsps://real.test/" + channel.id.toString() }));
        const delegate = new ProtectTierDelegate(host, { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) });

        accessory.configureController(delegate.controller);

        for(const service of [ hap.Service.CameraGlobalOperatingMode, hap.Service.CameraMultiTierRTPStreamManagement ]) {

          assert.ok(accessory.services.some(({ UUID }) => UUID === service.UUID), label + " stands " + service.name);
        }

        // Each source state, in the order an outage moves through them.
        nvr.client.connection.isHealthy = false;
        assert.doesNotThrow(() => delegate.noteSourceChanged(), label + " accepts recovering");
        host.isOnline = false;
        assert.doesNotThrow(() => delegate.noteSourceChanged(), label + " accepts away");
        nvr.client.connection.isHealthy = true;
        host.isOnline = true;
        assert.doesNotThrow(() => delegate.noteSourceChanged(), label + " accepts available");

        delegate.shutdown();
        accessory.removeController(delegate.controller);
        abort.abort();
      }
    });

  test("a status light write through the real camera-wide service reaches the camera as a write, and the real factory reset asks for the status light's and night " +
    "vision's put-backs", { skip: REAL_TIER_STACK_SKIP }, async () => {

    const { accessory, controller: abort, host } = makeTestCameraHost();

    accessory.addService(new hap.Service.MotionSensor("Real Camera"));
    host.ufp = makeCameraConfig({ channels: CHANNELS, featureFlags: { hasMic: true }, videoCodec: "h265" });
    host.videoCodecName = "HEVC";

    const profiles = CHANNELS.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
      url: "rtsps://real.test/" + channel.id.toString() }));
    const delegate = new ProtectTierDelegate(host, { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) });

    accessory.configureController(delegate.controller);

    const global = accessory.getService(hap.Service.CameraGlobalOperatingMode);
    const operatingMode = accessory.getService(hap.Service.CameraOperatingMode);

    assert.ok(global && operatingMode, "the real controller stands the camera-wide operating-mode service and the camera's own");

    // The camera stands night vision on its own operating-mode service, as the plugin's camera-details pass does, which the stack then carries as the setting.
    operatingMode.addCharacteristic(hap.Characteristic.NightVision);

    await global.getCharacteristic(hap.Characteristic.CameraOperatingModeIndicator).handleSetRequest(false);
    await settle();

    assert.deepEqual(host.operatingModeWrites, [{ field: "operatingModeIndicator", value: false }], "HomeKit's write of the status light reaches the camera as a write");

    delegate.controller.handleFactoryReset();
    await settle();

    assert.deepEqual(host.operatingModePutBacks, [ "operatingModeIndicator", "nightVision" ], "the reset asks the camera to put each setting back");

    delegate.shutdown();
    accessory.removeController(delegate.controller);
    abort.abort();
  });
});
