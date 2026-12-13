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
import type { CameraControllerCapabilitiesOptions, CameraProblem, CameraRecordingEnd, CameraRecordingStart, CameraSourceState, CameraVideoQuality, CameraVideoTier,
  CameraVideoTierOptions, OperatingModeField, TierStream } from "@homebridge/hap-nodejs";
import type { ControllableLivestreamDouble, TestCameraHost } from "./testing.helpers.ts";
import { DELEGATE_LINES, recordingLength } from "./stream-delegate.ts";
import { PROTECT_HKSV_PREBUFFER, PROTECT_KEYFRAME_STALE_AGE, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS,
  PROTECT_TIER_REFUSAL_RESET_MS } from "../settings.ts";
import type { ProtectCameraChannelConfig, Segment } from "unifi-protect";
import { ProtectTierDelegate, TIER_LINES, TierSnapshotUnavailableError } from "./stream-tier.ts";
import { REAL_TIER_STACK_SKIP, TestTierStream, cameraControllerOptions, hap, makeTierHost, settledTierRecording, talkbackPacket } from "../testing.helpers.ts";
import { TIER_RECORDER_CHANNEL, describeTierSensor } from "./stream-tier-policy.ts";
import type { TestClock, TestLogEntry } from "homebridge-plugin-utils/testing";
import type { TestTierController, TestTierHost } from "../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { expectAt, formatLogEntry, logCount, settle } from "homebridge-plugin-utils/testing";
import { makeControllableLivestreamDouble, makeKeyframeFragment, makeMediaSegment, makeTestCameraHost, makeTierSelection } from "./testing.helpers.ts";
import type { AdvertisedStreams } from "../devices/cameras/camera.ts";
import { HDSProtocolSpecificErrorReason } from "homebridge-plugin-utils";
import type { Nullable } from "homebridge-plugin-utils";
import { ProtectLivestreamUnavailableError } from "unifi-protect";
import { ProtectReservedNames } from "../types.ts";
import type { TestProtectNvr } from "../nvr/testing.helpers.ts";
import type { TierSelection } from "./stream-tier-policy.ts";
import assert from "node:assert/strict";
import diagnosticsChannel from "node:diagnostics_channel";
import { makeCameraConfig } from "../devices/testing.helpers.ts";
import { makeChannel } from "../camera.fixtures.ts";

// The invented channels every delegate here describes, each of its own size, which rank by size into the tiers, each recorded, with the largest one served at the
// catalog's defaults.
const CHANNELS: ProtectCameraChannelConfig[] = [

  { ...makeChannel({ fps: 30, height: 1080, id: 0, name: "High", width: 1920 }), bitrate: 4000000 },
  { ...makeChannel({ fps: 25, height: 720, id: 1, name: "Medium", width: 1280 }), bitrate: 1500000 },
  { ...makeChannel({ fps: 15, height: 360, id: 2, name: "Low", width: 640 }), bitrate: 300000 }
];

// Every quality viewed and recorded with the timeshift list naming High, the best channel, which keeps High running, buffered and served, with the prebuffer stated,
// and records Medium and Low on demand. A row about a camera buffering its served tier stands it in place of the host's default selection, which keeps nothing running.
const TIMESHIFTED: TierSelection = makeTierSelection({ timeshift: ["HIGH"] });

// Every quality viewed and recorded with the timeshift list naming Low alone, which buffers and serves Low and records High and Medium on demand.
const LOW_SERVED: TierSelection = makeTierSelection({ timeshift: ["LOW"] });

// The opening every acknowledgment of recording carries, in the owner's words, which a row counts acknowledgments by, and the film frames that lead each buffered
// tier it names.
const ACKNOWLEDGED = "HKSV: event footage in HEVC from ";
const MARK = "\u{1F39E}\u{FE0F} ";

// The acknowledgments a camera writes buffering High alone, and buffering Medium alone with High left out, each naming every recorded tier in the order a clip
// carries them.
const TIMESHIFTED_ACKNOWLEDGMENT = ACKNOWLEDGED + MARK + "1920x1080@30fps (High, 4 Mbps), 1280x720@25fps (Medium, 1.5 Mbps), 640x360@15fps (Low, 300 kbps).";
const MEDIUM_ACKNOWLEDGMENT = ACKNOWLEDGED + MARK + "1280x720@25fps (Medium, 1.5 Mbps), 640x360@15fps (Low, 300 kbps).";

// The owner's wording for the lines told by a cause, written out here rather than read from the delegate's own constants, which makes a wrong word there fail a row.
const FOOTAGE_UNAVAILABLE = "HKSV: unable to provide event footage. ";
const SNAPSHOTS_REFUSED = "HomeKit snapshot requests are being refused: ";
const STREAM_REFUSED = "Unable to send the livestream to HomeKit: HomeKit could not use its video. Ending the video streaming sessions using it.";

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
// beside it where the row asks for that. A row that makes a stream-quality selection of its own stands it in place of the catalog's default one, and a row that
// stands channels of its own has the camera carry and derive them in place of the invented ones. A row about a third-party camera stands the controller's record of
// one, with a microphone where it asks for one.
function makeHost(options: { channels?: ProtectCameraChannelConfig[]; features?: string[]; isDark?: boolean; isPackage?: boolean; microphone?: boolean;
  motionSensor?: boolean; occupancySensor?: boolean; selection?: TierSelection; thirdParty?: { enableRtspAudio: Nullable<boolean> }; twoWay?: "direct" | "relayed";
  userOptions?: string[]; } = {}): Omit<BuiltDelegate, "control" | "delegate"> & { derived: AdvertisedStreams } {

  const tier = makeTierHost();
  const { accessory, clock, controller: abort, host, logEntries, nvr } = makeTestCameraHost({ api: tier.api, userOptions: options.userOptions });
  const channels = options.channels ?? CHANNELS;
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
  host.ufp = { ...makeCameraConfig({ channels, featureFlags: { hasMic: options.microphone ?? true }, isThirdPartyCamera: options.thirdParty !== undefined,
    thirdPartyCameraInfo: options.thirdParty, videoCodec: "h265" }), isDark: options.isDark ?? false };
  host.videoCodecName = "HEVC";

  const profiles = channels.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
    url: "rtsps://tier.test/" + channel.id.toString() }));

  return { abort, clock, derived: { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) }, host, logEntries, nvr,
    tier };
}

// Each tier of the sensor a stand-in controller was built with, in the sensor's order: its identifier, its use, and each supply mark it states. Each tier is read
// through every member a tier states, since a tier read as the union narrows to never inside a check of a member its use refuses.
function sensorUses(control: TestTierController): Pick<CameraVideoTierOptions, "id" | "keepRunning" | "recordOnDemand" | "use">[] {

  const tiers: readonly CameraVideoTierOptions[] = control.options?.cameraCapabilities.videoSensors[0]?.tiers ?? [];

  return tiers.map(({ id, keepRunning, recordOnDemand, use }) => ({ id, ...((keepRunning === undefined) ? {} : { keepRunning }),
    ...((recordOnDemand === undefined) ? {} : { recordOnDemand }), use }));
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

// Every line in a run of entries, each with its level, as a row reads what a problem wrote.
function problemLines(entries: readonly TestLogEntry[]): string[][] {

  return entries.map((entry) => [ entry.level, formatLogEntry(entry) ]);
}

// Every ended-early line written above debug, each with its level, whichever outcome wrote it.
function endedEarlyLines(entries: readonly TestLogEntry[]): string[][] {

  const markers = [ "ended early", "stopped sending event footage", "unable to finish sending event footage" ];

  return problemLines(entries).filter(([ level, line ]) => (level !== "debug") && markers.some((marker) => line?.includes(marker)));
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

    const { control, delegate, host, tier } = buildDelegate({ selection: TIMESHIFTED });
    const options = control.options;
    const recording = options?.cameraCapabilities.recording;

    assert.ok(options && (recording !== undefined) && (recording !== false), "the controller was built for the stack, with recording options");
    assert.deepEqual([ "mode" in recording, "tiers" in recording ], [ false, false ],
      "which name no recording mode and no tiers, HAP-NodeJS reading each tier's use and supply from the sensor's tiers and the prebuffer");
    assert.equal(tier.problemSubscribers(host.accessory.UUID), 1, "the problems channel holds the delegate's subscription");
    assert.equal(options.cameraCapabilities.streaming.delegate, delegate, "the stack streams through the delegate");
    assert.deepEqual(options.cameraCapabilities.videoSensors[0]?.tiers.map(({ id }) => id), [ 0, 1, 2 ], "one tier for each channel, ranked by size");
    assert.deepEqual(options.cameraCapabilities.videoSensors.map(({ uuid }) => uuid), [recording.sensorUUID], "the recording options name the camera's sensor");
    assert.deepEqual(sensorUses(control), [ { id: 0, keepRunning: true, use: "both" }, { id: 1, recordOnDemand: true, use: "both" },
      { id: 2, recordOnDemand: true, use: "both" } ], "and every tier is viewed and recorded, the timeshifted High kept running and buffered, Medium and Low on demand");
    assert.equal(recording.prebuffer, PROTECT_HKSV_PREBUFFER, "a recording reaches back the stack's prebuffer on a buffered tier");
    assert.equal(PROTECT_HKSV_PREBUFFER, 5000, "which is HAP-NodeJS's own default");
    assert.equal(options.sensors?.motion, host.accessory.getService(tier.hap.Service.MotionSensor), "the stack holds the accessory's motion sensor");

    const shouldRecord = recording.shouldRecord;

    assert.ok(shouldRecord, "the recording options carry the plugin's recording switch");
    const start = { sensorUUID: "sensor", streamId: 1, tierIds: [ 0, 1, 2 ] as const };

    const answer = shouldRecord(start);

    assert.ok((answer instanceof AbortSignal) && !answer.aborted, "a camera answers each recording with a live signal while its recording switch is on");
    assert.equal(answer, host.hksvRecordingSignal, "the signal the camera holds for its recording switch");

    host.hksvRecording.abort();

    assert.equal(answer.aborted, true, "which the switch turning off aborts");

    host.hksvRecording = new AbortController();

    assert.equal(shouldRecord(start), host.hksvRecordingSignal, "and a recording after the switch turns on again is answered with the fresh signal, read at its open");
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

  // A camera with no channel enabled describes a sensor with no tier, which HAP-NodeJS refuses with a TypeError, and the camera answers the refusal by falling back
  // to the single-tier camera stack.
  test("a description with no tier is refused by the stack, and the constructor releases the problems subscription", () => {

    const { derived, ...context } = makeHost();
    const disabled = { ...derived, profiles: derived.profiles.map((profile) => ({ ...profile, channel: { ...profile.channel, enabled: false } })) };

    assert.throws(() => new ProtectTierDelegate(context.host, disabled), { constructor: TypeError, message: /are missing or empty/ },
      "the stack refuses a sensor with no tier with HAP-NodeJS's TypeError");
    assert.equal(context.tier.problemSubscribers(context.host.accessory.UUID), 0, "and the subscription is released");

    context.abort.abort();
  });

  /* The stand-in settles the tiers a camera records as HAP-NodeJS does, each tier whose use is 'both' or 'record', a tier stating none taken as 'both', and refuses
   * each sensor HAP-NodeJS refuses with HAP-NodeJS's own TypeError, written out here as HAP-NodeJS's source words it, in the order HAP-NodeJS reads them: a sensor
   * with no tier, a keepRunning on a tier recorded alone and a recordOnDemand on a tier viewed alone, a sensor whose every tier is recorded alone, a sensor whose
   * every tier is viewed alone, two recorded tiers of one quality, and then a camera with no motion sensor. Each demand carries its tier's use and recordOnDemand as
   * the camera settled them, and its reason is kept running for a buffered recorded tier and a tier marked to keep running, a recording's for a recorded tier on
   * demand, and a view's otherwise, though the delegate reads no demand's reason.
   */
  test("the stand-in records each tier whose use records it, refuses each sensor HAP-NodeJS refuses in HAP-NodeJS's words and order, and reads each demand's use " +
    "and reason", () => {

    const { api, hap: tierHap } = makeTierHost();
    const { HIGH, LOW, MEDIUM } = tierHap.CameraVideoQuality;
    const delegate = { tierDemandStarted: (): void => undefined } as unknown as CameraControllerCapabilitiesOptions["cameraCapabilities"]["streaming"]["delegate"];
    const motion = new tierHap.Service.MotionSensor("Stand-in Camera");
    const sensor = "00000000-0000-4000-8000-000000000009";

    // A tier states any supply a row gives it, a combination HAP-NodeJS's types refuse among them, which its constructor refuses as an untyped caller's.
    const sensorTier = (id: number, quality: CameraVideoQuality, supply: Pick<CameraVideoTierOptions, "keepRunning" | "recordOnDemand" | "use"> = {}):
      CameraVideoTier => ({ bitrate: 1000, frameRate: 30, height: 720, id, quality, width: 1280, ...supply }) as CameraVideoTier;
    const build = (tiers: CameraVideoTier[], options: { motion?: false; prebuffer?: false } = {}): TestTierController => {

      const capabilities: CameraControllerCapabilitiesOptions = { cameraCapabilities: { recording: (options.prebuffer === false) ? {} :
        { prebuffer: PROTECT_HKSV_PREBUFFER }, snapshot: async (): Promise<Buffer> => Promise.resolve(Buffer.alloc(0)), streaming: { delegate },
      videoSensors: [{ audio: { bitrate: 64 }, dimensions: { height: 720, width: 1280 }, intent: tierHap.CameraSensorIntent.MAIN, tiers, uuid: sensor }] },
      sensors: (options.motion === false) ? {} : { motion } };

      return new api.hap.CameraController(capabilities) as unknown as TestTierController;
    };
    const refused = (message: string): { constructor: TypeErrorConstructor; message: string } => ({ constructor: TypeError, message });
    const cases: { label: string; message: string; options?: { motion?: false }; tiers: CameraVideoTier[] }[] = [

      { label: "a sensor with no tier", message: "The tiers of the video sensor \"" + sensor + "\" are missing or empty, but each sensor takes at least one.",
        tiers: [] },
      { label: "a keepRunning on a tier recorded alone", message: "The tier 0 of the video sensor \"" + sensor + "\" takes no keepRunning, since its use is " +
        "'record' and no viewer takes it: a prebuffer keeps a recorded tier running.", tiers: [ sensorTier(0, HIGH, { keepRunning: true, use: "record" }),
        sensorTier(1, MEDIUM) ] },
      { label: "a recordOnDemand on a tier viewed alone", message: "The tier 1 of the video sensor \"" + sensor + "\" takes no recordOnDemand, since its use is " +
        "'view' and the camera does not record it.", tiers: [ sensorTier(0, HIGH), sensorTier(1, MEDIUM, { recordOnDemand: true, use: "view" }) ] },
      { label: "a sensor whose every tier is recorded alone", message: "The video sensor \"" + sensor + "\" offers a viewer no tier, since the use of each of its " +
        "tiers is 'record', but each sensor offers at least one.", tiers: [ sensorTier(0, HIGH, { use: "record" }), sensorTier(1, MEDIUM, { use: "record" }) ] },
      { label: "a sensor whose every tier is viewed alone", message: "The video sensor \"" + sensor + "\", which the camera records, gives every tier the use " +
        "'view', but the camera records at least one: give a tier the use 'both' or 'record', or give the recording option as false.",
      tiers: [ sensorTier(0, HIGH, { use: "view" }), sensorTier(1, MEDIUM, { use: "view" }) ] },
      { label: "two recorded tiers of one quality", message: "The video sensor \"" + sensor + "\" records the tiers 0 and 1, which share the quality " +
        "CameraVideoQuality.HIGH, but a camera records no two tiers of one quality: give the use 'view' to a tier it need not record, or drop one.",
      tiers: [ sensorTier(0, HIGH), sensorTier(1, HIGH, { use: "record" }), sensorTier(2, HIGH) ] },
      { label: "a camera with no motion sensor", message: "A camera with the camera capabilities block that records needs a motion sensor in its sensors option, " +
        "since a hub starts its recordings at motion.", options: { motion: false }, tiers: [sensorTier(0, HIGH)] },
      { label: "a keepRunning on a tier recorded alone, read ahead of every tier recorded alone", message: "The tier 1 of the video sensor \"" + sensor + "\" takes " +
        "no keepRunning, since its use is 'record' and no viewer takes it: a prebuffer keeps a recorded tier running.",
      tiers: [ sensorTier(0, HIGH, { use: "record" }), sensorTier(1, MEDIUM, { keepRunning: true, use: "record" }) ] },
      { label: "two recorded tiers of one quality, read ahead of the missing motion sensor", message: "The video sensor \"" + sensor + "\" records the tiers 0 " +
        "and 1, which share the quality CameraVideoQuality.LOW, but a camera records no two tiers of one quality: give the use 'view' to a tier it need not record, " +
        "or drop one.", options: { motion: false }, tiers: [ sensorTier(0, LOW), sensorTier(1, LOW) ] }
    ];

    for(const { label, message, options, tiers } of cases) {

      assert.throws(() => build(tiers, options), refused(message), label + " is refused in HAP-NodeJS's words");
    }

    assert.doesNotThrow(() => build([ sensorTier(0, HIGH), sensorTier(1, HIGH, { use: "view" }) ]), "and two tiers of one quality are taken where one is viewed alone");

    const control = build([ sensorTier(0, HIGH, { keepRunning: true, use: "both" }), sensorTier(1, HIGH, { keepRunning: true, use: "view" }),
      sensorTier(2, MEDIUM, { recordOnDemand: true, use: "both" }), sensorTier(3, LOW, { use: "view" }), sensorTier(4, LOW, { recordOnDemand: true, use: "record" }) ]);

    assert.deepEqual([ 0, 1, 2, 3, 4 ].map((id) => control.demand(id)).map(({ reason, tier: { recordOnDemand, use } }) => [ use, recordOnDemand, reason ]), [
      [ "both", false, "keepRunning" ], [ "view", false, "keepRunning" ], [ "both", true, "recording" ], [ "view", false, "view" ], [ "record", true, "recording" ] ],
    "a buffered recorded tier and a marked one are kept running, a tier recorded on demand is a recording's, alone or viewed beside it, and every other demand a " +
      "view's, each carrying its use and recordOnDemand");
    assert.deepEqual(build([ sensorTier(0, HIGH), sensorTier(1, MEDIUM) ]).demand(1).tier.use, "both", "a tier stating no use is viewed and recorded");

    const unbuffered = build([sensorTier(0, HIGH)], { prebuffer: false }).demand(0);

    assert.deepEqual([ unbuffered.tier.recordOnDemand, unbuffered.reason ], [ true, "recording" ],
      "and a recorded tier is on demand where the camera states no prebuffer");
  });

  test("a problem reaches the camera's log on a later microtask in HBUP's words at its level, and a snapshot with no source is written at debug", async () => {

    const { host, logEntries, tier } = buildDelegate();
    const uuid = host.accessory.UUID;
    const raisedAt = logEntries.length;

    tier.raiseProblem({ accessoryUUID: uuid, kind: "stream-fault", level: "warning", sensorUUID: "sensor", sentence: "The invented stream carried a fault.", tierId: 0 });

    assert.equal(logCount(logEntries, "warn", TIER_LINES.problemStreamFault), 0, "nothing is written in the turn the problem is raised");

    await settle();

    assert.deepEqual(problemLines(logEntries.slice(raisedAt)), [ [ "warn", TIER_LINES.problemStreamFault ], [ "debug", "The invented stream carried a fault." ] ],
      "a warning is written in HBUP's words at warn, and HAP-NodeJS's sentence follows at debug");

    const mark = logEntries.length;

    tier.raiseProblem({ accessoryUUID: uuid, error: new TierSnapshotUnavailableError(), kind: "plugin-failure", level: "error",
      sentence: "The invented snapshot failed." });
    tier.raiseProblem({ accessoryUUID: "another-camera", kind: "store-full", level: "error", sensorUUID: "sensor", sentence: "Another camera's problem." });
    await settle();

    assert.deepEqual(problemLines(logEntries.slice(mark)), [[ "debug", "The invented snapshot failed." ]],
      "a snapshot with no source is written at debug alone, and another camera's problem is not this camera's");
  });
});

/* Every kind of camera problem the stack raises reaches the camera's log once in the form its kind is told in: a tier's outage at debug alone in HAP-NodeJS's
 * sentence, a failed stream and a recording problem by their cause, and every other kind in HBUP's sentence at the problem's level with HAP-NodeJS's after it at
 * debug. A failure that carries an error names it, and one raised without its error closes its sentence where the error would stand, never on an undefined. A kind
 * this build does not know, and a recording problem's cause it does not know, is written in HAP-NodeJS's sentence at its level. Every problem here is invented.
 */
describe("the tier delegate's problem lines", () => {

  // Each kind told whatever its cause, at the level a row raises it at, with the line HBUP writes for it, or null where HAP-NodeJS's sentence is written at debug
  // alone.
  const KINDS: { kind: CameraProblem["kind"]; level: CameraProblem["level"]; line: Nullable<string> }[] = [

    { kind: "buffer-trimmed", level: "warning", line: TIER_LINES.problemBufferTrimmed },
    { kind: "segment-over-cap", level: "warning", line: TIER_LINES.problemSegmentOverCap },
    { kind: "store-full", level: "warning", line: TIER_LINES.problemStoreFull },
    { kind: "stream-fault", level: "error", line: TIER_LINES.problemStreamFault },
    { kind: "tier-failed", level: "warning", line: null },
    { kind: "tier-resumed", level: "warning", line: null },
    { kind: "tier-stalled", level: "warning", line: null },
    { kind: "upload-failed", level: "error", line: TIER_LINES.problemUploadFailed },
    { kind: "upload-refused", level: "warning", line: TIER_LINES.problemUploadRefused },
    { kind: "value-refused", level: "warning", line: TIER_LINES.problemValueRefused },
    { kind: "view-failed", level: "warning", line: TIER_LINES.problemViewFailed }
  ];

  /* Each cause of the kinds told by their cause, every one raised at error, which makes each level below the owner's wording's rather than the problem's, with the
   * level and line HBUP writes for it, or null where HAP-NodeJS's sentence is written at debug alone. A row that names no cause is a timed-out recording that had
   * sent a media segment, and the invented cause is a failed stream's cause this build does not know.
   */
  const CAUSES: { cause?: string; kind: "recording-declined" | "recording-timed-out" | "stream-failed"; written: Nullable<readonly [ "info" | "warn", string ]> }[] = [

    { cause: "buffer-filling", kind: "recording-declined", written: [ "warn", FOOTAGE_UNAVAILABLE + "The camera's footage was not ready yet." ] },
    { cause: "undecodable-keyframe", kind: "recording-declined", written: [ "warn", FOOTAGE_UNAVAILABLE + "The camera's video could not be decoded." ] },
    { cause: "no-keyframe", kind: "recording-timed-out",
      written: [ "warn", FOOTAGE_UNAVAILABLE + "The camera's video could not be decoded before HomeKit stopped waiting." ] },
    { cause: "no-picture", kind: "recording-timed-out", written: [ "warn", FOOTAGE_UNAVAILABLE + "The camera sent no video before HomeKit stopped waiting." ] },
    { cause: "no-segment", kind: "recording-timed-out", written: [ "warn", FOOTAGE_UNAVAILABLE + "The footage was not ready before HomeKit stopped waiting." ] },
    { kind: "recording-timed-out", written: [ "info", "HKSV: event footage ended early. The request timed out." ] },
    { cause: "invented-cause", kind: "stream-failed", written: null },
    { cause: "plugin", kind: "stream-failed", written: null },
    { cause: "refused", kind: "stream-failed", written: [ "warn", STREAM_REFUSED ] },
    { cause: "silent-gap", kind: "stream-failed", written: null },
    { cause: "silent-reconnect", kind: "stream-failed", written: null },
    { cause: "silent-start", kind: "stream-failed", written: null }
  ];

  // The failures that carry an error, with the sentence each closes on it.
  const FAILURES: { kind: "library-failure" | "plugin-failure" | "storage-failed"; line: string }[] = [

    { kind: "library-failure", line: TIER_LINES.problemLibraryFailure },
    { kind: "plugin-failure", line: TIER_LINES.problemPluginFailure },
    { kind: "storage-failed", line: TIER_LINES.problemStorageFailed }
  ];

  // Raise one problem on a fresh delegate, of the catalog's default selection unless a row makes its own, and answer every line it wrote, with its level. A row hands
  // its problem's fields loose, a kind HAP-NodeJS does not name among them, and the accessory is the delegate's own.
  async function raised(problem: Readonly<Record<string, unknown>>, selection?: TierSelection): Promise<string[][]> {

    const { host, logEntries, tier } = buildDelegate({ selection });
    const mark = logEntries.length;

    tier.raiseProblem({ ...problem, accessoryUUID: host.accessory.UUID } as unknown as CameraProblem);
    await settle();

    return problemLines(logEntries.slice(mark));
  }

  for(const { kind, level, line } of KINDS) {

    test("a " + kind + " problem is written " + ((line === null) ? "at debug alone" : "in HBUP's words at its level"), async () => {

      const sentence = "The invented " + kind + " problem.";
      const written = await raised({ kind, level, sensorUUID: "sensor", sentence, tierId: 0 });

      assert.deepEqual(written, (line === null) ? [[ "debug", sentence ]] : [ [ (level === "error") ? "error" : "warn", line ], [ "debug", sentence ] ],
        "the " + kind + " problem is told once, in the form its kind takes");
    });
  }

  for(const { cause, kind, written } of CAUSES) {

    test("a " + kind + " problem " + ((cause === undefined) ? "naming no cause" : ("of the cause " + cause)) + " is written " +
      ((written === null) ? "at debug alone" : ("in HBUP's words at " + written[0])), async () => {

      const sentence = "The invented " + kind + " problem.";
      const told = await raised({ ...((cause === undefined) ? {} : { cause }), kind, level: "error", sensorUUID: "sensor", sentence, tierId: 0 });

      assert.deepEqual(told, (written === null) ? [[ "debug", sentence ]] : [ [...written], [ "debug", sentence ] ],
        "the " + kind + " problem is told once, in the form its cause takes");
    });
  }

  test("a recording problem of a cause this build does not know is written in HAP-NodeJS's sentence at its level", async () => {

    const [ declined, timedOut ] = await Promise.all([ "recording-declined", "recording-timed-out" ].map(async (kind) => raised({ cause: "invented-cause", kind,
      level: "error", sensorUUID: "sensor", sentence: "The invented " + kind + " problem.", tierId: 0 })));

    assert.deepEqual(declined, [[ "error", "The invented recording-declined problem." ]], "a declined recording's unknown cause is written once, at error");
    assert.deepEqual(timedOut, [[ "error", "The invented recording-timed-out problem." ]], "and so is a timed-out recording's");
  });

  for(const { kind, line } of FAILURES) {

    test("a " + kind + " problem names the error it carries, and closes its sentence where it carries none", async () => {

      const sentence = "The invented " + kind + " problem.";
      const withError = await raised({ error: new Error("The invented fault."), kind, level: "error", sentence });
      const without = await raised({ kind, level: "warning", sentence });

      assert.deepEqual(withError, [ [ "error", line + ": The invented fault." ], [ "debug", sentence ] ], "the error closes the sentence after a colon");
      assert.deepEqual(without, [ [ "warn", line + "." ], [ "debug", sentence ] ], "a problem without its error closes the sentence on a period");
    });
  }

  // The problems of a tier's own footage, each naming its tier: its buffer trimmed, a segment past the cap and a fault in its stream.
  const FOOTAGE = KINDS.filter(({ kind }) => [ "buffer-trimmed", "segment-over-cap", "stream-fault" ].includes(kind));

  /* HAP-NodeJS uploads a recorded tier other than the served one as a video track of each clip after the served tier's, and decides readiness and declines, and
   * HomeKit plays first, from the served tier. That tier's trimmed buffer or stream fault degrades its own track alone and is written at debug alone, in
   * HAP-NodeJS's sentence. Its segment past the cap goes up as it stands, and Apple's service refuses it, which ends the whole clip, the served tier's track with
   * it: that problem is told in HBUP's words at its level, as every footage problem of the served tier is. At the defaults every tier is recorded on demand and High
   * is served, and with Low alone timeshifted Low is buffered and served, which makes High a recorded tier other than the served one.
   */
  for(const { kind, line } of FOOTAGE) {

    const keepsLevel = kind === "segment-over-cap";
    const lesserForm = keepsLevel ? "in HBUP's words at its level" : "at debug alone";

    test("a " + kind + " problem on a recorded tier other than the served one is written " + lesserForm + ", and on the served tier in HBUP's words", async () => {

      const sentence = "The invented " + kind + " problem.";
      const translated = [ [ "warn", line ], [ "debug", sentence ] ];
      const onLesser = keepsLevel ? translated : [[ "debug", sentence ]];

      assert.deepEqual(await raised({ kind, level: "warning", sensorUUID: "sensor", sentence, tierId: 1 }), onLesser,
        "Medium, recorded on demand beside the served High, writes it " + lesserForm);
      assert.deepEqual(await raised({ kind, level: "warning", sensorUUID: "sensor", sentence, tierId: 0 }), translated, "the served High writes it at its level");
      assert.deepEqual(await raised({ kind, level: "warning", sensorUUID: "sensor", sentence, tierId: 0 }, LOW_SERVED), onLesser,
        "with Low served, High writes it " + lesserForm);
      assert.deepEqual(await raised({ kind, level: "warning", sensorUUID: "sensor", sentence, tierId: 2 }, LOW_SERVED), translated,
        "and the served Low writes it at its level");
    });
  }

  /* A tier kept running but not recorded is no track of any clip, and each footage problem it raises is told in HBUP's words at its level, as on the served tier.
   * An unnamed top channel and High are each told high, and with High timeshifted the top channel is recorded, buffered and served for the high tier, High is kept
   * running and not recorded, and Low is recorded on demand.
   */
  test("a footage problem on a tier kept running but not recorded is written in HBUP's words at its level", async () => {

    const main = { ...makeChannel({ fps: 30, height: 2160, id: 7, name: "Main", width: 3840 }), bitrate: 8000000 };
    const { control, host, logEntries, tier } = buildDelegate({ channels: [ ...CHANNELS.filter(({ name }) => name !== "Medium"), main ], selection: TIMESHIFTED });
    const capabilities = control.options?.cameraCapabilities;
    const recording = capabilities?.recording;

    assert.ok(capabilities && (recording !== undefined) && (recording !== false), "the vacuity guard: the controller was built for the stack, with recording options");
    assert.deepEqual(sensorUses(control), [ { id: 7, keepRunning: true, use: "both" }, { id: 0, keepRunning: true, use: "view" },
      { id: 2, recordOnDemand: true, use: "both" } ], "the vacuity guard: High is kept running and viewed alone, and the camera records the top channel, buffered, " +
      "and Low on demand");

    const mark = logEntries.length;

    for(const { kind } of FOOTAGE) {

      tier.raiseProblem({ accessoryUUID: host.accessory.UUID, kind, level: "warning", sensorUUID: "sensor", sentence: "The invented " + kind + " problem.",
        tierId: 0 } as CameraProblem);
    }

    await settle();

    assert.deepEqual(problemLines(logEntries.slice(mark)), FOOTAGE.flatMap(({ kind, line }) => [ [ "warn", line ], [ "debug", "The invented " + kind + " problem." ] ]),
      "High, kept running and not recorded, writes each footage problem at its level");
  });

  /* A refused stream, a failure of the plugin's code or HAP-NodeJS's, and a failed view are told at their own level on every tier, a recorded tier other than the
   * served one among them: a refusal ends a view whose stopped line cannot tell its cause, a code fault would leave the tier silently unrecorded, and a failed
   * view's stopped line cannot tell it failed, while a view from away that never started writes no line at all.
   */
  test("a refused stream, a failure and a failed view naming a recorded tier other than the served one keep their level", async () => {

    const fields = { level: "error", sensorUUID: "sensor", tierId: 1 } as const;

    assert.deepEqual(await raised({ ...fields, cause: "refused", kind: "stream-failed", sentence: "The invented refusal." }),
      [ [ "warn", STREAM_REFUSED ], [ "debug", "The invented refusal." ] ], "a refused stream warns");
    assert.deepEqual(await raised({ ...fields, error: new Error("The invented fault."), kind: "plugin-failure", sentence: "The invented plugin failure." }),
      [ [ "error", TIER_LINES.problemPluginFailure + ": The invented fault." ], [ "debug", "The invented plugin failure." ] ], "a plugin failure is an error");
    assert.deepEqual(await raised({ ...fields, error: new Error("The invented fault."), kind: "library-failure", sentence: "The invented library failure." }),
      [ [ "error", TIER_LINES.problemLibraryFailure + ": The invented fault." ], [ "debug", "The invented library failure." ] ], "and so is a library failure");
    assert.deepEqual(await raised({ ...fields, kind: "view-failed", level: "warning", sentence: "The invented failed view.", sessionIdentifier: "away-view" }),
      [ [ "warn", TIER_LINES.problemViewFailed ], [ "debug", "The invented failed view." ] ], "and a failed view warns");
  });

  test("a kind this build does not know is written in HAP-NodeJS's sentence at its level", async () => {

    const written = await raised({ kind: "invented-kind", level: "error", sentence: "The invented unknown problem." });

    assert.deepEqual(written, [[ "error", "The invented unknown problem." ]], "the sentence is written once, at error");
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

  /* The stack reads a tier's sound only where it marks the tier's stream as carrying it: each tier a viewer is offered and the served tier. With Medium alone viewed
   * and every channel kept running, High is recorded alone and served, being the best buffered tier, Medium is viewed and recorded, and Low is recorded alone as a
   * lesser tier, whose sound the stack ignores.
   */
  test("a demand asks for Opus on each tier whose stream carries sound, the served tier and each viewed tier, and for no audio on a lesser tier recorded alone", () => {

    const target = buildDelegate({ selection: makeTierSelection({ timeshift: [ "HIGH", "MEDIUM", "LOW" ], view: ["MEDIUM"] }) });

    assert.deepEqual(sensorUses(target.control).map(({ id, use }) => [ id, use ]), [ [ 0, "record" ], [ 1, "both" ], [ 2, "record" ] ],
      "the vacuity guard: High and Low are recorded alone, and Medium is viewed and recorded");

    const streams = [ 0, 1, 2 ].map((tierId) => demandWithFeed(target, tierId).stream);

    assert.deepEqual(streams.map(({ tier }) => tier.sound), [ true, true, false ], "the stack marks High, served, and Medium, viewed, as carrying sound, and not Low");
    assert.deepEqual(target.host.livestreamCalls.map(({ channelProfile, opts }) => [ channelProfile.channel.name, opts?.audio ]),
      [ [ "High", "opus" ], [ "Medium", "opus" ], [ "Low", undefined ] ], "High and Medium ask Protect for Opus, and Low asks for no audio");
    assert.equal(target.delegate.snapshotLivestream()?.options.audio, "opus", "and the snapshot's livestream, on Medium, asks for Opus as Medium's stream does");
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

  /* A failed stream is told by the delegate where it failed the stream itself, and by HBUP's livestream and HKSV lines otherwise, which leaves the stack's own
   * telling of the delegate's own failure, and of a later one for the tier, at debug. A stream the stack refused after a new demand for the tier is the one failure
   * none of those lines can see, which warns in HBUP's words with the stack's sentence after it at debug.
   */
  test("a failed stream the delegate caused is written at debug, and a stream the stack refused warns in HBUP's words", async () => {

    const target = buildDelegate();
    const { feed } = demandWithFeed(target, 0);
    const failed = { accessoryUUID: target.host.accessory.UUID, cause: "plugin", kind: "stream-failed", level: "warning", sensorUUID: "sensor",
      sentence: "The plugin failed the invented stream.", tierId: 0 } as const;

    feed.throwError(new Error("The invented livestream broke."));
    await settle();
    target.tier.raiseProblem(failed);
    await settle();

    assert.equal(logCount(target.logEntries, "error", "The livestream stopped unexpectedly: The invented livestream broke."), 1,
      "the delegate tells the failure itself, above debug");

    target.tier.raiseProblem(failed);
    demandWithFeed(target, 0);
    await settle();

    const mark = target.logEntries.length;

    target.tier.raiseProblem({ ...failed, cause: "refused", level: "error", sentence: "The library refused the invented stream." });
    await settle();

    assert.equal(logCount(target.logEntries, "debug", failed.sentence), 2, "the stack's telling of the delegate's failure and a later one are written at debug");
    assert.equal(lines(target.logEntries, "warn", "invented stream").length + lines(target.logEntries, "error", "invented stream").length, 0,
      "and neither, nor the refusal's own sentence, is written above debug");
    assert.deepEqual(problemLines(target.logEntries.slice(mark)), [ [ "warn", STREAM_REFUSED ], [ "debug", "The library refused the invented stream." ] ],
      "the stream the stack refused warns once in HBUP's words, with the stack's sentence after it at debug");
  });

  /* The stack refuses a stream inside the write of what it cannot read and tells of it on a later microtask, after the feed's check of that write, and it asks for
   * a tier it holds again after each failure. Each ask here writes its first segment before the refusal is told, as a stream refused at its first fragment does,
   * and a segment written after the refusal proves nothing. A demand that runs for the reset time from its first write with no refusal told proves the stack takes
   * the tier's stream, and the tier's next refusal warns again. Another tier's refusal is its own.
   */
  test("a stream the stack refuses warns once for its tier however often the tier is asked for again, until a demand of the tier runs the reset time", async () => {

    const target = buildDelegate();
    const refuse = async (tierId: number): Promise<void> => {

      target.tier.raiseProblem({ accessoryUUID: target.host.accessory.UUID, cause: "refused", kind: "stream-failed", level: "warning", sensorUUID: "sensor",
        sentence: "The library refused the invented stream of tier " + tierId.toString() + ".", tierId });
      await settle();
    };
    const askRefused = async (): Promise<void> => {

      const { feed, stream } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();
      await refuse(0);
      feed.push(segment());
      await settle();
      stream.release();
    };
    const warned = (): number => logCount(target.logEntries, "warn", STREAM_REFUSED);

    await askRefused();

    assert.equal(warned(), 1, "the first refusal warns");

    await askRefused();
    await askRefused();
    await askRefused();

    assert.equal(warned(), 1, "and every ask the stack refuses again is written at debug");
    assert.equal(logCount(target.logEntries, "debug", "The library refused the invented stream of tier 0."), 4, "each refusal's sentence at debug, once");

    demandWithFeed(target, 1).feed.push(segment());
    await settle();
    await refuse(1);

    assert.equal(warned(), 2, "another tier's refusal warns for that tier");

    const delivering = demandWithFeed(target, 0);

    delivering.feed.push(segment());
    await settle();
    target.clock.advance(PROTECT_TIER_REFUSAL_RESET_MS);
    delivering.feed.push(segment());
    await settle();
    await refuse(0);

    assert.equal(warned(), 3, "a demand of the tier that ran the reset time unrefused ends the refusal told for it, and the tier's next refusal warns");
    assert.equal(PROTECT_TIER_REFUSAL_RESET_MS, 30000, "which is HAP-NodeJS's longest wait between asks of a tier it holds");
  });

  /* A stream the stack refuses at a later fragment of every ask, its second here, has a fragment taken before the refusal, which the stack tells of after the feed's
   * check of the refused write. The stack asks again a second after each failure, its wait starting over at each keyframe it takes, and no ask runs for the reset
   * time however long the asks go on.
   */
  test("a stream the stack refuses at its second fragment on every ask warns once over every ask, however long the asks go on", async () => {

    const target = buildDelegate();
    const sentence = "The library refused the invented stream at its second fragment.";
    const asks = 12;
    const started = target.clock.monotonic();
    const askRefused = async (): Promise<void> => {

      const { feed, stream } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();
      target.clock.advance(2000);
      feed.push(segment());
      await settle();
      target.tier.raiseProblem({ accessoryUUID: target.host.accessory.UUID, cause: "refused", kind: "stream-failed", level: "warning", sensorUUID: "sensor",
        sentence, tierId: 0 });
      await settle();
      stream.release();
      target.clock.advance(1000);
    };

    for(let ask = 0; ask < asks; ask++) {

      // eslint-disable-next-line no-await-in-loop -- Each ask follows the one before it, as the stack's asks do.
      await askRefused();
    }

    assert.ok((target.clock.monotonic() - started) > PROTECT_TIER_REFUSAL_RESET_MS, "the asks together ran past the reset time");
    assert.equal(logCount(target.logEntries, "warn", STREAM_REFUSED), 1, "the first ask's refusal warns, and no later one does");
    assert.equal(logCount(target.logEntries, "debug", sentence), asks, "each refusal's sentence at debug, once");
  });

  /* A refused tier's demand proves the stack takes its stream only by running for the reset time from its first write with no refusal told. The refused demand
   * proves nothing however long it goes on writing, nor does a demand that waited on its first segment and then ran short of the time, and a demand that ran the
   * full time, its initialization segment its first write, ends the refusal told for the tier, and the tier's next refusal warns again.
   */
  test("a refusal after a demand that ran short of the reset time is written at debug, and one after a demand that ran the full time warns again", async () => {

    const target = buildDelegate();
    const sentence = "The library refused the invented stream.";
    const refuse = async (): Promise<void> => {

      target.tier.raiseProblem({ accessoryUUID: target.host.accessory.UUID, cause: "refused", kind: "stream-failed", level: "warning", sensorUUID: "sensor",
        sentence, tierId: 0 });
      await settle();
    };
    const warned = (): number => logCount(target.logEntries, "warn", STREAM_REFUSED);
    const refused = demandWithFeed(target, 0);

    refused.feed.push(segment());
    await settle();
    await refuse();

    assert.equal(warned(), 1, "the first refusal warns");

    target.clock.advance(PROTECT_TIER_REFUSAL_RESET_MS);
    refused.feed.push(segment());
    await settle();
    refused.stream.release();

    const short = demandWithFeed(target, 0);

    target.clock.advance(PROTECT_TIER_REFUSAL_RESET_MS / 2);
    short.feed.push(segment());
    await settle();
    target.clock.advance(PROTECT_TIER_REFUSAL_RESET_MS - 1);
    short.feed.push(segment());
    await settle();
    await refuse();
    short.stream.release();

    assert.equal(warned(), 1, "a refusal after a demand that ran short of the reset time is written at debug, the refused demand's own run proving nothing");
    assert.equal(logCount(target.logEntries, "debug", sentence), 2, "the stack's sentence at debug after each refusal");

    const full = demandWithFeed(target, 0);

    full.feed.push({ codec: "h265", data: Buffer.from("invented-init"), description: { tracks: [] }, type: "init" });
    await settle();
    target.clock.advance(PROTECT_TIER_REFUSAL_RESET_MS);
    full.feed.push(segment());
    await settle();
    await refuse();

    assert.equal(warned(), 2, "a refusal after a demand that ran the full reset time from its first write warns again");
  });

  test("a tier with no channel behind it is said at error as the delegate fails it", () => {

    const target = buildDelegate();
    const orphan = new TestTierStream({ ...target.control.demand(0).tier, id: 9 });

    target.delegate.tierDemandStarted(orphan);

    assert.deepEqual(orphan.failures, [TIER_LINES.noChannel], "the delegate fails the tier with the sentence it says");
    assert.equal(logCount(target.logEntries, "error", TIER_LINES.noChannel), 1, "and says it at error");
  });

  test("a livestream whose recovery gives up says so, and reboots a reachable camera under Device.SelfHealing alone", async () => {

    const healing = buildDelegate({ features: [ "Audio", "Device.SelfHealing" ] });
    const healed = demandWithFeed(healing, 0);

    healed.feed.throwError(new ProtectLivestreamUnavailableError("The invented livestream gave up.", { attempts: 10, phase: "recovering" }));
    await settle();

    assert.equal(logCount(healing.logEntries, "warn", "The livestream could not be recovered after repeated attempts."), 1, "the give-up is told at warn");
    assert.equal(logCount(healing.logEntries, "warn", "Rebooting the camera to recover its livestream"), 1, "and the reboot with it");
    assert.equal(healing.host.rebootCalls.length, 1, "the camera is rebooted once");
    assert.equal(healed.stream.failures.length, 1, "and the tier is failed");

    const plain = buildDelegate();

    demandWithFeed(plain, 0).feed.throwError(new ProtectLivestreamUnavailableError("The invented livestream gave up.", { attempts: 10, phase: "recovering" }));
    await settle();

    assert.equal(logCount(plain.logEntries, "warn", "The livestream could not be recovered after repeated attempts."), 1, "without the option the give-up is told");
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

  test("a tier's livestream is urgent while a view or a recording uses it, a view from away using every tier and a recording the served tier, and idle otherwise",
    () => {

      const target = buildDelegate();

      demandWithFeed(target, 0);
      demandWithFeed(target, 1);

      const urgency = (index: number): number | undefined => expectAt(target.host.livestreamCalls, index).opts?.urgency?.();

      assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS ], "no consumer, both idle");

      target.control.startLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });

      assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "a view at home uses its tier");

      target.control.endLiveView({ sessionIdentifier: "home-view", tierId: 1, where: "home" });
      target.control.startRecording({ streamId: 7 });

      assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS ],
        "a recording uses the served High alone, Medium recorded beside it staying idle");

      target.control.endRecording({ outcome: "ended", segments: 0, streamId: 7 });
      target.control.startLiveView({ sessionIdentifier: "away-view", where: "away" });

      assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "a view from away uses both");

      // With Low alone timeshifted, Low is buffered and served, and a recording uses it rather than High.
      const lowServed = buildDelegate({ selection: LOW_SERVED });

      demandWithFeed(lowServed, 0);
      demandWithFeed(lowServed, 2);
      lowServed.control.startRecording({ streamId: 8 });

      assert.deepEqual([ 0, 1 ].map((index) => expectAt(lowServed.host.livestreamCalls, index).opts?.urgency?.()), [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS,
        PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ], "a recording uses the served Low, High recorded beside it staying idle");
    });

  /* A tier HomeKit records alone is offered to no viewer, which means a view from away is sent every viewed tier and none recorded alone: its line names the viewed
   * tiers alone, and it makes each viewed tier urgent while the tier recorded alone stays idle, which a recording of it as the served tier makes urgent.
   */
  test("a view from away names and uses the viewed tiers alone, leaving a tier recorded alone idle until a recording uses it", () => {

    const target = buildDelegate({ selection: makeTierSelection({ view: [ "MEDIUM", "LOW" ] }) });

    assert.deepEqual(sensorUses(target.control).map(({ id, use }) => [ id, use ]), [ [ 0, "record" ], [ 1, "both" ], [ 2, "both" ] ],
      "the vacuity guard: High is recorded alone, and Medium and Low are viewed and recorded");

    demandWithFeed(target, 0);
    demandWithFeed(target, 1);

    const urgency = (index: number): number | undefined => expectAt(target.host.livestreamCalls, index).opts?.urgency?.();

    target.control.startLiveView({ sessionIdentifier: "away-view", where: "away" });

    assert.deepEqual(lines(target.logEntries, "info", "Streaming remotely"), ["Streaming remotely [HEVC]: Medium, 1.5 Mbps; Low, 300 kbps."],
      "the view from away names each viewed tier it is sent, and not High");
    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ],
      "it uses Medium, a viewed tier, and leaves High, recorded alone, idle");

    target.control.startRecording({ streamId: 9 });

    assert.deepEqual([ urgency(0), urgency(1) ], [ PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS ],
      "and a recording uses High, the served tier, recorded alone");
  });
});

/* A third-party camera asks Protect for Opus wherever it has sound to send, exactly as a Ubiquiti camera does, and Protect transcodes the camera's own sound for
 * it. Each row here reads what a camera's demands and its snapshot ask Protect for, what the stack was written and what the delegate told. Every row runs over the
 * platform double's codec support stub, which carries no encoder lookup at all, so a third-party camera's sound reading an encoder of the host's FFmpeg would throw.
 */
describe("the tier delegate on a third-party camera", () => {

  // The invented init a camera's stream opens with.
  const INIT: Extract<Segment, { type: "init" }> = { codec: "h265", data: Buffer.from("invented-init"), description: { tracks: [] }, type: "init" };

  // A third-party camera's delegate, with Protect sending its audio unless the row says otherwise.
  function buildThirdParty(options: Parameters<typeof makeHost>[0] = {}): BuiltDelegate {

    return buildDelegate({ thirdParty: { enableRtspAudio: true }, ...options });
  }

  // The lines a delegate wrote at warn.
  function warnings(entries: readonly TestLogEntry[]): string[] {

    return entries.filter(({ level }) => level === "warn").map((entry) => formatLogEntry(entry));
  }

  test("a third-party camera with sound asks Protect for Opus for its demands and its snapshot alike, as a Ubiquiti camera does, and its stream is written as it " +
    "arrives", async () => {

    const targets = [ buildDelegate(), buildThirdParty(), buildThirdParty({ thirdParty: { enableRtspAudio: null } }) ];

    for(const target of targets) {

      const { feed, stream } = demandWithFeed(target, 0);

      assert.equal(expectAt(target.host.livestreamCalls, 0).opts?.audio, "opus", "the demand asks for Opus");
      assert.equal(target.delegate.snapshotLivestream()?.options.audio, "opus", "and so does the snapshot, which shares the demand's session");

      feed.push(INIT);
      // eslint-disable-next-line no-await-in-loop -- Each case is read to its end before the next.
      await settle();

      assert.deepEqual(stream.events, [{ data: INIT.data, kind: "write" }], "the stream is written as it arrives");
      assert.deepEqual(warnings(target.logEntries), [], "and nothing is warned");
    }
  });

  test("a third-party camera with Protect's audio off, audio off or no microphone asks Protect for no audio and warns nothing", () => {

    const cases: Parameters<typeof makeHost>[0][] = [ { thirdParty: { enableRtspAudio: false } }, { features: [] }, { microphone: false } ];

    for(const options of cases) {

      const target = buildThirdParty(options);

      demandWithFeed(target, 0);

      assert.equal(expectAt(target.host.livestreamCalls, 0).opts?.audio, undefined, "the demand asks for no audio");
      assert.equal(target.delegate.snapshotLivestream()?.options.audio, undefined, "and neither does the snapshot");
      assert.deepEqual(warnings(target.logEntries), [], "and nothing is warned");
    }
  });

  test("a live view tells a third-party camera without audio, and nothing where it has sound", () => {

    const withSound = buildThirdParty();
    const muted = buildThirdParty({ thirdParty: { enableRtspAudio: false } });

    for(const target of [ withSound, muted ]) {

      target.control.startLiveView({ sessionIdentifier: "home-view", tierId: 0, where: "home" });
    }

    assert.equal(logCount(withSound.logEntries, "info", DELEGATE_LINES.audioDisabled), 0, "a camera with sound has audio");
    assert.equal(logCount(muted.logEntries, "info", DELEGATE_LINES.audioDisabled), 1, "and a camera whose audio Protect sends none of has none");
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

  // A snapshot's livestream on the stack is the best tier a viewer is offered, asked as that tier's stream asks for it and with no urgency, which lets the
  // snapshot share the session of the tier while it runs. The best viewed tier is the camera's top channel only where the camera views it, and a tier recorded alone
  // is passed over.
  test("a snapshot's livestream is the best viewed tier, asked as that tier's stream asks for it with no urgency, Medium where High is recorded alone", () => {

    const target = buildDelegate({ selection: makeTierSelection({ view: [ "MEDIUM", "LOW" ] }) });
    const answer = target.delegate.snapshotLivestream();

    assert.deepEqual(sensorUses(target.control).map(({ id, use }) => [ id, use ]), [ [ 0, "record" ], [ 1, "both" ], [ 2, "both" ] ],
      "the vacuity guard: High is recorded alone, and Medium and Low are viewed and recorded");

    demandWithFeed(target, 1);

    const { urgency, ...tierAsks } = expectAt(target.host.livestreamCalls, 0, "the best tier's stream").opts ?? {};

    assert.equal(answer?.channelProfile.channel.id, CHANNELS[1]?.id, "the best viewed tier, Medium, though the camera's top channel is High");
    assert.equal(typeof urgency, "function", "the vacuity guard: the tier's stream declares an urgency");
    assert.deepEqual(answer?.options, tierAsks, "asked as the tier's stream asks, without its urgency");
    assert.equal(answer.options.audio, "opus", "the sound the tier's stream asks for, Opus where the camera has a microphone and audio is on");

    const muted = buildDelegate({ features: [] });

    assert.deepEqual(muted.delegate.snapshotLivestream()?.options, { audio: undefined, discardOnDispose: true }, "a camera with audio off asks for no audio");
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

  // A keyframe whose size no channel carries takes the served tier's frame rate, which follows the timeshift selection rather than the tiers' rank.
  test("a keyframe at a size no channel carries is fresh at the served tier's frame rate", () => {

    const keyframe = { age: 500, height: 900, movie: Buffer.from("invented-movie"), width: 1600 };
    const highServed = buildDelegate();
    const lowServed = buildDelegate({ selection: LOW_SERVED });

    highServed.control.keyframe = keyframe;
    lowServed.control.keyframe = keyframe;

    assert.deepEqual(highServed.delegate.latestKeyframe(), { data: Buffer.from("invented-movie"), fps: 30, kind: "fresh" }, "High, served at the defaults");
    assert.deepEqual(lowServed.delegate.latestKeyframe(), { data: Buffer.from("invented-movie"), fps: 15, kind: "fresh" }, "Low, served where it alone is timeshifted");
  });

  test("a refused snapshot is told once for its reason, at its cause's level, and again only as its cause changes", () => {

    const { control, logEntries } = buildDelegate();
    const { PERIODIC } = hap.ResourceRequestReason;
    const mark = logEntries.length;

    for(const cause of [ "not-allowed", "not-allowed", "switched-off", "switched-off", "size-refused", "size-refused", "out-of-service", "out-of-service" ] as const) {

      control.refuseSnapshot({ cause, reason: PERIODIC });
    }

    assert.deepEqual(problemLines(logEntries.slice(mark)), [

      [ "info", SNAPSHOTS_REFUSED + "streaming is not allowed for this camera right now." ],
      [ "info", SNAPSHOTS_REFUSED + "this kind of snapshot is turned off for this camera in the Home app." ],
      [ "warn", SNAPSHOTS_REFUSED + "HomeKit asked for an invalid snapshot size." ],
      [ "info", SNAPSHOTS_REFUSED + "the camera is unavailable." ]
    ], "each cause is told once as it begins, an invalid size at warn and every other cause at info");
  });

  // HomeKit refuses one kind of snapshot while the other passes where the Home app turns one kind off, and a pass of one kind leaves the other's refusal told.
  test("each reason a request gives keeps its own refusal, and a snapshot of a reason reaching the snapshot function tells that reason's next refusal", async () => {

    const { control, logEntries } = buildDelegate();
    const { EVENT, PERIODIC } = hap.ResourceRequestReason;
    const switchedOff = (): number => logCount(logEntries, "info", SNAPSHOTS_REFUSED + "this kind of snapshot is turned off");

    control.refuseSnapshot({ cause: "switched-off", reason: PERIODIC });
    control.refuseSnapshot({ cause: "switched-off", reason: EVENT });
    control.refuseSnapshot({ cause: "switched-off" });

    assert.equal(switchedOff(), 3, "a periodic, an event and a reasonless request's refusal are each told");

    await control.snapshot({ height: 360, reason: EVENT, width: 640 });
    control.refuseSnapshot({ cause: "switched-off", reason: PERIODIC });
    control.refuseSnapshot({ cause: "switched-off" });

    assert.equal(switchedOff(), 3, "an event snapshot that passes leaves the periodic and the reasonless refusals told");

    control.refuseSnapshot({ cause: "switched-off", reason: EVENT });

    assert.equal(switchedOff(), 4, "and the next event refusal is told again");
  });

  test("the camera's unavailability is told at debug while the controller is out of reach or expects a disruption, and that telling holds its reason's refusal",
    () => {

      const target = buildDelegate();
      const { EVENT, PERIODIC } = hap.ResourceRequestReason;
      const unavailable = SNAPSHOTS_REFUSED + "the camera is unavailable.";

      target.nvr.client.connection.isLost = true;
      target.control.refuseSnapshot({ cause: "out-of-service", reason: PERIODIC });
      target.nvr.client.connection.isLost = false;
      target.control.refuseSnapshot({ cause: "out-of-service", reason: PERIODIC });
      target.nvr.phase = "rebooting";
      target.control.refuseSnapshot({ cause: "out-of-service", reason: EVENT });

      assert.deepEqual([ logCount(target.logEntries, "debug", unavailable), logCount(target.logEntries, "info", unavailable) ], [ 2, 0 ],
        "a lost controller and a reboot each write it at debug, and a refusal after the controller returns is the one already told");

      target.nvr.phase = "running";
      target.control.refuseSnapshot({ cause: "out-of-service" });

      assert.equal(logCount(target.logEntries, "info", unavailable), 1, "a running controller that can be reached writes it at info");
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

    control.startRecording({ streamId: 1 });
    control.startRecording({ streamId: 2 });

    assert.deepEqual(host.setStatusLedCalls, [true], "the first recording lights the light, the second leaves it");
    assert.equal(delegate.isRecordingTransmitting, true, "a recording is in flight");

    control.endRecording({ outcome: "ended", segments: 2, streamId: 1 });

    assert.deepEqual(host.setStatusLedCalls, [true], "the light stays while a recording is in flight");
    assert.equal(delegate.isRecordingTransmitting, true, "one still is");

    control.endRecording({ outcome: "ended", segments: 2, streamId: 2 });

    assert.deepEqual(host.setStatusLedCalls, [ true, false ], "the last recording's end darkens it");
    assert.equal(delegate.isRecordingTransmitting, false, "and none is in flight");
  });

  test("a shutdown during a recording ends it with its event, which darkens the status light and writes no ended-early line", () => {

    const { control, delegate, host, logEntries } = buildDelegate();

    host.hints.hksvRecordingIndicator = true;
    control.startRecording({ streamId: 3 });
    host.statusLed = true;
    delegate.shutdown();

    assert.deepEqual(host.setStatusLedCalls, [ true, false ], "the status light follows the recording through the shutdown");
    assert.equal(delegate.isRecordingTransmitting, false, "the count returns to zero");
    assert.equal(endedEarlyLines(logEntries).length, 0, "a recording a shutdown ended is not told as ending early");
  });

  test("a recording HomeKit finished with is told under the HKSV log option, its length the one HAP-NodeJS's recorder states", () => {

    const target = buildDelegate();

    target.host.hints.logHksv = true;
    target.control.startRecording({ streamId: 4 });
    target.clock.advance(12000);
    publishRecordingEnded(target, { seconds: 83.6, streamId: 4 });
    target.control.endRecording({ outcome: "ended", segments: 3, streamId: 4 });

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

  test("a recording that ended early is told at its outcome's level in the footage's words, and its telemetry suffix under the telemetry option", () => {

    const plain = buildDelegate();
    const expected = {

      cancelled: [ "info", "HKSV: stopped sending event footage. HomeKit no longer allows this camera to record." ],
      failed: [ "error", "HKSV: unable to finish sending event footage." ],
      gap: [ "warn", "HKSV: event footage ended early. The camera stopped sending video." ]
    } as const;

    for(const [ outcome, line ] of Object.entries(expected) as [keyof typeof expected, readonly [ "error" | "info" | "warn", string ]][]) {

      plain.control.startRecording({ streamId: 6 });

      // HomeKit's recording switch reads off as the stack cancels a recording the Home app stopped.
      if(outcome === "cancelled") {

        switchRecording(plain.control, false);
      }

      const mark = plain.logEntries.length;

      plain.control.endRecording({ outcome, segments: 1, streamId: 6 });

      assert.deepEqual(endedEarlyLines(plain.logEntries.slice(mark)), [[...line]], outcome + " is told once, at its level, with no telemetry suffix without the option");
    }

    const telemetry = buildDelegate({ features: [ "Audio", "Debug.Video.HKSV.Telemetry" ] });

    telemetry.control.startRecording({ streamId: 9 });
    telemetry.clock.advance(1500);
    telemetry.control.endRecording({ outcome: "gap", segments: 4, streamId: 9 });

    assert.equal(logCount(telemetry.logEntries, "warn", "HKSV: event footage ended early. " + TIER_LINES.endedGap + " (stream: 9, duration: 1.500s, segments: 4)"),
      1, "the suffix carries the stream, the duration and the segment count");
  });

  test("an outcome the stack adds later is told at error, with the reason given for an end that is not recognized", () => {

    const target = buildDelegate();

    target.control.startRecording({ streamId: 7 });
    target.control.endRecording({ outcome: "unforeseen" as CameraRecordingEnd["outcome"], segments: 1, streamId: 7 });

    assert.deepEqual(endedEarlyLines(target.logEntries), [[ "error", "HKSV: event footage ended early. " + DELEGATE_LINES.recordingEndedUnrecognized ]],
      "the unknown outcome is told once, at error");
  });

  test("a recording the stack cancels while HomeKit still allows the camera to record is silent, as at a Homebridge shutdown", () => {

    const target = buildDelegate();

    switchRecording(target.control, true);
    target.control.startRecording({ streamId: 12 });
    target.control.endRecording({ outcome: "cancelled", segments: 2, streamId: 12 });

    assert.equal(endedEarlyLines(target.logEntries).length, 0, "a cancelled recording is not the Home app's while recording is still allowed");
  });

  test("a recording that ended early is silent while the source is away or the controller is not running", () => {

    const target = buildDelegate();

    target.host.isOnline = false;
    target.delegate.noteSourceChanged();
    target.control.startRecording({ streamId: 10 });
    target.control.endRecording({ outcome: "gap", segments: 1, streamId: 10 });

    assert.equal(endedEarlyLines(target.logEntries).length, 0, "an away source ends a recording in silence");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();
    target.nvr.phase = "rebooting";
    target.control.startRecording({ streamId: 11 });
    target.control.endRecording({ outcome: "failed", segments: 1, streamId: 11 });

    assert.equal(endedEarlyLines(target.logEntries).length, 0, "and so does a controller that is not running");
  });

  /* A hub that stops waiting closes the recording with the reason TIMEOUT, and the stack ends it as failed and raises a timed-out problem beside the end, which
   * reaches the delegate on a later microtask. The end writes nothing and the problem tells the close once, whatever the outcome's own line would have said, while
   * the end still releases the recording and darkens the status light. With the telemetry option off, no line closes on telemetry.
   */
  test("a hub's TIMEOUT close is told once, by its timed-out problem, and its end still releases the recording and darkens the status light", async () => {

    const { control, delegate, host, logEntries, tier } = buildDelegate();
    const timedOut = { accessoryUUID: host.accessory.UUID, kind: "recording-timed-out", level: "warning", sensorUUID: "sensor",
      sentence: "The hub closed the invented recording with the reason TIMEOUT.", tierId: 0 } as const;

    host.hints.hksvRecordingIndicator = true;
    host.setStatusLed = async (value: boolean): Promise<boolean> => {

      host.setStatusLedCalls.push(value);
      host.statusLed = value;

      return true;
    };

    control.startRecording({ streamId: 13 });

    const mark = logEntries.length;

    control.endRecording({ outcome: "failed", reason: HDSProtocolSpecificErrorReason.TIMEOUT, segments: 0, streamId: 13 });
    tier.raiseProblem({ ...timedOut, cause: "no-segment" });

    assert.equal(delegate.isRecordingTransmitting, false, "the end releases the recording");
    assert.deepEqual(host.setStatusLedCalls, [ true, false ], "and darkens the status light");

    await settle();

    assert.deepEqual(problemLines(logEntries.slice(mark)), [ [ "warn", FOOTAGE_UNAVAILABLE + "The footage was not ready before HomeKit stopped waiting." ],
      [ "debug", timedOut.sentence ] ], "the timed-out problem alone tells the close, with no line of the end's own");

    control.startRecording({ streamId: 14 });

    const sent = logEntries.length;

    control.endRecording({ outcome: "failed", reason: HDSProtocolSpecificErrorReason.TIMEOUT, segments: 3, streamId: 14 });
    tier.raiseProblem(timedOut);
    await settle();

    assert.deepEqual(problemLines(logEntries.slice(sent)), [ [ "info", "HKSV: event footage ended early. The request timed out." ], [ "debug", timedOut.sentence ] ],
      "a close after a media segment had left is told once, in the single-tier camera stack's words");

    control.startRecording({ streamId: 15 });
    control.endRecording({ outcome: "failed", reason: HDSProtocolSpecificErrorReason.CANCELLED, segments: 1, streamId: 15 });

    assert.equal(logCount(logEntries, "error", "HKSV: unable to finish sending event footage."), 1, "and a failed end of any other reason still writes its own line");
  });

  /* Under the telemetry option, a hub's TIMEOUT close keeps the telemetry its end's own line would have carried, from the recording's start to its end, and the
   * timed-out problem raised beside it, which names the served tier, closes its line on it: a cause's line, the line naming no cause and a cause this build does not
   * know alike, at debug as at the cause's level. The problem takes the telemetry kept, which leaves none for a later problem, a later TIMEOUT close keeps its own
   * telemetry in place of an earlier one no problem took, and the next recording drops telemetry no problem took. A problem with no end before it closes on nothing.
   */
  test("under the telemetry option a timed-out line closes on its TIMEOUT end's telemetry, which the problem takes and the next recording drops", async () => {

    const { clock, control, delegate, host, logEntries, tier } = buildDelegate({ features: [ "Audio", "Debug.Video.HKSV.Telemetry" ] });
    const sentence = "The hub closed the invented recording with the reason TIMEOUT.";
    const timedOut = { accessoryUUID: host.accessory.UUID, kind: "recording-timed-out", level: "warning", sensorUUID: "sensor", sentence, tierId: 0 } as const;
    const unknown = { ...timedOut, cause: "invented-cause", level: "error" } as unknown as CameraProblem;
    const noPicture = FOOTAGE_UNAVAILABLE + "The camera sent no video before HomeKit stopped waiting.";
    const written = async (raise: () => void): Promise<string[][]> => {

      const mark = logEntries.length;

      raise();
      await settle();

      return problemLines(logEntries.slice(mark));
    };
    const closed = (streamId: number, segments: number): void => {

      control.endRecording({ outcome: "failed", reason: HDSProtocolSpecificErrorReason.TIMEOUT, segments, streamId });
    };

    assert.deepEqual(await written(() => tier.raiseProblem({ ...timedOut, cause: "no-picture" })), [ [ "warn", noPicture ], [ "debug", sentence ] ],
      "a problem with no end before it closes on nothing");

    // Each cause's line, the first as the owner's wording gives its example.
    const causes = [ [ "no-keyframe", "The camera's video could not be decoded before HomeKit stopped waiting." ],
      [ "no-picture", "The camera sent no video before HomeKit stopped waiting." ],
      [ "no-segment", "The footage was not ready before HomeKit stopped waiting." ] ] as const;

    for(const [ index, [ cause, reason ] ] of causes.entries()) {

      const streamId = 3 + index;

      control.startRecording({ streamId });
      clock.advance(11204);

      // eslint-disable-next-line no-await-in-loop -- Each close follows the one before it, its problem taking the telemetry its own end kept.
      const told = await written(() => {

        closed(streamId, 0);
        tier.raiseProblem({ ...timedOut, cause });
      });

      assert.deepEqual(told, [ [ "warn", FOOTAGE_UNAVAILABLE + reason + " (stream: " + streamId.toString() + ", duration: 11.204s, segments: 0)" ],
        [ "debug", sentence ] ], "the " + cause + " line closes on its end's telemetry");
    }

    assert.deepEqual(await written(() => tier.raiseProblem({ ...timedOut, cause: "no-picture" })), [ [ "warn", noPicture ], [ "debug", sentence ] ],
      "which the problem took, leaving none for the next problem");

    control.startRecording({ streamId: 6 });
    clock.advance(2500);

    assert.deepEqual(await written(() => {

      closed(6, 2);
      tier.raiseProblem(timedOut);
    }), [ [ "info", "HKSV: event footage ended early. The request timed out. (stream: 6, duration: 2.500s, segments: 2)" ], [ "debug", sentence ] ],
    "the line naming no cause closes on it");

    control.startRecording({ streamId: 7 });
    clock.advance(1000);

    assert.deepEqual(await written(() => {

      closed(7, 1);
      tier.raiseProblem(unknown);
    }), [[ "error", sentence + " (stream: 7, duration: 1.000s, segments: 1)" ]], "and so does HAP-NodeJS's sentence for a cause this build does not know");

    control.startRecording({ streamId: 8 });
    control.startRecording({ streamId: 20 });
    closed(8, 0);
    clock.advance(500);

    assert.deepEqual(await written(() => {

      closed(20, 1);
      tier.raiseProblem({ ...timedOut, cause: "no-picture" });
    }), [ [ "warn", noPicture + " (stream: 20, duration: 0.500s, segments: 1)" ], [ "debug", sentence ] ],
    "a later TIMEOUT close keeps its own telemetry in place of an earlier one no problem took");

    control.startRecording({ streamId: 9 });
    closed(9, 0);
    control.startRecording({ streamId: 10 });

    assert.deepEqual(await written(() => tier.raiseProblem({ ...timedOut, cause: "no-picture" })), [ [ "warn", noPicture ], [ "debug", sentence ] ],
      "the next recording drops the telemetry no problem took");

    control.endRecording({ outcome: "ended", segments: 1, streamId: 10 });
    host.isOnline = false;
    delegate.noteSourceChanged();
    control.startRecording({ streamId: 11 });

    assert.deepEqual(await written(() => {

      closed(11, 0);
      tier.raiseProblem({ ...timedOut, cause: "no-picture" });
    }), [ [ "debug", noPicture + " (stream: 11, duration: 0.000s, segments: 0)" ], [ "debug", sentence ] ], "a line written at debug closes on it too");

    control.startRecording({ streamId: 12 });

    assert.deepEqual(await written(() => {

      closed(12, 0);
      tier.raiseProblem(unknown);
    }), [[ "debug", sentence + " (stream: 12, duration: 0.000s, segments: 0)" ]], "and so does HAP-NodeJS's sentence written at debug");
  });

  // The timed-out lines go quiet as the ended-early lines do, and a declined recording, which no outage explains, is told still.
  test("a timed-out recording is told at debug while the source is away or the controller is not running, and a declined one is told at warn still", async () => {

    const target = buildDelegate();
    const problem = { accessoryUUID: target.host.accessory.UUID, level: "warning", sensorUUID: "sensor", tierId: 0 } as const;

    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    const away = target.logEntries.length;

    target.tier.raiseProblem({ ...problem, cause: "no-picture", kind: "recording-timed-out", sentence: "The invented timed-out recording." });
    target.tier.raiseProblem({ ...problem, kind: "recording-timed-out", sentence: "The invented timed-out recording that sent a segment." });
    target.tier.raiseProblem({ ...problem, cause: "invented-cause", kind: "recording-timed-out", level: "error",
      sentence: "The invented timed-out recording of an unknown cause." } as unknown as CameraProblem);
    target.tier.raiseProblem({ ...problem, cause: "buffer-filling", kind: "recording-declined", sentence: "The invented declined recording." });
    await settle();

    assert.deepEqual(problemLines(target.logEntries.slice(away)), [

      [ "debug", FOOTAGE_UNAVAILABLE + "The camera sent no video before HomeKit stopped waiting." ],
      [ "debug", "The invented timed-out recording." ],
      [ "debug", "HKSV: event footage ended early. The request timed out." ],
      [ "debug", "The invented timed-out recording that sent a segment." ],
      [ "debug", "The invented timed-out recording of an unknown cause." ],
      [ "warn", FOOTAGE_UNAVAILABLE + "The camera's footage was not ready yet." ],
      [ "debug", "The invented declined recording." ]
    ], "an away source writes every timed-out line at debug, and the declined recording at warn");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();
    target.nvr.phase = "rebooting";

    const rebooting = target.logEntries.length;

    target.tier.raiseProblem({ ...problem, cause: "no-keyframe", kind: "recording-timed-out", sentence: "The invented timed-out recording." });
    await settle();

    assert.deepEqual(problemLines(target.logEntries.slice(rebooting)), [ [ "debug", FOOTAGE_UNAVAILABLE +
      "The camera's video could not be decoded before HomeKit stopped waiting." ], [ "debug", "The invented timed-out recording." ] ],
    "and so does a controller that is not running");
  });

  test("the acknowledgment is written once each time recording turns on, as the served stream delivers after it turns on or as it turns on while delivering",
    async () => {

      const target = buildDelegate({ selection: TIMESHIFTED });
      const acknowledgment = TIMESHIFTED_ACKNOWLEDGMENT;

      switchRecording(target.control, false);
      switchRecording(target.control, true);

      assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 0, "nothing is acknowledged before the served stream delivers");

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      feed.push(segment());
      await settle();

      assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [acknowledgment], "the served stream's first segment acknowledges it once");

      switchRecording(target.control, false);
      switchRecording(target.control, true);

      assert.equal(logCount(target.logEntries, "info", acknowledgment), 2, "recording turning on while the stream delivers acknowledges it at once");

      feed.push(segment());
      await settle();

      assert.equal(logCount(target.logEntries, "info", acknowledgment), 2, "and a later segment writes nothing more");
    });

  test("a selection making Medium the best used channel and keeping it running names Medium first in the acknowledgment, then Low", async () => {

    const target = buildDelegate({ selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["MEDIUM"], view: [ "MEDIUM", "LOW" ] }) });

    switchRecording(target.control, false);
    switchRecording(target.control, true);

    const { feed } = demandWithFeed(target, 1);

    feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [MEDIUM_ACKNOWLEDGMENT],
      "the served stream's first segment acknowledges recording from Medium and Low");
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

  test("a restore that reads recording on owes the acknowledgment, written as the served stream delivers its first segment", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    restoreOperatingMode(target.control, { eventSnapshotsActive: true, homeKitCameraActive: true, periodicSnapshotsActive: true, recordingActive: true,
      recordingAudioActive: true });

    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 0, "the restore writes nothing itself");

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [TIMESHIFTED_ACKNOWLEDGMENT],
      "the served stream's first segment acknowledges it once");
  });

  test("recording turned on by a write, as the first change the delegate hears and with the served stream already delivering, acknowledges at once", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });
    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 0, "nothing is acknowledged before recording turns on");

    target.control.recordingAllowed = true;
    target.control.changeOperatingMode({ field: "recordingActive", reason: "write", value: true });

    assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [TIMESHIFTED_ACKNOWLEDGMENT],
      "the write acknowledges it at once");

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 1, "and a later segment writes nothing more");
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

  /* Event footage paused for a camera is told by its cause. A camera offline while its controller is reachable pauses at warn in the camera's words and resumes at
   * info as its served stream next delivers. A controller out of reach is the controller's to tell once for every camera, which leaves the camera's own pair at
   * debug, and a camera still offline once the controller is back is the camera's again, its pause told at warn then. A pause that opens or becomes the camera's
   * inside a disruption the controller expects, a reboot's settling tail among them, is told at debug with its resume. Each row moves the camera's record and the
   * controller's connection, the facts the cause is read from.
   */
  test("a camera offline while its controller is reachable pauses event footage at warn and resumes it at info as its served stream delivers", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "a camera going offline pauses event footage once");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 1, "the served stream's next delivery resumes it at info");
  });

  for(const expected of [ true, false ]) {

    const label = expected ? "an induced reboot" : "an organic loss";

    test("a controller out of reach pauses and resumes the camera's event footage at debug, through " + label, async () => {

      const target = buildDelegate({ selection: TIMESHIFTED });

      switchRecording(target.control, true);
      target.nvr.phase = expected ? "rebooting" : "running";
      target.nvr.client.connection.isLost = !expected;
      target.nvr.client.connection.isRebooting = expected;
      target.delegate.noteSourceChanged();

      assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingPausedController), 1, label + ": the camera's pause goes to debug");

      target.nvr.phase = "running";
      target.nvr.client.connection.isLost = false;
      target.nvr.client.connection.isRebooting = false;
      target.delegate.noteSourceChanged();

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();

      assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingResumed), 1, label + ": and so does its resume");
      assert.equal(lines(target.logEntries, "warn", "HKSV").length + logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 0,
        label + ": with nothing above debug");
    });
  }

  test("a camera still offline once its controller is reachable again pauses its event footage at warn then, and resumes at info", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);
    target.nvr.client.connection.isLost = true;
    target.delegate.noteSourceChanged();
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    assert.equal(lines(target.logEntries, "warn", "HKSV").length, 0, "nothing reaches warn while the controller is out of reach");

    target.nvr.client.connection.isLost = false;
    target.delegate.noteSourceChanged();
    target.delegate.noteSourceChanged();

    assert.deepEqual(lines(target.logEntries, "warn", "HKSV"), [DELEGATE_LINES.recordingPausedCamera], "the camera's pause is told once the controller is back");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 1, "and its resume at info");
  });

  test("a camera offline inside an observed reboot's settling tail with its controller reachable pauses and resumes its event footage at debug", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);
    target.nvr.lastRebootObservedAt = target.nvr.platform.clock.now();
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingPausedCamera), 1, "the camera's pause goes to debug inside the tail");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingResumed), 1, "and so does its resume");
    assert.equal(lines(target.logEntries, "warn", "HKSV").length + logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 0,
      "with nothing above debug");
  });

  test("a controller's pause that becomes the camera's inside an observed reboot's settling tail is told at debug, and resumes at debug", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);
    target.nvr.client.connection.isLost = true;
    target.delegate.noteSourceChanged();
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();
    target.nvr.lastRebootObservedAt = target.nvr.platform.clock.now();
    target.nvr.client.connection.isLost = false;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingPausedCamera), 1, "the camera's pause goes to debug as it becomes the camera's");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();

    const { feed } = demandWithFeed(target, 0);

    feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "debug", DELEGATE_LINES.recordingResumed), 1, "and so does its resume");
    assert.equal(lines(target.logEntries, "warn", "HKSV").length + logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 0,
      "with nothing above debug");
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

      assert.equal(logCount(target.logEntries, "warn", "unavailable until") + logCount(target.logEntries, "debug", "unavailable until"), 0, label + " pauses nothing");
    }

    assert.deepEqual(codec.control.sourceStates, [ "available", "away" ], "the codec takes the camera away");
    assert.deepEqual(blip.control.sourceStates, [ "available", "recovering" ], "the blip is stated as recovering");
  });

  test("with the recording status light option off, a recording's start and its end leave the status light alone", () => {

    const { control, host } = buildDelegate();

    control.startRecording({ streamId: 12 });

    assert.deepEqual(host.setStatusLedCalls, [], "a recording's start lights nothing with the light off");

    host.statusLed = true;
    control.endRecording({ outcome: "ended", segments: 2, streamId: 12 });

    assert.deepEqual(host.setStatusLedCalls, [], "and its end darkens nothing with the light on");
  });

  test("a recording HomeKit finished with is not told with the HKSV log option off, nor with the camera's recording switch off", () => {

    const quiet = buildDelegate();

    quiet.control.startRecording({ streamId: 13 });
    publishRecordingEnded(quiet, { streamId: 13 });
    quiet.control.endRecording({ outcome: "ended", segments: 3, streamId: 13 });

    assert.equal(logCount(quiet.logEntries, "info", "HKSV: transmitted"), 0, "the log option off tells nothing");

    const switchedOff = buildDelegate();

    switchedOff.host.hints.logHksv = true;
    switchedOff.control.startRecording({ streamId: 14 });

    assert.equal(switchedOff.delegate.isRecordingTransmitting, true, "the vacuity guard: the recording is in flight as the switch turns off");

    switchedOff.host.hksvRecording.abort();
    publishRecordingEnded(switchedOff, { streamId: 14 });
    switchedOff.control.endRecording({ outcome: "ended", segments: 3, streamId: 14 });

    assert.equal(logCount(switchedOff.logEntries, "info", "HKSV: transmitted"), 0, "and neither does the camera's recording switch off");
  });

  test("recording turned off while the camera is away closes the deferral, and the camera's return and its served stream's delivery write no started line",
    async () => {

      const target = buildDelegate({ selection: TIMESHIFTED });

      switchRecording(target.control, true);
      target.host.isOnline = false;
      target.delegate.noteSourceChanged();

      assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "the camera going away pauses event footage");

      switchRecording(target.control, false);
      target.host.isOnline = true;
      target.delegate.noteSourceChanged();

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();

      assert.equal(lines(target.logEntries, "info", DELEGATE_LINES.recordingResumed).length + logCount(target.logEntries, "debug", DELEGATE_LINES.recordingResumed), 0,
        "nothing waits to record, so nothing is said to resume");
    });

  test("a later demand on the served tier after the acknowledgment acknowledges nothing more", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);

    const first = demandWithFeed(target, 0);

    first.feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [TIMESHIFTED_ACKNOWLEDGMENT], "the served stream's first segment acknowledges recording");

    first.stream.release();

    const second = demandWithFeed(target, 0);

    second.feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [TIMESHIFTED_ACKNOWLEDGMENT],
      "and the next demand's first segment acknowledges nothing more");
  });

  test("a first segment on a recorded tier other than the served one acknowledges nothing, and the served tier's first segment still does", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);

    const medium = demandWithFeed(target, 1);

    medium.feed.push(segment());
    await settle();

    assert.deepEqual([ medium.stream.tier.use, medium.stream.events.length ], [ "both", 1 ], "the vacuity guard: the delegate wrote the recorded Medium's segment");
    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 0, "a recorded tier other than the served one acknowledges nothing as it delivers");

    demandWithFeed(target, 0).feed.push(segment());
    await settle();

    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 1, "and the served tier's acknowledges recording once");
  });

  /* A recorded tier other than the served one readies nothing as it delivers first, and its demand's end clears no readiness the served tier's delivery set: Low
   * delivers first and ends with recording owed, the served High's delivery then acknowledges recording, and Low delivering and ending again leaves High ready, which
   * recording turning on again acknowledges at once.
   */
  test("a recorded tier other than the served one delivering first and then ending neither readies recording nor clears the served tier's readiness", async () => {

    const target = buildDelegate({ selection: TIMESHIFTED });

    switchRecording(target.control, true);

    const low = demandWithFeed(target, 2);

    low.feed.push(segment());
    await settle();
    low.stream.release();
    await settle();

    assert.deepEqual([ low.stream.tier.use, low.stream.events.length ], [ "both", 1 ], "the vacuity guard: the delegate wrote the recorded Low's segment");
    assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGED), 0, "Low delivering first and ending acknowledges nothing");

    demandWithFeed(target, 0).feed.push(segment());
    await settle();

    assert.deepEqual(lines(target.logEntries, "info", ACKNOWLEDGED), [TIMESHIFTED_ACKNOWLEDGMENT], "the served High's delivery acknowledges recording once");

    const again = demandWithFeed(target, 2);

    again.feed.push(segment());
    await settle();
    again.stream.release();
    await settle();
    switchRecording(target.control, false);
    switchRecording(target.control, true);

    assert.equal(logCount(target.logEntries, "info", TIMESHIFTED_ACKNOWLEDGMENT), 2,
      "and Low ending again leaves High ready, which recording turning on acknowledges at once");
  });

  // The stack's recording events name every tier the camera records, in the sensor's order, and the delegate reads a recording by its stream.
  test("a recording's start and end name every tier the camera records, and the recording is in flight between them", () => {

    const target = buildDelegate({ selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["LOW"] }) });
    const events: [ string, readonly number[] ][] = [];

    target.control.on("recording-started", (start: CameraRecordingStart) => events.push([ "started", start.tierIds ]));
    target.control.on("recording-ended", (end: CameraRecordingEnd) => events.push([ "ended", end.tierIds ]));
    target.control.startRecording({ streamId: 30 });

    assert.equal(target.delegate.isRecordingTransmitting, true, "the recording is in flight");

    target.control.endRecording({ outcome: "ended", segments: 1, streamId: 30 });

    assert.deepEqual(events, [ [ "started", [ 1, 2 ] ], [ "ended", [ 1, 2 ] ] ],
      "each event names Medium and Low, the tiers the camera records, and not High, viewed alone");
    assert.equal(target.delegate.isRecordingTransmitting, false, "and its end releases it");
  });

  // The stack asks the recording options whether to record before it answers a hub's open, and a recording they decline is refused with no event at all.
  test("a recording the camera's recording switch declines starts nothing, and one it allows starts", () => {

    const declined = buildDelegate();

    declined.host.hints.hksvRecordingIndicator = true;
    declined.host.hksvRecording.abort();
    declined.control.startRecording({ streamId: 15 });

    assert.equal(declined.delegate.isRecordingTransmitting, false, "a declined recording is not in flight");
    assert.deepEqual(declined.host.setStatusLedCalls, [], "and lights nothing");

    const allowed = buildDelegate();

    allowed.host.hints.hksvRecordingIndicator = true;
    allowed.control.startRecording({ streamId: 16 });

    assert.equal(allowed.delegate.isRecordingTransmitting, true, "a recording the switch allows is in flight");
    assert.deepEqual(allowed.host.setStatusLedCalls, [true], "and lights the status light");
  });

  /* The camera's recording switch turning off aborts the signal each recording was answered with, which ends the recording in flight with the outcome aborted in the
   * microtask after the abort, darkens the status light it lit and writes no line, since the switch's own line tells it, and declines every later recording until the
   * switch turns on again, which answers the next one with a fresh signal.
   */
  test("the recording switch turning off ends the recording in flight with no line and declines later ones, and turning on again records the next one", async () => {

    const target = buildDelegate();
    const outcomes: CameraRecordingEnd["outcome"][] = [];

    target.host.hints.hksvRecordingIndicator = true;
    target.control.on("recording-ended", (end: CameraRecordingEnd) => outcomes.push(end.outcome));
    target.control.startRecording({ streamId: 40 });
    target.host.statusLed = true;

    assert.equal(target.delegate.isRecordingTransmitting, true, "the vacuity guard: the recording is in flight");

    const mark = target.logEntries.length;

    target.host.hksvRecording.abort();

    assert.equal(target.delegate.isRecordingTransmitting, true, "nothing ends inside the abort");

    await settle();

    assert.deepEqual(outcomes, ["aborted"], "the recording ends with the outcome aborted");
    assert.equal(target.delegate.isRecordingTransmitting, false, "and nothing is in flight");
    assert.deepEqual(target.host.setStatusLedCalls, [ true, false ], "the status light the recording lit darkens");
    assert.deepEqual(target.logEntries.slice(mark).filter(({ level }) => level !== "debug").map((entry) => formatLogEntry(entry)), [],
      "and the end writes no line");

    target.control.startRecording({ streamId: 41 });

    assert.equal(target.delegate.isRecordingTransmitting, false, "a later recording is declined while the switch is off");

    target.host.hksvRecording = new AbortController();
    target.control.startRecording({ streamId: 42 });

    assert.equal(target.delegate.isRecordingTransmitting, true, "and the switch turning on again records the next one");

    await settle();

    assert.deepEqual([ outcomes, target.delegate.isRecordingTransmitting ], [ ["aborted"], true ], "which the aborted signal leaves running");
  });
});

/* A camera that buffers no tier records each tier on demand, its served tier among them, which has its stream started only for a recording or a view and leaves the
 * served tier reading ready from the source rather than from that stream: recording turning on is acknowledged at once while the source reads available and owed
 * otherwise, an owed acknowledgment and paused event footage are written as the source turns available, and a segment of the served tier writes neither. No
 * acknowledgment carries a marker.
 */
describe("the tier delegate recording on demand", () => {

  // Every quality viewed and recorded with the timeshift option off, which keeps nothing running and records every tier on demand.
  const ON_DEMAND: TierSelection = makeTierSelection();

  // The acknowledgment a camera recording on demand writes at the defaults, every recorded tier named and none marked.
  const ACKNOWLEDGMENT = ACKNOWLEDGED + "1920x1080@30fps (High, 4 Mbps), 1280x720@25fps (Medium, 1.5 Mbps), 640x360@15fps (Low, 300 kbps).";

  test("every tier records on demand with no prebuffer stated, the sensor and the recording switch as on every camera, and no tier is kept running",
    () => {

      const { control, host } = buildDelegate({ selection: ON_DEMAND });
      const capabilities = control.options?.cameraCapabilities;
      const recording = capabilities?.recording;

      assert.ok(capabilities && (recording !== undefined) && (recording !== false), "the controller was built for the stack, with recording options");
      assert.deepEqual(sensorUses(control), [ { id: 0, recordOnDemand: true, use: "both" }, { id: 1, recordOnDemand: true, use: "both" },
        { id: 2, recordOnDemand: true, use: "both" } ], "every tier is viewed and recorded on demand, and no tier is marked to keep running, the served one among them");
      assert.deepEqual([ "mode" in recording, "prebuffer" in recording ], [ false, false ], "and the recording option carries no mode and no prebuffer");
      assert.deepEqual(capabilities.videoSensors.map(({ uuid }) => uuid), [recording.sensorUUID], "it names the camera's sensor");

      const shouldRecord = recording.shouldRecord;

      assert.ok(shouldRecord, "the recording options carry the plugin's recording switch");

      const start = { sensorUUID: "sensor", streamId: 1, tierIds: [ 0, 1, 2 ] as const };

      assert.equal(shouldRecord(start), host.hksvRecordingSignal, "a camera answers each recording with the signal it holds for its recording switch");
    });

  /* The delegate reads every tier's supply and the served tier from the description it builds the controller with, which the timeshift list decides: each
   * timeshifted tier is buffered and kept running, every other tier is on demand, and the served tier is the best buffered one, or the best where none is. The
   * sensor's supply marks and the tiers HAP-NodeJS keeps running therefore always agree, the prebuffer is stated exactly where a tier is buffered, and the
   * acknowledgment names every recorded tier, the served one first, each led by the film frames exactly where it is buffered: written at once where the served tier
   * is on demand, and once the served stream delivers where it is buffered. Low alone timeshifted serves Low, though High and Medium are recorded too.
   */
  test("a camera records every tier, buffering each the timeshift list names with the prebuffer, and acknowledges each, marked where it is buffered",
    async () => {

      const every = [ "HIGH", "MEDIUM", "LOW" ] as const;
      const LOW_ACKNOWLEDGMENT = ACKNOWLEDGED + MARK + "640x360@15fps (Low, 300 kbps), 1920x1080@30fps (High, 4 Mbps), 1280x720@25fps (Medium, 1.5 Mbps).";
      const EVERY_ACKNOWLEDGMENT = ACKNOWLEDGED + MARK + "1920x1080@30fps (High, 4 Mbps), " + MARK + "1280x720@25fps (Medium, 1.5 Mbps), " + MARK +
        "640x360@15fps (Low, 300 kbps).";
      const LOW_OVER_MEDIUM_ACKNOWLEDGMENT = ACKNOWLEDGED + MARK + "640x360@15fps (Low, 300 kbps), 1280x720@25fps (Medium, 1.5 Mbps).";
      const cases: { buffered: number[]; label: string; line: string; recorded: number[]; selection: TierSelection; servedId: number }[] = [

        { buffered: [], label: "the timeshift option off", line: ACKNOWLEDGMENT, recorded: [ 0, 1, 2 ], selection: makeTierSelection(), servedId: 0 },
        { buffered: [], label: "an emptied timeshift list", line: ACKNOWLEDGMENT, recorded: [ 0, 1, 2 ], selection: makeTierSelection({ timeshift: [] }), servedId: 0 },
        { buffered: [0], label: "High listed", line: TIMESHIFTED_ACKNOWLEDGMENT, recorded: [ 0, 1, 2 ], selection: TIMESHIFTED, servedId: 0 },
        { buffered: [2], label: "Low alone listed", line: LOW_ACKNOWLEDGMENT, recorded: [ 0, 1, 2 ], selection: LOW_SERVED, servedId: 2 },
        { buffered: [ 0, 1, 2 ], label: "every quality listed", line: EVERY_ACKNOWLEDGMENT, recorded: [ 0, 1, 2 ], selection: makeTierSelection({ timeshift: every }),
          servedId: 0 },
        { buffered: [1], label: "Medium the best used and listed", line: MEDIUM_ACKNOWLEDGMENT, recorded: [ 1, 2 ],
          selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["MEDIUM"], view: [ "MEDIUM", "LOW" ] }), servedId: 1 },
        { buffered: [2], label: "Medium the best used and Low listed", line: LOW_OVER_MEDIUM_ACKNOWLEDGMENT, recorded: [ 1, 2 ],
          selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["LOW"], view: [ "MEDIUM", "LOW" ] }), servedId: 2 }
      ];

      for(const { buffered, label, line, recorded, selection, servedId } of cases) {

        const target = buildDelegate({ selection });
        const recording = target.control.options?.cameraCapabilities.recording;

        assert.ok((recording !== undefined) && (recording !== false), label + ": the vacuity guard: the controller was built with recording options");
        assert.deepEqual(sensorUses(target.control), recorded.map((id) => (buffered.includes(id) ? { id, keepRunning: true, use: "both" } :
          { id, recordOnDemand: true, use: "both" })), label + ": every tier is viewed and recorded, each timeshifted one kept running and buffered and every other " +
          "on demand");
        assert.equal(recording.prebuffer, (buffered.length > 0) ? PROTECT_HKSV_PREBUFFER : undefined,
          label + ": the prebuffer is stated exactly where a tier is buffered");
        assert.equal("mode" in recording, false, label + ": and no mode is named");

        switchRecording(target.control, true);

        assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), buffered.includes(servedId) ? [] : [line],
          label + ": recording turning on is acknowledged at once where the served tier is on demand alone, a buffered served tier's stream not yet delivered");

        demandWithFeed(target, servedId).feed.push(segment());
        // eslint-disable-next-line no-await-in-loop -- Each camera's served stream delivers in turn.
        await settle();

        assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [line], label + ": and the acknowledgment names every recorded tier once, the served one first, " +
          "each led by the film frames exactly where it is buffered");
      }
    });

  test("recording turning on while the source reads available is acknowledged at once and unmarked, and a segment of the served tier writes nothing more",
    async () => {

      const target = buildDelegate({ selection: ON_DEMAND });

      assert.equal(lines(target.logEntries, "info", "HKSV: ").length, 0, "the source stated available as the delegate is built writes nothing");

      switchRecording(target.control, true);

      assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ACKNOWLEDGMENT], "recording turning on acknowledges it at once, unmarked");

      const { feed } = demandWithFeed(target, 0);

      feed.push(segment());
      feed.push(segment());
      await settle();

      assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ACKNOWLEDGMENT], "the served tier's stream acknowledges nothing more");

      switchRecording(target.control, false);
      switchRecording(target.control, true);

      assert.equal(logCount(target.logEntries, "info", ACKNOWLEDGMENT), 2, "and recording turning on again acknowledges it again at once");
    });

  // The source recovering or away leaves the served tier unready, and only the source reading available again writes what recording turning on owed.
  for(const label of [ "recovering", "away" ] as const) {

    // Move the row's fact: the controller's connection for a recovering source, and the camera's connection for an absent one.
    const reach = (target: BuiltDelegate, reachable: boolean): void => {

      if(label === "recovering") {

        target.nvr.client.connection.isHealthy = reachable;

        return;
      }

      target.host.isOnline = reachable;
    };

    test("recording turning on while the source reads " + label + " owes the acknowledgment, written once as the source reads available", () => {

      const target = buildDelegate({ selection: ON_DEMAND });

      reach(target, false);
      target.delegate.noteSourceChanged();
      switchRecording(target.control, true);

      assert.equal(lines(target.logEntries, "info", "HKSV: ").length, 0, "nothing is acknowledged while the source reads " + label);

      target.delegate.noteSourceChanged();

      assert.equal(lines(target.logEntries, "info", "HKSV: ").length, 0, "nor at a note that leaves it " + label);

      reach(target, true);
      target.delegate.noteSourceChanged();
      target.delegate.noteSourceChanged();

      assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ACKNOWLEDGMENT], "the source reading available acknowledges it once, unmarked");
      assert.deepEqual(target.control.sourceStates.slice(-3), [ label, "available", "available" ], "the vacuity guard: the stack took each statement");
    });
  }

  /* HAP-NodeJS reads a source stated recovering after away as back in service, where a view can raise the served tier, and the readiness waits for available. The
   * row owes the acknowledgment while the controller's connection recovers, pauses the footage as the camera goes offline, and brings the camera back while the
   * connection still recovers, where a view's segment of the served tier arrives.
   */
  test("a segment of the served tier writes neither an owed acknowledgment nor paused footage's resume, and the source reading available writes each once",
    async () => {

      const target = buildDelegate({ selection: ON_DEMAND });

      target.nvr.client.connection.isHealthy = false;
      target.delegate.noteSourceChanged();
      switchRecording(target.control, true);
      target.host.isOnline = false;
      target.delegate.noteSourceChanged();

      assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "the camera going offline with recording on pauses its footage");

      target.host.isOnline = true;
      target.delegate.noteSourceChanged();

      const { feed, stream } = demandWithFeed(target, 0);

      feed.push(segment());
      await settle();

      assert.deepEqual([ stream.tier.use, stream.events.length ], [ "both", 1 ], "the vacuity guard: the delegate wrote the served tier's segment");
      assert.equal(lines(target.logEntries, "info", "HKSV: ").length, 0, "and the segment writes neither line");

      target.nvr.client.connection.isHealthy = true;
      target.delegate.noteSourceChanged();

      assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ DELEGATE_LINES.recordingResumed, ACKNOWLEDGMENT ],
        "the source reading available resumes the footage and then acknowledges recording, each once");
      assert.deepEqual(target.control.sourceStates, [ "available", "recovering", "away", "recovering", "available" ],
        "the vacuity guard: the stack took each statement in turn");
    });

  test("recording turning off clears the owed acknowledgment, and the source reading available afterward writes none", () => {

    const target = buildDelegate({ selection: ON_DEMAND });

    target.nvr.client.connection.isHealthy = false;
    target.delegate.noteSourceChanged();
    switchRecording(target.control, true);
    switchRecording(target.control, false);
    target.nvr.client.connection.isHealthy = true;
    target.delegate.noteSourceChanged();

    assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [DELEGATE_LINES.recordingDisabled],
      "recording turning off writes the disable line, and the source reading available afterward acknowledges nothing");
  });

  test("a camera offline with recording on pauses its event footage at warn and resumes it at info as the source reads available, with no stream running", () => {

    const target = buildDelegate({ selection: ON_DEMAND });

    switchRecording(target.control, true);
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "the camera going offline pauses its event footage");

    target.host.isOnline = true;
    target.delegate.noteSourceChanged();
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "info", DELEGATE_LINES.recordingResumed), 1, "the source reading available resumes it once at info");
    assert.equal(target.control.streams.length, 0, "with no stream of any tier running");
    assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ ACKNOWLEDGMENT, DELEGATE_LINES.recordingResumed ],
      "recording turning on was acknowledged at once, and nothing more is written");
  });

  test("a statement the stack refuses writes neither paused footage's resume nor an owed acknowledgment, and the next statement it takes writes each once", () => {

    const target = buildDelegate({ selection: ON_DEMAND });
    const update = target.control.updateSourceState.bind(target.control);

    target.nvr.client.connection.isHealthy = false;
    target.delegate.noteSourceChanged();
    switchRecording(target.control, true);
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "the camera going offline with recording on pauses its footage");

    target.control.updateSourceState = (): void => {

      throw new Error("An invented stack fault.");
    };

    target.host.isOnline = true;
    target.nvr.client.connection.isHealthy = true;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "error", "Unable to update the camera's state in HomeKit: An invented stack fault."), 1, "the refusal is told at error");
    assert.equal(lines(target.logEntries, "info", "HKSV: ").length, 0, "and the refused statement writes neither");

    target.control.updateSourceState = update;
    target.host.isOnline = false;
    target.delegate.noteSourceChanged();
    target.host.isOnline = true;
    target.delegate.noteSourceChanged();

    assert.equal(logCount(target.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "the pause still open is not told again");
    assert.deepEqual(lines(target.logEntries, "info", "HKSV: "), [ DELEGATE_LINES.recordingResumed, ACKNOWLEDGMENT ],
      "the next statement of available the stack takes resumes the footage and acknowledges recording, each once");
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
      assert.equal(logCount(unadopted.logEntries, "warn", "unavailable until") + logCount(unadopted.logEntries, "debug", "unavailable until"), 0, "with no pause line");

      const disconnected = buildDelegate();

      switchRecording(disconnected.control, true);
      disconnected.host.isOnline = false;
      disconnected.delegate.noteSourceChanged();

      assert.equal(disconnected.control.sourceStates.at(-1), "away", "a disconnected camera is stated away");
      assert.equal(logCount(disconnected.logEntries, "warn", DELEGATE_LINES.recordingPausedCamera), 1, "and pauses event footage at warn");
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
      target.control.startRecording({ streamId: 21 });
      target.host.statusLed = true;
      target.host.isOnline = false;
      target.delegate.noteSourceChanged();

      assert.equal(target.delegate.isRecordingTransmitting, false, label + ": the note ended the recording");
      assert.deepEqual(target.host.setStatusLedCalls, [ true, false ], label + ": which darkened the status light");
      assert.equal(endedEarlyLines(target.logEntries).length, 0, label + ": and wrote no ended-early line");
    }
  });

  test("a codec leaving HEVC during a recording ends it inside the note, which writes the codec lines and no ended-early line, with recording on or off", () => {

    for(const recording of [ true, false ]) {

      const target = buildDelegate();
      const label = recording ? "with recording on" : "with recording off";

      switchRecording(target.control, recording);
      target.control.startRecording({ streamId: 22 });
      target.host.ufp = { ...target.host.ufp, videoCodec: "h264" };
      target.host.videoCodecName = "H.264";
      target.delegate.noteSourceChanged();

      assert.equal(target.delegate.isRecordingTransmitting, false, label + ": the note ended the recording");
      assert.deepEqual(lines(target.logEntries, "warn", "video codec"), [TIER_LINES.codecLeft.replace("%s", "H.264") + " " + TIER_LINES.codecUnavailable],
        label + ": the codec lines are written once");
      assert.equal(endedEarlyLines(target.logEntries).length, 0, label + ": with no ended-early line");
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
    allowed.control.startRecording({ streamId: 23 });
    allowed.control.unpublish();

    assert.equal(allowed.delegate.isRecordingTransmitting, false, "the unpublish ended the recording");
    assert.deepEqual(allowed.control.sourceStates, ["available"], "stating nothing of the source");
    assert.equal(endedEarlyLines(allowed.logEntries).length, 0, "and a recording HomeKit still allows writes no ended-early line");

    const stopped = buildDelegate();

    switchRecording(stopped.control, true);
    stopped.control.startRecording({ streamId: 24 });
    switchRecording(stopped.control, false);
    stopped.control.unpublish();

    assert.deepEqual(endedEarlyLines(stopped.logEntries), [[ "info", "HKSV: stopped sending event footage. HomeKit no longer allows this camera to record." ]],
      "one HomeKit stopped allowing writes the line once, at info");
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

  // The recording the real controller settled, with each recorded tier's prebuffer as an identifier and prebuffer pair, which a row compares as plain values, or
  // null for a controller that records nothing.
  const settledRecording = (controller: ProtectTierDelegate["controller"]): Nullable<{ prebuffers: [ number, number ][]; served: number; tierIds: number[] }> => {

    const settled = settledTierRecording(controller);

    return settled ? { prebuffers: [...settled.prebuffers], served: settled.served, tierIds: [...settled.tierIds] } : null;
  };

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

  /* HAP-NodeJS records each tier whose use is 'both' or 'record', and hands each stream of a tier to the delegate stating its use as the camera settled it. The
   * accessory here is never published, which leaves the camera out of service, and the row hands the controller a published context itself, as HAP's accessory hands
   * one at its publish, which brings the camera into service and raises each tier HAP-NodeJS keeps running.
   */
  test("the real controller takes a sensor whose best used tier is Medium, buffers Medium and keeps it running where the timeshift list names it, and hands its " +
    "stream to the delegate stating its use", { skip: REAL_TIER_STACK_SKIP }, async () => {

    const { accessory, controller: abort, host } = makeTestCameraHost();

    accessory.addService(new hap.Service.MotionSensor("Real Camera"));
    host.hints.tierSelection = makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["MEDIUM"], view: [ "MEDIUM", "LOW" ] });
    host.ufp = makeCameraConfig({ channels: CHANNELS, featureFlags: { hasMic: true }, videoCodec: "h265" });
    host.videoCodecName = "HEVC";

    const profiles = CHANNELS.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
      url: "rtsps://real.test/" + channel.id.toString() }));
    const delegate = new ProtectTierDelegate(host, { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) });
    const demanded: TierStream[] = [];
    const started = delegate.tierDemandStarted.bind(delegate);
    const information = accessory.getService(hap.Service.AccessoryInformation);

    assert.ok(information instanceof hap.Service.AccessoryInformation, "the vacuity guard: the accessory carries its Accessory Information service");

    // Each stream HAP-NodeJS hands the delegate is noted on its way in.
    delegate.tierDemandStarted = (stream: TierStream): void => {

      demanded.push(stream);
      started(stream);
    };

    accessory.configureController(delegate.controller);
    delegate.controller.handleAccessoryContext({ accessoryInformation: information, accessoryUUID: accessory.UUID, published: true });
    await settle();

    assert.deepEqual(demanded.map(({ tier: { id, recordOnDemand, use } }) => ({ id, recordOnDemand, use })), [{ id: 1, recordOnDemand: false, use: "both" }],
      "the controller took Medium buffered, the one tier it keeps running, and hands its stream viewed and recorded");
    assert.deepEqual(settledRecording(delegate.controller), { prebuffers: [ [ 1, PROTECT_HKSV_PREBUFFER ], [ 2, 0 ] ], served: 1, tierIds: [ 1, 2 ] },
      "it records Medium buffered and Low on demand, and serves Medium");
    assert.equal(expectAt(host.livestreamCalls, 0, "the delegate opened the tier's livestream").channelProfile.channel.name, "Medium",
      "on the channel named Medium");

    delegate.shutdown();
    accessory.removeController(delegate.controller);
    abort.abort();
  });

  /* HAP-NodeJS's constructor throws a TypeError for a sensor it refuses, which a delegate built here would carry out of the row. The accessory is published by hand
   * as in the row before, which raises each tier HAP-NodeJS keeps running: each tier the camera marks to keep running, viewed alone or recorded too, while a buffered
   * tier recorded
   * alone is held only while HomeKit allows recording, which no hub has turned on here. Each stream states its tier's use and whether it records on demand, and the
   * recording HAP-NodeJS settles buffers exactly the recorded tiers the timeshift list names, serving the best buffered one or the best where none is.
   */
  test("the real controller records each tier the description records, buffering the ones the timeshift list names, and keeps running the viewed ones it names, " +
    "each stating its use", { skip: REAL_TIER_STACK_SKIP }, async () => {

    const cases: { expected: { id: number; recordOnDemand: boolean; use: string }[]; label: string; prebuffers: [ number, number ][]; selection: TierSelection;
      served: number; }[] = [

      { expected: [], label: "the timeshift option off", prebuffers: [ [ 0, 0 ], [ 1, 0 ], [ 2, 0 ] ], selection: makeTierSelection(), served: 0 },
      { expected: [{ id: 2, recordOnDemand: false, use: "both" }], label: "Low alone listed", prebuffers: [ [ 0, 0 ], [ 1, 0 ], [ 2, PROTECT_HKSV_PREBUFFER ] ],
        selection: LOW_SERVED, served: 2 },
      { expected: [], label: "High and Medium recorded alone, High listed", prebuffers: [ [ 0, PROTECT_HKSV_PREBUFFER ], [ 1, 0 ], [ 2, 0 ] ],
        selection: makeTierSelection({ timeshift: ["HIGH"], view: ["LOW"] }), served: 0 },
      { expected: [{ id: 0, recordOnDemand: false, use: "view" }], label: "High and Medium viewed alone, High listed", prebuffers: [[ 2, 0 ]],
        selection: makeTierSelection({ record: ["LOW"], timeshift: ["HIGH"] }), served: 2 }
    ];

    for(const { expected, label, prebuffers, selection, served } of cases) {

      const { accessory, controller: abort, host } = makeTestCameraHost();

      accessory.addService(new hap.Service.MotionSensor("Real Camera"));
      host.hints.tierSelection = selection;
      host.ufp = makeCameraConfig({ channels: CHANNELS, featureFlags: { hasMic: true }, videoCodec: "h265" });
      host.videoCodecName = "HEVC";

      const profiles = CHANNELS.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
        url: "rtsps://real.test/" + channel.id.toString() }));
      const delegate = new ProtectTierDelegate(host, { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) });
      const demanded: TierStream[] = [];
      const started = delegate.tierDemandStarted.bind(delegate);
      const information = accessory.getService(hap.Service.AccessoryInformation);

      assert.ok(information instanceof hap.Service.AccessoryInformation, label + ": the vacuity guard: the accessory carries its Accessory Information service");

      // Each stream HAP-NodeJS hands the delegate is noted on its way in.
      delegate.tierDemandStarted = (stream: TierStream): void => {

        demanded.push(stream);
        started(stream);
      };

      accessory.configureController(delegate.controller);
      delegate.controller.handleAccessoryContext({ accessoryInformation: information, accessoryUUID: accessory.UUID, published: true });
      // eslint-disable-next-line no-await-in-loop -- Each camera is published in turn.
      await settle();

      assert.deepEqual(demanded.map(({ tier: { id, recordOnDemand, use } }) => ({ id, recordOnDemand, use })), expected,
        label + ": the controller keeps running only the viewed tiers the list names, leaving every other tier to a recording or a view");
      assert.deepEqual(settledRecording(delegate.controller), { prebuffers, served, tierIds: prebuffers.map(([id]) => id) },
        label + ": and it records each recorded tier, buffered where the list names it, serving the best buffered one or the best where none is");

      delegate.shutdown();
      accessory.removeController(delegate.controller);
      abort.abort();
    }
  });

  /* HAP-NodeJS settles the served tier for itself, the best buffered recorded tier, or the best recorded tier where none is buffered, ranked by the most pixels and
   * then the higher advertised bitrate in kbps, the earlier advertised tier deciding a tie, and exports it nowhere. HBUP's description answers the served tier it
   * mirrors, which readiness, the acknowledgment, urgency and the footage problems read, and each case reads both: every selection the timeshift list makes, a pair
   * of channels of one size whose bitrates differ, and pairs whose bitrates round to one kbps, which HBUP's rank and the advertised order decide alike.
   */
  test("the real controller serves the tier HBUP's description names as served, across the selections, an equal-size pair and a kbps-rounding tie",
    { skip: REAL_TIER_STACK_SKIP }, () => {

      const every = [ "HIGH", "MEDIUM", "LOW" ] as const;
      const onDemand = makeTierSelection();
      const pair = (high: { bitrate: number; id: number }, medium: { bitrate: number; id: number }): ProtectCameraChannelConfig[] => [
        { ...makeChannel({ fps: 30, height: 720, id: high.id, name: "High", width: 1280 }), bitrate: high.bitrate },
        { ...makeChannel({ fps: 30, height: 720, id: medium.id, name: "Medium", width: 1280 }), bitrate: medium.bitrate } ];
      const cases: { channels: ProtectCameraChannelConfig[]; label: string; selection: TierSelection; served: number }[] = [

        { channels: CHANNELS, label: "the timeshift option off", selection: onDemand, served: 0 },
        { channels: CHANNELS, label: "an emptied list", selection: makeTierSelection({ timeshift: [] }), served: 0 },
        { channels: CHANNELS, label: "High listed", selection: TIMESHIFTED, served: 0 },
        { channels: CHANNELS, label: "Low listed", selection: LOW_SERVED, served: 2 },
        { channels: CHANNELS, label: "every quality listed", selection: makeTierSelection({ timeshift: every }), served: 0 },
        { channels: CHANNELS, label: "High recorded alone and Low listed", selection: makeTierSelection({ timeshift: ["LOW"], view: [ "MEDIUM", "LOW" ] }), served: 2 },
        { channels: CHANNELS, label: "High viewed alone and listed", selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["HIGH"] }), served: 1 },
        { channels: pair({ bitrate: 1500000, id: 0 }, { bitrate: 2000000, id: 1 }), label: "an equal-size pair", selection: onDemand, served: 1 },
        { channels: pair({ bitrate: 1500000, id: 0 }, { bitrate: 2000000, id: 1 }), label: "an equal-size pair with the lesser bitrate listed",
          selection: TIMESHIFTED, served: 0 },
        { channels: pair({ bitrate: 1500400, id: 0 }, { bitrate: 1500200, id: 1 }), label: "a pair rounding to one kbps", selection: onDemand, served: 0 },
        { channels: pair({ bitrate: 1500200, id: 0 }, { bitrate: 1500400, id: 1 }), label: "a pair rounding to one kbps, the higher bitrate the higher identifier",
          selection: onDemand, served: 1 },
        { channels: pair({ bitrate: 1500000, id: 1 }, { bitrate: 1500000, id: 0 }), label: "a pair of one bitrate", selection: onDemand, served: 0 }
      ];

      for(const { channels, label, selection, served } of cases) {

        const { accessory, controller: abort, host } = makeTestCameraHost();

        accessory.addService(new hap.Service.MotionSensor("Real Camera"));
        host.hints.tierSelection = selection;
        host.ufp = makeCameraConfig({ channels, featureFlags: { hasMic: true }, videoCodec: "h265" });
        host.videoCodecName = "HEVC";

        const profiles = channels.map((channel) => ({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ] as [number, number, number],
          url: "rtsps://real.test/" + channel.id.toString() }));
        const delegate = new ProtectTierDelegate(host, { audioFormat: null, probe: null, profiles, resolutions: profiles.map(({ resolution }) => resolution) });
        const description = describeTierSensor({ channels, hap, parentChannels: null, selection, uuid: "00000000-0000-4000-8000-000000000001" });
        const settled = settledRecording(delegate.controller);

        assert.equal(description.servedTierId, served, label + ": HBUP's description serves the tier the row names");
        assert.equal(settled?.served, served, label + ": and HAP-NodeJS serves the same tier");
        assert.deepEqual(settled.tierIds, description.sensor.tiers.filter(({ use }) => use !== "view").map(({ id }) => id),
          label + ": recording every tier the description records");

        delegate.shutdown();
        abort.abort();
      }
    });
});
