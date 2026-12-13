/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * tier-stack.test.ts: A real camera's choice of HAP-NodeJS's multi-tier camera stack, on a released host and on a stand-in host that carries the stack.
 *
 * The camera decides its stack once, at its first derivation that yields profiles: the stack where the host carries it, the record names HEVC and the camera can back
 * HomeKit Secure Video, and the single-tier camera stack otherwise. These rows build the REAL ProtectCamera against the doubles on both hosts and read what that
 * decision drives: which delegate the streaming-delegate factory builds, whether the derivation writes RTSP, probes the recording audio or sets a channel preference,
 * what a rebuild and a late capability do, which cameras carry the talkback start and publish a Speaker, the source notes at each edge of the camera and its package
 * camera, the membership reconcile's note among them, the status light and night vision writes the stack reports and the refusal an unavailable camera answers one
 * with, and the fallback to the single-tier camera stack where the stack refuses the camera. A row that reads the delegate production builds hands the factory double the
 * production factory. The stand-in host and the released host each go onto the API double before anything is built, since every owner copies `api.hap` as it is
 * constructed, and the rows that read HAP-NodeJS's own stack build on the HAP-NodeJS every suite loads and run in the local run alone.
 *
 * Every camera, channel and identifier here is invented.
 */
import type { Camera, ProtectCameraChannelConfig } from "unifi-protect";
import type { CameraVideoTierOptions, OperatingModeChange } from "@homebridge/hap-nodejs";
import { Characteristic, REAL_TIER_STACK_SKIP, Service, TestStateStore, makeProtectState, makeReleasedHost, makeTestAccessory,
  makeTierHost } from "../../testing.helpers.ts";
import { FfmpegCodecs, HAPStatus, parseFfmpegVersionParts } from "homebridge-plugin-utils";
import { ProtectReservedNames, packageCameraId } from "../../types.ts";
import { ProtectStreamingDelegate, streamingDelegateFactory } from "../../media/stream.ts";
import { TestCameraProjection, makeCameraConfig } from "../testing.helpers.ts";
import { TestLivestreamProcessFactory, formatLogEntry, hapStatus, logCount, settle, triggerSet } from "homebridge-plugin-utils/testing";
import type { TestProtectAccessory, TestStreamingDelegateFactory, TestTierController, TestTierHost } from "../../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { featureOptionCategories, featureOptions } from "../../options.ts";
import { makeTestNvr, restoreAccessories } from "../../nvr/testing.helpers.ts";
import { validOption, validOptionCategory } from "../../webui/option-scope.ts";
import type { Nullable } from "homebridge-plugin-utils";
import { PACKAGE_CHANNEL_NAME } from "../../media/resolution.ts";
import { PROTECT_HKSV_PREBUFFER } from "../../settings.ts";
import { ProtectCamera } from "./camera.ts";
import type { ProtectCameraPackage } from "./camera-package.ts";
import type { ProtectNvr } from "../../nvr/nvr.ts";
import { ProtectTierDelegate } from "../../media/stream-tier.ts";
import type { StreamingDelegateFactory } from "../../media/stream-delegate.ts";
import type { TestCameraFeatureFlags } from "../testing.helpers.ts";
import type { TestMqttClient } from "homebridge-plugin-utils/testing";
import type { TestProtectNvr } from "../../nvr/testing.helpers.ts";
import assert from "node:assert/strict";
import { configured } from "../device-base.ts";
import { makeChannel } from "../../camera.fixtures.ts";

// Invented channels, each with RTSP off, where a configuration that streams over RTSP on the single-tier camera stack must write the enable.
const CHANNELS: ProtectCameraChannelConfig[] = [

  { ...makeChannel({ fps: 30, height: 1080, id: 0, isRtspEnabled: false, name: "High", width: 1920 }), bitrate: 4000000 },
  { ...makeChannel({ fps: 30, height: 720, id: 1, isRtspEnabled: false, name: "Medium", width: 1280 }), bitrate: 1500000 },
  { ...makeChannel({ fps: 15, height: 360, id: 2, isRtspEnabled: false, name: "Low", width: 640 }), bitrate: 300000 }
];

// The same channels with RTSP on, the state a camera that has streamed over RTSP before carries.
const RTSP_CHANNELS = CHANNELS.map((channel) => ({ ...channel, isRtspEnabled: true }));

// A codec support with no hardware acceleration, which the FFmpeg options of each delegate a camera builds read.
const CODECS = FfmpegCodecs.fromState({ codecs: {}, cpuGeneration: 0, ffmpegExec: "ffmpeg", ffmpegVersion: "8.0", ffmpegVersionParts: parseFfmpegVersionParts("8.0"),
  gpuMem: 0, hostSystem: "macOS", hwAccels: new Set<string>(), verbose: false });

// An invented doorbell package channel beside them.
const PACKAGE_CHANNEL: ProtectCameraChannelConfig = { ...makeChannel({ fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 }), bitrate: 500000 };

// The options that make the single-tier camera stack stream over RTSP and set each channel preference, which the multi-tier camera stack's derivation reads none
// of.
const RTSP_AND_PINS = [ "Disable.Video.Timeshift.Livestream", "Enable.Video.Rtsp.Only=Medium", "Enable.Video.Timeshift.Only=Low" ];

// What a row holds of one camera it built.
interface BuiltCamera {

  abort: AbortController;
  camera: ProtectCamera;
  factory: TestStreamingDelegateFactory;
  id: string;
  logEntries: Parameters<typeof logCount>[0];
  mqtt: TestMqttClient;
  nvr: TestProtectNvr;
  projection: TestCameraProjection;
  store: TestStateStore;
  tier: TestTierHost | null;
}

// What a row's seeding reaches before its camera is built: the camera's own accessory, its record's identifier, the controller double and the store.
interface CameraSeeding {

  accessory: TestProtectAccessory;
  id: string;
  nvr: TestProtectNvr;
  store: TestStateStore;
}

// Every camera a row built, released after the row.
const cameras: BuiltCamera[] = [];

afterEach(() => {

  for(const { abort, camera } of cameras.splice(0)) {

    camera.cleanup();
    abort.abort();
  }
});

/* The stack a row's host carries: the stand-in host's, none on a released host, or the one the HAP-NodeJS every suite loads carries, HAP-NodeJS's own in the local
 * run and none in CI, which the rows that read HAP-NodeJS's own stack build on.
 */
type HostStack = "installed" | "none" | "stand-in";

/* Build a REAL ProtectCamera on the host a row names by the stack it carries. The camera can back HomeKit Secure Video by default and names the codec a row gives it,
 * and its controller holds the recording MQTT double, which a row reads the camera's topics from. A row that reads the delegate production builds asks for the
 * production factory, or hands one of its own, which the factory double hands every create. A row that needs the record or the accessories in a state of its own
 * before the camera is built seeds them, and a row that reads the RTSP-debug feed hands the factory its process is built through.
 */
async function buildCamera(options: { channels?: ProtectCameraChannelConfig[]; codec: string; featureFlags?: Partial<TestCameraFeatureFlags>;
  livestreamProcessFactory?: TestLivestreamProcessFactory; production?: StreamingDelegateFactory | true; seed?: (seeding: CameraSeeding) => void; stack: HostStack;
  userOptions?: string[]; withTier?: (tier: TestTierHost) => void; }): Promise<BuiltCamera> {

  const tier = (options.stack === "stand-in") ? makeTierHost() : null;
  const api = tier?.api ?? ((options.stack === "none") ? makeReleasedHost().api : null);
  const cameraConfig = makeCameraConfig({ channels: options.channels ?? RTSP_CHANNELS, featureFlags: { hasMotionDetection: true, ...options.featureFlags },
    mac: "0A0B0C000001", name: "Invented Camera", videoCodec: options.codec });
  const store = new TestStateStore(makeProtectState({ cameras: [cameraConfig] }));
  const { controller: abort, factory, logEntries, mqtt, nvr } = makeTestNvr({ codecSupport: CODECS, livestreamProcessFactory: options.livestreamProcessFactory,
    mqtt: true, sharedPlatform: api ? { accessories: [], api } : undefined, store, userOptions: options.userOptions });
  const projection = new TestCameraProjection(cameraConfig.id, store);

  assert.ok(mqtt, "the recording MQTT double is installed");

  if(options.production) {

    factory.production = (options.production === true) ? streamingDelegateFactory : options.production;
  }

  if(tier) {

    options.withTier?.(tier);
  }

  const accessory = makeTestAccessory("Invented Camera", cameraConfig.mac);

  options.seed?.({ accessory, id: cameraConfig.id, nvr, store });

  const camera = configured(new ProtectCamera(nvr as unknown as ProtectNvr, accessory, projection as unknown as Camera));
  const result = { abort, camera, factory, id: cameraConfig.id, logEntries, mqtt, nvr, projection, store, tier };

  cameras.push(result);
  await settle();

  return result;
}

// How many RTSP information subscriptions a built camera's controller holds, the doorbell's package camera's among them, since its topics share the doorbell's.
function rtspGets(built: Pick<BuiltCamera, "mqtt">): number {

  return built.mqtt.subscriptions.filter((subscription) => (subscription.kind === "get") && subscription.topic.endsWith("/rtsp/get")).length;
}

// The stand-in controller a tier delegate built, read from the delegate a camera holds.
function tierController(camera: { stream: unknown }): TestTierController {

  assert.ok(camera.stream instanceof ProtectTierDelegate, "the camera holds the tier delegate");

  return camera.stream.controller as unknown as TestTierController;
}

// Each tier of the sensor a camera's stand-in controller was built with, in the sensor's order: its identifier, its quality, its use, and each supply mark it
// states. Each tier is read through every member a tier states, since a tier read as the union narrows to never inside a check of a member its use refuses.
function tierUses(camera: { stream: unknown }): Pick<CameraVideoTierOptions, "id" | "keepRunning" | "quality" | "recordOnDemand" | "use">[] {

  const tiers: readonly CameraVideoTierOptions[] = tierController(camera).options?.cameraCapabilities.videoSensors[0]?.tiers ?? [];

  return tiers.map(({ id, keepRunning, quality, recordOnDemand, use }) => ({ id, ...((keepRunning === undefined) ? {} : { keepRunning }), quality,
    ...((recordOnDemand === undefined) ? {} : { recordOnDemand }), use }));
}

// The commands the camera's record took for one setting, each the payload the camera sent.
function commands(projection: TestCameraProjection, key: "ispSettings" | "ledSettings"): unknown[] {

  return projection.updateCalls.map(({ payload }) => payload).filter((payload) => (typeof payload === "object") && (payload !== null) && (key in payload));
}

describe("the streaming-delegate factory on both hosts", () => {

  test("an HEVC camera that can back HKSV gets the tier delegate where the host carries the stack, and the single-tier camera stack's delegate on a released " +
    "host", async () => {

    const stack = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const released = await buildCamera({ codec: "h265", production: true, stack: "none" });

    assert.ok(stack.factory.productionDelegates[0] instanceof ProtectTierDelegate, "the stand-in host builds the tier delegate");
    assert.equal(stack.camera.usesTierStack, true, "for a camera holding the tier decision");
    assert.ok(released.factory.productionDelegates[0] instanceof ProtectStreamingDelegate, "the released host builds the single-tier camera stack's delegate");
    assert.equal(released.camera.usesTierStack, false, "for a camera that decided the single-tier camera stack");
  });

  test("an H.264 or AV1 camera gets the single-tier camera stack's delegate on both hosts", async () => {

    for(const codec of [ "h264", "av1" ]) {

      for(const stack of [ "stand-in", "none" ] as const) {

        // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
        const { camera, factory } = await buildCamera({ codec, production: true, stack });

        assert.equal(factory.productionDelegates.length, 1, codec + " builds one delegate");
        assert.ok(factory.productionDelegates[0] instanceof ProtectStreamingDelegate, codec + ((stack === "stand-in") ? " on the stand-in host" : " on a released host"));
        assert.equal(camera.usesTierStack, false, codec + " decides the single-tier camera stack");
      }
    }
  });
});

describe("a camera on a released host", () => {

  test("an HEVC camera decides the single-tier camera stack, writes RTSP, probes and honors the channel preferences as an H.264 camera does", async () => {

    const outcomes = [];

    for(const codec of [ "h265", "h264" ]) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, factory, id, projection, store } = await buildCamera({ channels: CHANNELS, codec, stack: "none", userOptions: RTSP_AND_PINS });

      // The controller takes the enable, which the channels observer reads before the camera derives again.
      store.pushCameraPatch(id, { channels: RTSP_CHANNELS });
      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      await settle();

      outcomes.push({ delegates: factory.createCalls.length, probed: factory.createCalls[0]?.probe !== null, rtspDefault: camera.hints.rtspDefault,
        rtspWrites: projection.updateCalls.length, substrate: camera.selectSubstrateChannel()?.channel.id, substrateDefault: camera.hints.substrateDefault,
        tierStack: camera.usesTierStack });
    }

    assert.deepEqual(outcomes[0], { delegates: 1, probed: true, rtspDefault: "MEDIUM", rtspWrites: 1, substrate: 2, substrateDefault: "LOW", tierStack: false },
      "the HEVC camera writes RTSP, probes, sets each channel preference and stands on the single-tier camera stack");
    assert.deepEqual(outcomes[0], outcomes[1], "exactly as the H.264 camera does");
  });

  // A snapshot's livestream carries no buffer mark, so the RTSP-debug option never serves it: on a channel with RTSP on, a camera on the single-tier camera stack
  // hands it the controller's pooled livestream and builds no RTSP-debug process, where a request marked bufferBacked on the same channel takes the RTSP-debug feed.
  test("the RTSP-debug option serves a single-tier camera's buffer-backed requests and never a snapshot's livestream, which the controller's livestream serves",
    async () => {

      const livestreamProcessFactory = new TestLivestreamProcessFactory();
      const { camera, projection } = await buildCamera({ codec: "h264", livestreamProcessFactory, production: true, stack: "none",
        userOptions: ["Enable.Debug.Video.Timeshift.UseRtsp"] });
      const snapshot = camera.stream?.snapshotLivestream();

      assert.ok(camera.stream instanceof ProtectStreamingDelegate, "the vacuity guard: the camera stands on the single-tier camera stack's delegate");
      assert.ok(snapshot, "which names a snapshot's livestream");
      assert.equal(snapshot.channelProfile.channel.isRtspEnabled, true, "on a channel the RTSP-debug feed can dial");

      const processes = livestreamProcessFactory.createCalls.length;
      const pooled = projection.livestreamCalls.length;
      const subscription = camera.livestream(snapshot.channelProfile, snapshot.options);

      assert.equal(livestreamProcessFactory.createCalls.length, processes, "the snapshot's livestream builds no RTSP-debug process");
      assert.equal(projection.livestreamCalls.length, pooled + 1, "and the controller's pooled livestream serves it");

      const buffered = camera.livestream(snapshot.channelProfile, { ...snapshot.options, bufferBacked: true });

      assert.equal(livestreamProcessFactory.createCalls.length, processes + 1, "a request marked bufferBacked on the same channel takes the RTSP-debug feed");

      await subscription[Symbol.asyncDispose]();
      await buffered[Symbol.asyncDispose]();
    });
});

describe("a camera on a host carrying the stack", () => {

  test("an HEVC camera holds the tier decision, writes no RTSP, runs no probe, sets no channel preference and dials no RTSP", async () => {

    const { camera, factory, projection } = await buildCamera({ channels: CHANNELS, codec: "h265", stack: "stand-in", userOptions: RTSP_AND_PINS });
    const create = factory.createCalls[0];

    assert.equal(camera.usesTierStack, true, "the camera holds the tier decision");
    assert.equal(projection.updateCalls.length, 0, "no RTSP write");
    assert.equal(create?.probe, null, "no recording audio probe");
    assert.equal(create.audioFormat, null, "and no recording audio format");
    assert.deepEqual([ camera.hints.rtspDefault, camera.hints.substrateDefault ], [ undefined, undefined ], "no channel preference");
    assert.equal(camera.hasRtspStream, false, "no RTSP stream to dial");
    assert.equal(camera.selectChannel(1920, 1080, { bias: "nearest" }), null, "and no channel to dial");
  });

  test("a camera without motion detection stays on the single-tier camera stack", async () => {

    const { camera } = await buildCamera({ codec: "h265", featureFlags: { hasMotionDetection: false }, stack: "stand-in" });

    assert.equal(camera.usesTierStack, false, "a camera that cannot back HKSV decides the single-tier camera stack");
  });

  // The settings page cannot import the camera's rule, and the catalog's metadata restates the terms of it a camera's record answers, which this row holds to the
  // rule itself over each camera's own record, read as the page receives it, under the model key the controller gives a camera.
  test("the settings page offers each native streaming option on exactly the cameras whose record qualifies for the multi-tier camera stack", async () => {

    // Every option that serves a camera streaming natively alone, each offered where its category's gate and its own both pass.
    const natives = [ { category: "Video", option: "Stream.Native" }, { category: "Video", option: "Stream.View" }, { category: "Video", option: "Stream.Record" },
      { category: "Video", option: "Stream.Timeshift" } ]
      .map((name) => ({ category: featureOptionCategories.find((entry) => entry.name === name.category), label: name.category + "." + name.option,
        option: featureOptions[name.category]?.find((entry) => entry.name === name.option) }));
    const stands: boolean[] = [];

    for(const codec of [ "h265", "h264" ]) {

      for(const hasMotionDetection of [ true, false ]) {

        // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
        const { camera } = await buildCamera({ codec, featureFlags: { hasMotionDetection }, stack: "stand-in" });
        const record = { ...camera.ufp, modelKey: "camera" };

        for(const { category, label, option } of natives) {

          assert.ok(category && option, "the vacuity guard: the catalog carries " + label);
          assert.equal(validOptionCategory(record, category) && validOption(record, option), camera.usesTierStack, label + " on " + codec +
            (hasMotionDetection ? " with" : " without") + " motion detection: the page offers the option where the camera stands on the stack");
        }

        stands.push(camera.usesTierStack);
      }
    }

    assert.deepEqual(stands, [ true, false, false, false ], "the vacuity guard: the cases hold a camera that qualifies and one that fails each term");
  });

  test("the decision holds across a rebuild, on the multi-tier camera stack and on the single-tier camera stack", async () => {

    const onStack = await buildCamera({ codec: "h265", stack: "stand-in" });

    onStack.store.pushCameraPatch(onStack.id, { videoCodec: "h264" });
    onStack.store.pushCameraFeatureFlags(onStack.id, { hasSpeaker: true });
    await settle();

    assert.equal(onStack.factory.createCalls.length, 2, "the late speaker rebuilt the stub's controller");
    assert.equal(onStack.camera.usesTierStack, true, "and the rebuild kept the tier decision");
    assert.equal(onStack.factory.createCalls[1]?.probe, null, "deriving with no probe");
    assert.equal(onStack.projection.updateCalls.length, 0, "and no RTSP write");

    const onSingleTier = await buildCamera({ codec: "h264", stack: "stand-in" });

    onSingleTier.store.pushCameraPatch(onSingleTier.id, { videoCodec: "h265" });
    onSingleTier.store.pushCameraFeatureFlags(onSingleTier.id, { hasSpeaker: true });
    await settle();

    assert.equal(onSingleTier.factory.createCalls.length, 2, "the late speaker rebuilt the single-tier camera stack's controller");
    assert.equal(onSingleTier.camera.usesTierStack, false, "and a record that qualifies later stays on the single-tier camera stack until a restart");
  });

  test("a late speaker and a late doorbell rebuild nothing on the tier delegate", async () => {

    const { camera, factory, id, store, tier } = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const control = tierController(camera);

    store.pushCameraFeatureFlags(id, { hasSpeaker: true });
    await settle();
    store.pushCameraFeatureFlags(id, { isDoorbell: true });
    await settle();

    assert.equal(factory.productionDelegates.length, 1, "no second delegate is built");
    assert.equal(tier?.controllers.length, 1, "no second controller");
    assert.equal(control.removed, false, "and the first stays configured");
  });

  test("a speaker reported late on a camera on the stack is told once that a restart enables two-way audio, and no other camera is told", async () => {

    const RESTART_LINE = "Two-way audio became available after this camera was set up in HomeKit. Restart Homebridge to enable it.";
    const late = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });

    assert.equal(logCount(late.logEntries, "info", RESTART_LINE), 0, "the vacuity guard: nothing is told before the speaker is reported");

    late.store.pushCameraFeatureFlags(late.id, { hasSpeaker: true });
    await settle();

    assert.equal(logCount(late.logEntries, "info", RESTART_LINE), 1, "the late speaker is told once at info");

    // A later capability runs the same reconcile over a hint that already reads on.
    late.store.pushCameraFeatureFlags(late.id, { isDoorbell: true });
    await settle();

    assert.equal(logCount(late.logEntries, "info", RESTART_LINE), 1, "and a later reconcile does not tell it again");

    const cases: { codec: "h264" | "h265"; featureFlags?: Partial<TestCameraFeatureFlags>; label: string; userOptions?: string[] }[] = [

      { codec: "h265", featureFlags: { hasSpeaker: true }, label: "a camera on the stack whose speaker stood at its start" },
      { codec: "h265", label: "a camera on the stack with two-way audio off", userOptions: ["Disable.Audio.TwoWay"] },
      { codec: "h264", label: "a camera on the single-tier camera stack, which is rebuilt for its speaker" }
    ];

    for(const { codec, featureFlags, label, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { id, logEntries, store } = await buildCamera({ codec, featureFlags, production: true, stack: "stand-in", userOptions });

      store.pushCameraFeatureFlags(id, { hasSpeaker: true, isDoorbell: true });
      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      await settle();

      assert.equal(logCount(logEntries, "info", RESTART_LINE), 0, label + " is told nothing");
    }
  });

  // The member is declared on every tier delegate and reads undefined where it was never set: whether it stands is read by its type, never by its presence.
  test("a camera with a speaker and two-way audio on carries the talkback start, and one without a speaker, or with two-way audio or audio off, carries none and " +
    "publishes no Speaker", async () => {

    const cases: { featureFlags: Partial<TestCameraFeatureFlags>; label: string; talks: boolean; userOptions?: string[] }[] = [

      { featureFlags: { hasSpeaker: true }, label: "a camera with a speaker", talks: true },
      { featureFlags: { hasSpeaker: false }, label: "a camera without a speaker", talks: false },
      { featureFlags: { hasSpeaker: true }, label: "a camera with two-way audio off", talks: false, userOptions: ["Disable.Audio.TwoWay"] },
      { featureFlags: { hasSpeaker: true }, label: "a camera with audio off", talks: false, userOptions: ["Disable.Audio"] }
    ];

    for(const { featureFlags, label, talks, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera } = await buildCamera({ codec: "h265", featureFlags, production: true, stack: "stand-in", userOptions });

      assert.ok(camera.stream instanceof ProtectTierDelegate, label + " stands on the tier delegate");
      assert.equal(typeof camera.stream.talkbackStarted, talks ? "function" : "undefined", label + (talks ? " carries the talkback start" : " carries none"));
      assert.equal(tierController(camera).publishesSpeaker, talks, label + (talks ? " publishes a Speaker" : " publishes no Speaker"));
    }
  });

  test("the state and codec edges restate the camera's and its package camera's sources, and each one's connection edge restates its own", async () => {

    const { camera, id, store } = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265",
      featureFlags: { hasPackageCamera: true, isDoorbell: true }, production: true, stack: "stand-in" });
    const parent = tierController(camera);
    const packageCamera = camera.packageCamera;

    assert.ok(packageCamera, "the doorbell composed its package camera");

    const pkg = tierController(packageCamera);
    const counts = (): number[] => [ parent.sourceStates.length, pkg.sourceStates.length ];
    const before = counts();

    store.pushCameraPatch(id, { state: "DISCONNECTED" });
    await settle();

    assert.deepEqual([ parent.sourceStates.at(-1), pkg.sourceStates.at(-1) ], [ "away", "away" ], "the camera's state edge takes both away");

    store.pushCameraPatch(id, { state: "CONNECTED" });
    await settle();

    assert.deepEqual([ parent.sourceStates.at(-1), pkg.sourceStates.at(-1) ], [ "available", "available" ], "and back");

    const beforeConnection = counts();

    camera.noteConnectionChanged();

    assert.deepEqual(counts(), [ (beforeConnection[0] ?? 0) + 1, beforeConnection[1] ], "the parent's connection edge restates the parent");

    packageCamera.noteConnectionChanged();

    assert.deepEqual(counts(), [ (beforeConnection[0] ?? 0) + 1, (beforeConnection[1] ?? 0) + 1 ], "and the package camera's restates the package camera");

    store.pushCameraPatch(id, { videoCodec: "h264" });
    await settle();

    assert.deepEqual([ parent.sourceStates.at(-1), pkg.sourceStates.at(-1) ], [ "away", "away" ], "a codec leaving HEVC takes both away");
    assert.ok(((counts()[0] ?? 0) > (before[0] ?? 0)) && ((counts()[1] ?? 0) > (before[1] ?? 0)), "every edge reached both");
  });

  test("a note on a camera whose record has gone states it away without throwing", async () => {

    const { camera, id, store } = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const control = tierController(camera);

    store.removeCameraRecord(id);

    assert.doesNotThrow(() => camera.noteConnectionChanged(), "the note reads nothing that throws");
    assert.equal(control.sourceStates.at(-1), "away", "and states the camera away");
  });

  test("a refused description falls back to the single-tier camera stack once, and a throw from the single-tier camera stack's delegate is not taken for a " +
    "refusal", async () => {

    const refused = await buildCamera({ codec: "h265", production: true, stack: "stand-in",
      withTier: (tier) => { tier.refusal = new Error("The invented description was refused."); } });

    assert.equal(logCount(refused.logEntries, "warn", "Unable to set this camera up with the modern iOS 27 HomeKit camera support: The invented description was " +
      "refused. It will stream and record without it."), 1, "the fallback is told once");
    assert.equal(refused.camera.usesTierStack, false, "the camera dropped the decision");
    assert.equal(refused.factory.productionDelegates.length, 1, "and stands on one delegate");
    assert.ok(refused.factory.productionDelegates[0] instanceof ProtectStreamingDelegate, "the single-tier camera stack's");
    assert.equal(refused.tier?.problemSubscribers(refused.camera.accessory.UUID), 0, "with the refused delegate's problems subscription released");

    refused.store.pushCameraPatch(refused.id, { channels: RTSP_CHANNELS.map((channel) => ({ ...channel, bitrate: channel.bitrate + 1000 })) });
    await settle();

    assert.equal(refused.factory.productionDelegates.length, 1, "a later derivation builds nothing more");
    assert.equal(logCount(refused.logEntries, "warn", "modern iOS 27"), 1, "and tells nothing more");

    const failure = new Error("The single-tier camera stack's invented delegate failed.");
    const failing = await buildCamera({ codec: "h264", production: { create: (): never => { throw failure; } }, stack: "stand-in" });

    assert.equal(failing.camera.usesTierStack, false, "a camera on the single-tier camera stack whose delegate throws");
    assert.equal(failing.camera.stream, undefined, "stands on no delegate");
    assert.equal(logCount(failing.logEntries, "warn", "modern iOS 27"), 0, "and is never told it fell back");
  });

  test("the package camera dials no RTSP, and its snapshots ask the livestream for its package channel", async () => {

    const { camera } = await buildCamera({ channels: [ ...RTSP_CHANNELS, { ...PACKAGE_CHANNEL, isRtspEnabled: true } ], codec: "h265",
      featureFlags: { hasPackageCamera: true, isDoorbell: true }, production: true, stack: "stand-in" });
    const packageCamera = camera.packageCamera;

    assert.ok(packageCamera, "the doorbell composed its package camera");
    assert.equal(packageCamera.usesTierStack, true, "the package camera holds the tier decision");
    assert.equal(packageCamera.hasRtspStream, false, "with no RTSP stream");
    assert.equal(packageCamera.selectChannel(), null, "and no RTSP channel to dial");
    assert.equal(packageCamera.stream?.snapshotLivestream()?.channelProfile.channel.id, PACKAGE_CHANNEL.id, "a snapshot's livestream asks for the package channel");
  });

  test("on channels with RTSP on and the options that stream over RTSP elsewhere, a camera holding the tier decision has no RTSP stream and no channel to dial",
    async () => {

      const { camera } = await buildCamera({ channels: RTSP_CHANNELS, codec: "h265", stack: "stand-in", userOptions: RTSP_AND_PINS });

      assert.equal(camera.usesTierStack, true, "the camera holds the tier decision");
      assert.equal(camera.hasRtspStream, false, "with no RTSP stream to dial");
      assert.equal(camera.selectChannel(1920, 1080, { bias: "nearest" }), null, "and no channel to dial");
    });

  test("a held decision writes no RTSP as the codec leaves HEVC", async () => {

    const { camera, id, projection, store } = await buildCamera({ channels: CHANNELS, codec: "h265", stack: "stand-in", userOptions: RTSP_AND_PINS });

    store.pushCameraPatch(id, { videoCodec: "h264" });
    await settle();

    assert.equal(camera.usesTierStack, true, "the camera keeps the tier decision");
    assert.equal(projection.updateCalls.length, 0, "and the derivation the codec change ran writes no RTSP");
  });

  test("an HEVC camera with the crop option on stands on the single-tier camera stack with its crop", async () => {

    const { camera, factory } = await buildCamera({ codec: "h265", production: true, stack: "stand-in", userOptions: ["Enable.Video.Crop"] });

    assert.equal(camera.usesTierStack, false, "a cropped camera decides the single-tier camera stack");
    assert.ok(factory.productionDelegates[0] instanceof ProtectStreamingDelegate, "and stands on its delegate");
    assert.equal(camera.hints.crop, true, "cropping");
    assert.deepEqual(camera.hints.cropOptions, { height: 1, width: 1, x: 0, y: 0 }, "with the crop window its options set");
  });

  test("an HEVC camera with native streaming off stands on the single-tier camera stack and says so once, and a camera native streaming could not serve says " +
    "nothing", async () => {

    const off = await buildCamera({ codec: "h265", production: true, stack: "stand-in", userOptions: ["Disable.Video.Stream.Native"] });

    assert.equal(off.camera.usesTierStack, false, "the camera decides the single-tier camera stack");
    assert.ok(off.factory.productionDelegates[0] instanceof ProtectStreamingDelegate, "and stands on its delegate");
    assert.equal(logCount(off.logEntries, "info", "Native HomeKit streaming disabled."), 1, "the option is stated once");

    const cases: { codec: string; label: string; userOptions: string[] }[] = [

      { codec: "h264", label: "an H.264 camera", userOptions: ["Disable.Video.Stream.Native"] },
      { codec: "h265", label: "a cropped HEVC camera", userOptions: [ "Disable.Video.Stream.Native", "Enable.Video.Crop" ] }
    ];

    for(const { codec, label, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, logEntries } = await buildCamera({ codec, stack: "stand-in", userOptions });

      assert.equal(camera.usesTierStack, false, label + " decides the single-tier camera stack");
      assert.equal(logCount(logEntries, "info", "Native HomeKit streaming"), 0, label + " is told nothing of the option");
    }
  });

  test("a camera that HEVC alone keeps off native streaming is told once at setup how to switch to it, by whether it can encode AV1, and a camera with no HEVC to " +
    "switch to, or that its options, its motion detection or its host keep off native streaming, is told nothing", async () => {

    const REQUIRES_LINE = "Native HomeKit streaming requires HEVC.";
    const AUTO_LINE = REQUIRES_LINE + " Set Super Encoding to Auto in this camera's Recording Settings in Protect, then restart Homebridge.";
    const TURN_ON_LINE = REQUIRES_LINE + " Turn on Super Encoding in this camera's Recording Settings in Protect, then restart Homebridge.";
    const hevc = [ "h264", "h265" ];
    const av1 = [ "h264", "h265", "av1" ];

    const cases: { codec: string; featureFlags?: Partial<TestCameraFeatureFlags>; label: string; stack?: HostStack; told: Nullable<string>;
      userOptions?: string[]; }[] = [

      { codec: "h264", featureFlags: { videoCodecs: hevc }, label: "an H.264 camera that can encode HEVC", told: TURN_ON_LINE },
      { codec: "h264", featureFlags: { videoCodecs: av1 }, label: "an H.264 camera that can encode AV1", told: AUTO_LINE },
      { codec: "av1", featureFlags: { videoCodecs: av1 }, label: "an AV1 camera", told: AUTO_LINE },
      { codec: "h264", featureFlags: { videoCodecs: ["h264"] }, label: "an H.264 camera that cannot encode HEVC", told: null },
      { codec: "h264", featureFlags: { videoCodecs: hevc }, label: "an H.264 camera with native streaming off", told: null,
        userOptions: ["Disable.Video.Stream.Native"] },
      { codec: "h264", featureFlags: { videoCodecs: hevc }, label: "a cropped H.264 camera", told: null, userOptions: ["Enable.Video.Crop"] },
      { codec: "h264", featureFlags: { hasMotionDetection: false, videoCodecs: hevc }, label: "an H.264 camera without motion detection", told: null },
      { codec: "h264", featureFlags: { videoCodecs: hevc }, label: "an H.264 camera on a released host", stack: "none", told: null },
      { codec: "h265", featureFlags: { videoCodecs: hevc }, label: "an HEVC camera", told: null }
    ];

    for(const { codec, featureFlags, label, stack = "stand-in", told, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { logEntries } = await buildCamera({ codec, featureFlags, stack, userOptions });

      assert.equal(logCount(logEntries, "warn", REQUIRES_LINE), told ? 1 : 0, label + (told ? " is told once at warn" : " is told nothing"));

      if(told) {

        assert.equal(logCount(logEntries, "warn", told), 1, label + " is told the step its Super Encoding setting takes");
      }
    }
  });

  test("a camera that turns to HEVC while it holds the single-tier camera stack is told once that a restart moves it to native streaming, and a camera native " +
    "streaming would still not serve, or one on the multi-tier camera stack, is told nothing", async () => {

    const NOW_HEVC_LINE = "This camera now uses HEVC. Restart Homebridge to stream it natively.";
    const hevc = [ "h264", "h265" ];
    const turned = await buildCamera({ codec: "h264", featureFlags: { videoCodecs: hevc }, stack: "stand-in" });

    assert.equal(turned.camera.usesTierStack, false, "the H.264 camera decides the single-tier camera stack");
    assert.equal(logCount(turned.logEntries, "info", NOW_HEVC_LINE), 0, "the vacuity guard: nothing is told before the codec turns");

    turned.store.pushCameraPatch(turned.id, { videoCodec: "h265" });
    await settle();

    assert.equal(logCount(turned.logEntries, "info", NOW_HEVC_LINE), 1, "the turn to HEVC is told once at info");
    assert.equal(turned.camera.usesTierStack, false, "and the camera keeps the single-tier camera stack until a restart");

    const cases: { codec: string; label: string; userOptions?: string[] }[] = [

      { codec: "h264", label: "a camera with native streaming off", userOptions: ["Disable.Video.Stream.Native"] },
      { codec: "h264", label: "a cropped camera", userOptions: ["Enable.Video.Crop"] },
      { codec: "h265", label: "a camera on the multi-tier camera stack" }
    ];

    for(const { codec, label, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { id, logEntries, store } = await buildCamera({ codec, featureFlags: { videoCodecs: hevc }, stack: "stand-in", userOptions });

      // Each camera leaves HEVC, a step that changes nothing on a camera that starts on H.264, and then turns to it.
      store.pushCameraPatch(id, { videoCodec: "h264" });
      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      await settle();
      store.pushCameraPatch(id, { videoCodec: "h265" });
      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      await settle();

      assert.equal(logCount(logEntries, "info", NOW_HEVC_LINE), 0, label + " is told nothing");
    }
  });

  test("a doorbell's package camera stands on the single-tier camera stack with its doorbell under each new term, and crops nothing there", async () => {

    for(const option of [ "Enable.Video.Crop", "Disable.Video.Stream.Native" ]) {

      // eslint-disable-next-line no-await-in-loop -- Each doorbell is its own case.
      const built = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265", featureFlags: { hasPackageCamera: true, isDoorbell: true },
        production: true, stack: "stand-in", userOptions: [option] });
      const { camera } = built;
      const { packageCamera } = camera;

      assert.ok(packageCamera?.stream, option + ": the doorbell composed its package camera, which stands on a delegate");
      assert.deepEqual([ camera.usesTierStack, packageCamera.usesTierStack ], [ false, false ], option + ": both stand on the single-tier camera stack");
      assert.ok(packageCamera.stream instanceof ProtectStreamingDelegate, option + ": the package camera on its delegate");
      assert.equal(packageCamera.hints.cropOptions, undefined, option + ": with no crop window of its own");
      assert.equal(rtspGets(built), 1, option + ": and the doorbell holds one RTSP information topic, the package camera registering none");
    }
  });

  // Each camera holds its own controller's MQTT double, and the row builds one that stands on the stack, one on the single-tier camera stack and one the stack refuses.
  test("a camera on the multi-tier camera stack registers no RTSP information topic, a camera on the single-tier camera stack registers one, and a camera that " +
    "falls back registers one, once", async () => {

    const native = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const legacy = await buildCamera({ codec: "h264", production: true, stack: "stand-in" });
    const refused = await buildCamera({ codec: "h265", production: true, stack: "stand-in",
      withTier: (tier) => { tier.refusal = new Error("The invented description was refused."); } });

    assert.equal(native.camera.usesTierStack, true, "the vacuity guard: the first camera stands on the stack");
    assert.equal(rtspGets(native), 0, "and registers no RTSP information topic");
    assert.equal(legacy.camera.usesTierStack, false, "the second stands on the single-tier camera stack");
    assert.equal(rtspGets(legacy), 1, "and registers one");
    assert.equal(logCount(refused.logEntries, "warn", "modern iOS 27"), 1, "the third fell back");
    assert.equal(rtspGets(refused), 1, "and registers one");

    // A later derivation on each camera on the single-tier camera stack meets the registration already made.
    for(const { id, store } of [ legacy, refused ]) {

      store.pushCameraPatch(id, { channels: RTSP_CHANNELS.map((channel) => ({ ...channel, bitrate: channel.bitrate + 1000 })) });
    }

    await settle();

    assert.deepEqual([ rtspGets(native), rtspGets(legacy), rtspGets(refused) ], [ 0, 1, 1 ], "a later derivation registers nothing more");
  });

  // A camera with no channels derives nothing, which leaves its setup's own registration as the one the row reads, and its record's change of codec ahead of its
  // first derivation that yields is what holds the other stack than the one its setup read.
  test("a camera read as single-tier at setup registers its RTSP information topic there, ahead of any derivation that yields, and keeps it where that derivation " +
    "holds the multi-tier camera stack", async () => {

    const built = await buildCamera({ channels: [], codec: "h264", production: true, stack: "stand-in" });

    assert.equal(built.factory.productionDelegates.length, 0, "the vacuity guard: no derivation yielded, and the camera stands on no delegate");
    assert.equal(rtspGets(built), 1, "its setup registered the topic");

    built.store.pushCameraPatch(built.id, { channels: CHANNELS, videoCodec: "h265" });
    await settle();

    assert.equal(built.camera.usesTierStack, true, "the first derivation that yields holds the multi-tier camera stack");
    assert.equal(rtspGets(built), 1, "and the topic its setup registered stays, registered once");
  });

  test("a camera that qualifies for the multi-tier camera stack at setup and stops qualifying before a derivation yields registers its RTSP information topic as " +
    "that derivation holds the single-tier camera stack", async () => {

    const built = await buildCamera({ channels: [], codec: "h265", production: true, stack: "stand-in" });

    assert.equal(built.factory.productionDelegates.length, 0, "the vacuity guard: no derivation yielded, and the camera stands on no delegate");
    assert.equal(rtspGets(built), 0, "its setup registered no topic");

    built.store.pushCameraPatch(built.id, { channels: RTSP_CHANNELS, videoCodec: "h264" });
    await settle();

    assert.ok(built.factory.productionDelegates[0] instanceof ProtectStreamingDelegate, "the first derivation that yields stands the camera on the single-tier " +
      "camera stack's delegate");
    assert.equal(rtspGets(built), 1, "and registers the topic");
  });

  /* Each option takes a value of its own that is not its default, which makes a list read from the wrong option move the sensor's tiers or their uses. The view list
   * names Medium and Low, the record list High and Low, and the timeshift list High and Medium: High is recorded alone and buffered, which states the prebuffer,
   * Medium is viewed alone and kept running, and Low is viewed and recorded on demand. A retired recording quality and a retired available list beside them read
   * nothing.
   */
  test("the view, record and timeshift qualities a camera's options select reach its hint as read, and the sensor and the recording option its controller is built " +
    "with", async () => {

    const { camera, tier } = await buildCamera({ codec: "h265", production: true, stack: "stand-in",
      userOptions: [ "Enable.Video.Stream.View=Low,Medium", "Enable.Video.Stream.Record=Low,High", "Enable.Video.Stream.Timeshift=Medium,High",
        "Enable.Video.HKSV.Recording.Quality=Medium", "Enable.Video.Stream.Available=Medium" ] });
    const capabilities = tierController(camera).options?.cameraCapabilities;
    const sensor = capabilities?.videoSensors[0];

    assert.ok(tier && sensor, "the vacuity guard: the camera's controller was built with a video sensor");
    assert.deepEqual(camera.hints.tierSelection, { record: [ "HIGH", "LOW" ], timeshift: [ "HIGH", "MEDIUM" ], view: [ "MEDIUM", "LOW" ] },
      "the camera reads each option alone, each in the tier table's order");

    const { HIGH, LOW, MEDIUM } = tier.hap.CameraVideoQuality;

    assert.deepEqual(tierUses(camera), [

      { id: 0, quality: HIGH, use: "record" },
      { id: 1, keepRunning: true, quality: MEDIUM, use: "view" },
      { id: 2, quality: LOW, recordOnDemand: true, use: "both" }
    ], "High is recorded alone and buffered, Medium is viewed alone and kept running, and Low is viewed and recorded on demand");
    assert.ok((capabilities.recording !== undefined) && (capabilities.recording !== false), "the vacuity guard: the controller was built with recording options");

    const { shouldRecord, ...recording } = capabilities.recording;

    assert.equal(typeof shouldRecord, "function", "the recording option carries the camera's recording switch");
    assert.deepEqual(recording, { prebuffer: PROTECT_HKSV_PREBUFFER, sensorUUID: sensor.uuid }, "and states the prebuffer for High, buffered, naming no tiers");
  });

  /* Each option is scoped to the doorbell alone, which its package camera reads through its doorbell's scope, as it reads every option. The package camera views and
   * records its channel always, and buffers it exactly where its doorbell buffers a channel it records, which makes both state a prebuffer exactly there, whichever
   * channel that is: a channel the view and record lists leave out, or the view list alone keeps, buffers nothing, and a doorbell whose Medium channel is disabled
   * leaves Low the best channel it records where its options make Medium and Low its channels.
   */
  test("the timeshift option reaches the camera's hint and its controller's recording option, and a doorbell's package camera follows its doorbell", async () => {

    const withoutMedium = RTSP_CHANNELS.map((channel) => ({ ...channel, enabled: channel.name !== "Medium" }));
    const cases: { buffers: boolean; channels?: ProtectCameraChannelConfig[]; label: string; timeshift: Nullable<string[]>; userOptions: string[] }[] = [

      { buffers: true, label: "the defaults", timeshift: [ "HIGH", "MEDIUM", "LOW" ], userOptions: [] },
      { buffers: false, label: "the option off", timeshift: null, userOptions: ["Disable.Video.Stream.Timeshift.0A0B0C000001"] },
      { buffers: true, label: "every quality", timeshift: [ "HIGH", "MEDIUM", "LOW" ], userOptions: ["Enable.Video.Stream.Timeshift.0A0B0C000001"] },
      { buffers: true, label: "High alone", timeshift: ["HIGH"], userOptions: ["Enable.Video.Stream.Timeshift.0A0B0C000001=High"] },
      { buffers: true, label: "Low alone", timeshift: ["LOW"], userOptions: ["Enable.Video.Stream.Timeshift.0A0B0C000001=Low"] },
      { buffers: false, label: "an emptied list", timeshift: [], userOptions: ["Enable.Video.Stream.Timeshift.0A0B0C000001="] },
      { buffers: true, label: "Low viewed, recorded and listed", timeshift: ["LOW"], userOptions: [ "Enable.Video.Stream.View.0A0B0C000001=Low",
        "Enable.Video.Stream.Record.0A0B0C000001=Low", "Enable.Video.Stream.Timeshift.0A0B0C000001=Low" ] },
      { buffers: false, label: "High listed with Low alone viewed and recorded", timeshift: ["HIGH"], userOptions: [ "Enable.Video.Stream.View.0A0B0C000001=Low",
        "Enable.Video.Stream.Record.0A0B0C000001=Low", "Enable.Video.Stream.Timeshift.0A0B0C000001=High" ] },
      { buffers: false, label: "High listed and viewed with Low alone recorded", timeshift: ["HIGH"],
        userOptions: [ "Enable.Video.Stream.Record.0A0B0C000001=Low", "Enable.Video.Stream.Timeshift.0A0B0C000001=High" ] },
      { buffers: true, channels: [ ...withoutMedium, PACKAGE_CHANNEL ],
        label: "Low listed with Medium and Low viewed and recorded on a doorbell whose Medium is disabled", timeshift: ["LOW"],
        userOptions: [ "Enable.Video.Stream.View.0A0B0C000001=Medium,Low", "Enable.Video.Stream.Record.0A0B0C000001=Medium,Low",
          "Enable.Video.Stream.Timeshift.0A0B0C000001=Low" ] }
    ];

    for(const { buffers, channels, label, timeshift, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each doorbell is its own case.
      const { camera } = await buildCamera({ channels: channels ?? [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265",
        featureFlags: { hasPackageCamera: true, isDoorbell: true }, production: true, stack: "stand-in", userOptions });
      const { packageCamera } = camera;

      assert.ok(packageCamera, label + ": the doorbell composed its package camera");
      assert.deepEqual(packageCamera.hints.tierSelection, camera.hints.tierSelection, label + ": the package camera reads its doorbell's selection");

      for(const [ owner, host ] of [ [ "the doorbell", camera ], [ "its package camera", packageCamera ] ] as const) {

        const recording = tierController(host).options?.cameraCapabilities.recording;

        assert.deepEqual(host.hints.tierSelection.timeshift, timeshift, label + ": " + owner + " reads the option");
        assert.ok((recording !== undefined) && (recording !== false), label + ": the vacuity guard: " + owner + "'s controller was built with recording options");
        assert.equal(recording.prebuffer, buffers ? PROTECT_HKSV_PREBUFFER : undefined,
          label + ": and " + owner + "'s controller " + (buffers ? "buffers a tier with the prebuffer" : "records every tier on demand"));
      }

      assert.deepEqual(tierUses(packageCamera).map(({ quality: _quality, ...entry }) => entry),
        [buffers ? { id: 3, keepRunning: true, use: "both" } : { id: 3, recordOnDemand: true, use: "both" }],
        label + ": the package camera's one tier is viewed and recorded, and buffered exactly where its doorbell buffers one");
    }
  });

  // The debug option turns the camera's debug lines on, and the camera's logger writes a debug line it lets through at warn.
  test("the establishment's debug line names the viewed channels and the recorded ones", async () => {

    const { logEntries } = await buildCamera({ codec: "h265", production: true, stack: "stand-in",
      userOptions: [ "Enable.Log.Debug", "Enable.Video.Stream.View=High,Low", "Enable.Video.Stream.Record=High,Medium", "Enable.Video.Stream.Timeshift=High,Low" ] });

    assert.equal(logCount(logEntries, "warn", "Using HAP-NodeJS's multi-tier camera stack for this camera, streaming from 1920x1080@30fps (High), " +
      "640x360@15fps (Low) and recording from 1920x1080@30fps (High), 1280x720@30fps (Medium) [HEVC]."), 1,
    "High and Low are named as viewed channels, and High and Medium as recorded ones");
  });

  /* Each list's line is written where the list names fewer than every quality, in the order view, record and then timeshift: the view line names each channel
   * HomeKit views and the record line each channel it records, each with the channel the list falls back on where it names none the camera has, and the timeshift
   * line names each channel kept running, or tells that none is. No line names a channel HomeKit Secure Video records under a retired option, and a retired
   * recording quality or available list leaves the camera as it is at the defaults.
   */
  test("each native streaming quality list is told at info where it departs from its default, in order, and nothing is told at the defaults", async () => {

    const cases: { label: string; lines: string[]; userOptions: string[] }[] = [

      { label: "the defaults", lines: [], userOptions: [] },
      { label: "a narrowed view list", lines: ["Native streaming is configured to view only: High, Low."], userOptions: ["Enable.Video.Stream.View=High,Low"] },
      { label: "a narrowed record list", lines: ["Native streaming is configured to record only: Medium."], userOptions: ["Enable.Video.Stream.Record=Medium"] },
      { label: "an emptied view list, which views the best channel", lines: ["Native streaming is configured to view only: High."],
        userOptions: ["Enable.Video.Stream.View="] },
      { label: "a disabled record list, which records the best channel", lines: ["Native streaming is configured to record only: High."],
        userOptions: ["Disable.Video.Stream.Record"] },
      { label: "a view list naming Low alone beside an emptied record list, which records the best channel", lines: [ "Native streaming is configured to view only: Low.",
        "Native streaming is configured to record only: High." ], userOptions: [ "Enable.Video.Stream.View=Low", "Enable.Video.Stream.Record=" ] },
      { label: "narrowed view and record lists with timeshifting off", lines: [ "Native streaming is configured to view only: High, Low.",
        "Native streaming is configured to record only: Medium.", "Native streaming is configured to stream on demand." ],
      userOptions: [ "Enable.Video.Stream.Record=Medium", "Disable.Video.Stream.Timeshift", "Enable.Video.Stream.View=High,Low" ] },
      { label: "a narrowed timeshift list", lines: ["Native streaming is configured to timeshift only: High, Low."],
        userOptions: ["Enable.Video.Stream.Timeshift=High,Low"] },
      { label: "a narrowed view list beside a timeshift list", lines: [ "Native streaming is configured to view only: Medium.",
        "Native streaming is configured to timeshift only: Low." ], userOptions: [ "Enable.Video.Stream.View=Medium", "Enable.Video.Stream.Timeshift=Low" ] },
      { label: "timeshifting off", lines: ["Native streaming is configured to stream on demand."], userOptions: ["Disable.Video.Stream.Timeshift"] },
      { label: "a retired recording quality", lines: [], userOptions: ["Enable.Video.HKSV.Recording.Quality=Medium"] },
      { label: "a retired available list", lines: [], userOptions: ["Enable.Video.Stream.Available=High,Low"] }
    ];

    for(const { label, lines, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, logEntries } = await buildCamera({ codec: "h265", production: true, stack: "stand-in", userOptions });

      assert.equal(camera.usesTierStack, true, label + ": the vacuity guard: the camera stands on the stack");
      assert.deepEqual(logEntries.filter(({ level }) => level === "info").map((entry) => formatLogEntry(entry))
        .filter((line) => line.includes("Native streaming is configured")).map((line) => line.slice(line.indexOf("Native streaming"))), lines, label + ": the lines");
      assert.equal(logCount(logEntries, "info", "HomeKit Secure Video is configured to record from"), 0, label + ": and no line names a recorded channel");
    }
  });

  /* Every quality is timeshifted by default, which writes no timeshift line. A narrowed list names the channels that feed a timeshift buffer, in rank order, and a
   * list that keeps nothing running tells that the camera streams on demand, whether the option is off, the list is emptied, or it names only a quality the camera
   * has no channel for or uses for nothing. A camera with no channel enabled describes a sensor with no tier, which the stack refuses as HAP-NodeJS does, and the
   * camera falls back to the single-tier camera stack, which writes no timeshift line.
   */
  test("the timeshift line is told where the timeshift list departs from its default, naming the channels kept running or telling that none is", async () => {

    const withoutMedium = RTSP_CHANNELS.filter((channel) => channel.name !== "Medium");
    const disabled = RTSP_CHANNELS.map((channel) => ({ ...channel, enabled: false }));
    const onDemand = "Native streaming is configured to stream on demand.";
    const cases: { channels?: ProtectCameraChannelConfig[]; fallsBack?: true; label: string; line: Nullable<string>; userOptions: string[] }[] = [

      { label: "the defaults", line: null, userOptions: [] },
      { channels: disabled, fallsBack: true, label: "the defaults with every channel disabled", line: null, userOptions: [] },
      { channels: disabled, fallsBack: true, label: "an emptied list with every channel disabled", line: null, userOptions: ["Enable.Video.Stream.Timeshift="] },
      { label: "every quality listed", line: null, userOptions: ["Enable.Video.Stream.Timeshift"] },
      { label: "Low and High listed out of rank order", line: "Native streaming is configured to timeshift only: High, Low.",
        userOptions: ["Enable.Video.Stream.Timeshift=Low,High"] },
      { label: "Low alone, High recorded on demand", line: "Native streaming is configured to timeshift only: Low.", userOptions: ["Enable.Video.Stream.Timeshift=Low"] },
      { label: "High alone, the best channel", line: "Native streaming is configured to timeshift only: High.", userOptions: ["Enable.Video.Stream.Timeshift=High"] },
      { label: "Medium alone", line: "Native streaming is configured to timeshift only: Medium.", userOptions: ["Enable.Video.Stream.Timeshift=Medium"] },
      { label: "the option off", line: onDemand, userOptions: ["Disable.Video.Stream.Timeshift"] },
      { label: "an emptied list", line: onDemand, userOptions: ["Enable.Video.Stream.Timeshift="] },
      { label: "a listed quality on a channel neither the view nor the record list names", line: onDemand,
        userOptions: [ "Enable.Video.Stream.View=High", "Enable.Video.Stream.Record=High", "Enable.Video.Stream.Timeshift=Medium" ] },
      { channels: withoutMedium, label: "a listed quality the camera has no channel for", line: onDemand, userOptions: ["Enable.Video.Stream.Timeshift=Medium"] }
    ];

    for(const { channels, fallsBack = false, label, line, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, logEntries } = await buildCamera({ channels, codec: "h265", production: true, stack: "stand-in", userOptions });

      assert.equal(camera.usesTierStack, !fallsBack, label + (fallsBack ? ": the camera falls back to the single-tier camera stack" :
        ": the vacuity guard: the camera stands on the stack"));
      assert.equal(logCount(logEntries, "warn", "Unable to set this camera up with the modern iOS 27 HomeKit camera support"), fallsBack ? 1 : 0,
        label + ": the stack refuses a sensor with no tier alone");
      assert.deepEqual(logEntries.filter(({ level }) => level === "info").map((entry) => formatLogEntry(entry))
        .filter((entry) => [ "configured to timeshift", onDemand ].some((phrase) => entry.includes(phrase)))
        .map((entry) => entry.slice(entry.indexOf("Native streaming"))), (line === null) ? [] : [line], label + ": the timeshift line, or none");
    }
  });

  test("the RTSP-debug option serves no camera holding the tier decision, which draws its livestream from the controller", async () => {

    const livestreamProcessFactory = new TestLivestreamProcessFactory();
    const { camera, projection } = await buildCamera({ codec: "h265", livestreamProcessFactory, stack: "stand-in",
      userOptions: ["Enable.Debug.Video.Timeshift.UseRtsp"] });
    const channel = RTSP_CHANNELS[0];

    assert.ok(channel && camera.stream, "the vacuity guard: an RTSP-enabled channel and a standing delegate, which the debug feed needs");

    const before = projection.livestreamCalls.length;
    const subscription = camera.livestream({ channel, name: channel.name, resolution: [ channel.width, channel.height, channel.fps ], url: "rtsps://tier.test/0" });

    assert.equal(livestreamProcessFactory.createCalls.length, 0, "no RTSP-debug process is built");
    assert.equal(projection.livestreamCalls.length, before + 1, "and the controller's livestream serves the camera");

    await subscription[Symbol.asyncDispose]();
  });

  /* A camera's removal shuts its delegate down, which states the camera away and ends the recording in flight, and then removes its controller, whose factory reset
   * turns recording off after the shutdown.
   */
  test("a camera with recording on that is removed during a recording writes the disabled line once and no error", async () => {

    const { camera, logEntries } = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const control = tierController(camera);

    // HomeKit turns recording on, which the stack reports through its controller, and a hub starts a recording.
    control.recordingAllowed = true;
    control.changeOperatingMode({ field: "recordingActive", reason: "write", value: true });
    control.startRecording({ streamId: 1 });
    camera.cleanup();
    await settle();

    assert.equal(control.removed, true, "the vacuity guard: the removal reached the stack's controller");
    assert.equal(logCount(logEntries, "info", "HKSV: HomeKit turned off event recording for this camera."), 1, "the disabled line is written once");
    assert.equal(logEntries.filter(({ level }) => level === "error").length, 0, "and nothing at error");
  });

  /* The HKSV recording switch answers each recording on the stack through the signal the camera holds for it: turning the switch off ends the recording in flight
   * with the outcome aborted, which the switch's own line tells, and declines every later one, turning it on again records the next one, and a switch persisted off
   * declines recordings from the camera's start, its signal aborted before the delegate is built.
   */
  test("the HKSV recording switch turning off ends the recording in flight and declines later ones, turning it on records again, and a switch persisted off " +
    "declines from the start", async () => {

    const { camera, logEntries } = await buildCamera({ codec: "h265", production: true, stack: "stand-in", userOptions: ["Enable.Video.HKSV.Recording.Switch"] });
    const control = tierController(camera);
    const { stream } = camera;
    const recordingSwitch = camera.accessory.getServiceById(Service.Switch, ProtectReservedNames.SWITCH_HKSV_RECORDING);
    const outcomes: string[] = [];

    assert.ok(stream && recordingSwitch, "the vacuity guard: the camera holds its delegate and stands its HKSV recording switch");

    control.on("recording-ended", (end: { outcome: string }) => outcomes.push(end.outcome));
    control.startRecording({ streamId: 1 });

    assert.equal(stream.isRecordingTransmitting, true, "a recording starts while the switch is on");

    await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), false);
    await settle();

    assert.deepEqual(outcomes, ["aborted"], "turning the switch off ends the recording in flight with the outcome aborted");
    assert.equal(stream.isRecordingTransmitting, false, "which leaves nothing in flight");
    assert.equal(logCount(logEntries, "info", "HKSV event recording disabled."), 1, "and the switch's own line tells it");

    control.startRecording({ streamId: 2 });

    assert.equal(stream.isRecordingTransmitting, false, "a later recording is declined while the switch is off");

    await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), true);
    control.startRecording({ streamId: 3 });
    await settle();

    assert.equal(stream.isRecordingTransmitting, true, "and turning the switch on again records the next one");
    assert.deepEqual(outcomes, ["aborted"], "which the signal the switch aborted earlier leaves running");

    const persisted = await buildCamera({ codec: "h265", production: true, seed: ({ accessory }) => void (accessory.context.hksvRecordingDisabled = true),
      stack: "stand-in", userOptions: ["Enable.Video.HKSV.Recording.Switch"] });

    assert.equal(persisted.camera.hksvRecordingSignal.aborted, true, "a switch persisted off holds the camera's signal aborted from its start");

    tierController(persisted.camera).startRecording({ streamId: 4 });

    assert.equal(persisted.camera.stream?.isRecordingTransmitting, false, "and its first recording is declined");
  });

  // An earlier run with the switch option on turned the switch off, and this run has the option off.
  test("a camera with the HKSV recording switch option off stands no switch and records, whatever an earlier run persisted for the switch", async () => {

    const { camera } = await buildCamera({ codec: "h265", production: true, seed: ({ accessory }) => void (accessory.context.hksvRecordingDisabled = true),
      stack: "stand-in" });
    const { stream } = camera;

    assert.ok(stream, "the camera holds its delegate");
    assert.equal(camera.accessory.getServiceById(Service.Switch, ProtectReservedNames.SWITCH_HKSV_RECORDING), undefined, "no switch stands with the option off");
    assert.deepEqual([ camera.accessory.context.hksvRecordingDisabled, camera.hksvRecordingSignal.aborted ], [ undefined, false ],
      "the switch's persisted state is dropped, and the recording signal is live");

    tierController(camera).startRecording({ streamId: 1 });

    assert.equal(stream.isRecordingTransmitting, true, "and a recording starts");
  });

  // A write turning the switch off and one turning it on again, sent together, can land within one turn, ahead of the end of the recording in flight.
  test("the HKSV recording switch turned off and on again within one turn ends the recording in flight, and the next recording records", async () => {

    const { camera } = await buildCamera({ codec: "h265", production: true, stack: "stand-in", userOptions: ["Enable.Video.HKSV.Recording.Switch"] });
    const control = tierController(camera);
    const { stream } = camera;
    const on = camera.accessory.getServiceById(Service.Switch, ProtectReservedNames.SWITCH_HKSV_RECORDING)?.getCharacteristic(Characteristic.On);
    const outcomes: string[] = [];

    assert.ok(stream && on, "the camera holds its delegate and stands its HKSV recording switch");

    control.on("recording-ended", (end: { outcome: string }) => outcomes.push(end.outcome));
    control.startRecording({ streamId: 1 });

    const answered = camera.hksvRecordingSignal;
    const writes = [ triggerSet(on, false), triggerSet(on, true) ];

    assert.deepEqual([ answered.aborted, camera.hksvRecordingSignal.aborted, outcomes ], [ true, false, [] ],
      "the vacuity guard: the writes landed within the turn, aborting the recording's signal and putting a fresh one in place, ahead of the recording's end");

    await Promise.all(writes);
    await settle();

    assert.deepEqual(outcomes, ["aborted"], "the recording in flight ends with the outcome aborted, its signal staying aborted");
    assert.equal(stream.isRecordingTransmitting, false, "which leaves nothing in flight");

    control.startRecording({ streamId: 2 });

    assert.equal(stream.isRecordingTransmitting, true, "and the next recording records on the fresh signal");
  });
});

describe("a camera on the stack whose adoption moves", () => {

  test("a camera whose record turns unadopted reads away at the membership note, its package camera with it, and available again once adopted and noted",
    async () => {

      const { camera, id, store } = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265",
        featureFlags: { hasPackageCamera: true, isDoorbell: true }, production: true, stack: "stand-in" });
      const packageCamera = camera.packageCamera;

      assert.ok(packageCamera, "the doorbell composed its package camera");

      const parent = tierController(camera);
      const pkg = tierController(packageCamera);

      store.pushCameraPatch(id, { isAdopted: false });
      await settle();
      camera.noteMembershipChanged();

      assert.deepEqual([ parent.sourceStates.at(-1), pkg.sourceStates.at(-1) ], [ "away", "away" ], "the note takes the camera and its package camera away");

      store.pushCameraPatch(id, { isAdopted: true });
      await settle();
      camera.noteMembershipChanged();

      assert.deepEqual([ parent.sourceStates.at(-1), pkg.sourceStates.at(-1) ], [ "available", "available" ], "and the note on its return brings both back");
    });

  test("a camera whose record has gone reads away at the membership note without throwing", async () => {

    const { camera, id, store } = await buildCamera({ codec: "h265", production: true, stack: "stand-in" });
    const control = tierController(camera);

    store.removeCameraRecord(id);

    assert.doesNotThrow(() => camera.noteMembershipChanged(), "the note reads nothing that throws");
    assert.equal(control.sourceStates.at(-1), "away", "and states the camera away");
  });
});

describe("a camera's status light and night vision on the stack", () => {

  /* Build a camera on the stand-in host with a status light, on, and night vision, off, its operating-mode service standing the way a restart restores it from the
   * accessory cache, since the stand-in's controller builds no services.
   */
  async function buildDetailed(): Promise<BuiltCamera & { indicator: Characteristic; nightVision: Characteristic }> {

    const built = await buildCamera({ codec: "h265", featureFlags: { hasInfrared: true, hasLedStatus: true }, production: true,
      seed: ({ accessory, id, store }) => {

        const config = store.snapshot().cameras.get(id);

        assert.ok(config, "the store holds the camera's record");
        store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: true } });
        accessory.addService(Service.CameraOperatingMode, "Invented Camera");
      }, stack: "stand-in" });
    const service = built.camera.accessory.getService(Service.CameraOperatingMode);

    assert.ok(service, "the camera carries an operating-mode service");
    assert.ok(service.testCharacteristic(Characteristic.CameraOperatingModeIndicator) && service.testCharacteristic(Characteristic.NightVision),
      "which carries the status light and night vision");

    return { ...built, indicator: service.getCharacteristic(Characteristic.CameraOperatingModeIndicator),
      nightVision: service.getCharacteristic(Characteristic.NightVision) };
  }

  test("a status light write and a night vision write on a camera whose controller reads lost are refused with HomeKit's status, storing nothing and commanding " +
    "nothing", async () => {

    const { indicator, nightVision, nvr, projection } = await buildDetailed();

    nvr.client.connection.isLost = true;

    await assert.rejects(triggerSet(indicator, false), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "the status light write is refused");
    await assert.rejects(triggerSet(nightVision, true), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "and so is the night vision write");
    await settle();

    assert.deepEqual([ Boolean(indicator.value), Boolean(nightVision.value) ], [ true, false ], "each setting still reads the camera's own state");
    assert.deepEqual([ commands(projection, "ledSettings"), commands(projection, "ispSettings") ], [ [], [] ], "and neither write commands the camera");
  });

  test("a status light write and a night vision write on an available camera are each stored, and each commands the camera once as the stack reports it",
    async () => {

      const { camera, indicator, nightVision, projection } = await buildDetailed();
      const control = tierController(camera);

      // The camera's handler lets each write through, HAP-NodeJS stores it, and the stack reports it through its controller.
      await triggerSet(indicator, false);
      await triggerSet(nightVision, true);

      assert.deepEqual([ Boolean(indicator.value), Boolean(nightVision.value) ], [ false, true ], "each write is stored");
      assert.deepEqual([ commands(projection, "ledSettings"), commands(projection, "ispSettings") ], [ [], [] ], "and the handler itself commands nothing");

      control.changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
      control.changeOperatingMode({ field: "nightVision", reason: "write", value: true });
      await settle();

      assert.deepEqual([ commands(projection, "ledSettings"), commands(projection, "ispSettings") ],
        [ [{ ledSettings: { isEnabled: false } }], [{ ispSettings: { irLedMode: "auto" } }] ], "each write commands the camera once");
    });

  // The delegate voids the promise applyOperatingModeWrite answers, and a rejection there would go unheard. A write the camera's handler let through can still reach a
  // camera that went away before the stack reported it.
  test("a status light write and a night vision write that reach a camera whose record has gone, or whose controller reads lost, resolve", async () => {

    const gone = await buildDetailed();

    gone.store.removeCameraRecord(gone.id);

    await assert.doesNotReject(gone.camera.applyOperatingModeWrite("operatingModeIndicator", false), "the status light write resolves once the record has gone");
    await assert.doesNotReject(gone.camera.applyOperatingModeWrite("nightVision", true), "and so does the night vision write");

    const lost = await buildDetailed();

    lost.nvr.client.connection.isLost = true;

    await assert.doesNotReject(lost.camera.applyOperatingModeWrite("operatingModeIndicator", false), "the status light write resolves while the controller reads lost");
    await assert.doesNotReject(lost.camera.applyOperatingModeWrite("nightVision", true), "and so does the night vision write");
  });

  test("a night vision write on an available camera commands the camera once", async () => {

    const { camera, nightVision, projection } = await buildDetailed();

    // HomeKit's write passes the camera's handler, which refuses one only while the camera is unavailable, lands on the setting, and the stack reports it through its
    // controller.
    await nightVision.handleSetRequest(true);
    tierController(camera).changeOperatingMode({ field: "nightVision", reason: "write", value: true });
    await settle();

    assert.deepEqual(commands(projection, "ispSettings"), [{ ispSettings: { irLedMode: "auto" } }], "the write commands night vision once");
  });
});

describe("a doorbell's package camera and its status light", () => {

  /* Build a doorbell with a package camera, a status light and night vision, its status light on, with the row's options. On the stand-in host, whose controller
   * builds no services, the operating-mode service stands on the doorbell's accessory and on its package camera's the way a restart restores each from the accessory
   * cache, the package camera's carrying the status light where a row says an earlier run left one there. On a released host HAP-NodeJS's own controllers build them.
   */
  async function buildDoorbell(options: { packageCarriesStatusLight?: boolean; stack: HostStack; userOptions?: string[]; withTier?: (tier: TestTierHost) => void }):
  Promise<BuiltCamera & { packageCamera: ProtectCameraPackage }> {

    const built = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265",
      featureFlags: { hasInfrared: true, hasLedStatus: true, hasPackageCamera: true, isDoorbell: true }, production: true,
      seed: ({ accessory, id, nvr, store }) => {

        const config = store.snapshot().cameras.get(id);

        assert.ok(config, "the store holds the doorbell's record");
        store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: true } });

        if(options.stack !== "stand-in") {

          return;
        }

        const packageAccessory = makeTestAccessory("Invented Camera Package Camera", packageCameraId(config.mac));
        const packageOperatingMode = packageAccessory.addService(Service.CameraOperatingMode, "Invented Camera Package Camera");

        if(options.packageCarriesStatusLight) {

          packageOperatingMode.getCharacteristic(Characteristic.CameraOperatingModeIndicator);
        }

        accessory.addService(Service.CameraOperatingMode, "Invented Camera");
        restoreAccessories(nvr, [packageAccessory]);
      }, stack: options.stack, userOptions: options.userOptions, withTier: options.withTier });
    const { packageCamera } = built.camera;

    assert.ok(packageCamera, "the doorbell composed its package camera");

    return { ...built, packageCamera };
  }

  // The operating-mode service a camera's accessory carries.
  function operatingModeOf(camera: ProtectCamera): Service {

    const service = camera.accessory.getService(Service.CameraOperatingMode);

    assert.ok(service, camera.accessoryName + " carries an operating-mode service");

    return service;
  }

  // What a service's status light and night vision read: whether each stands, and whether the status light reads on where it does.
  function details(service: Service): { nightVision: boolean; statusLight: boolean | undefined } {

    return { nightVision: service.testCharacteristic(Characteristic.NightVision),
      statusLight: service.testCharacteristic(Characteristic.CameraOperatingModeIndicator) ?
        Boolean(service.getCharacteristic(Characteristic.CameraOperatingModeIndicator).value) : undefined };
  }

  test("with the doorbell's status light option on, the package camera's operating-mode service carries the status light, reading the light, and no night vision",
    async () => {

      const { camera, packageCamera, projection } = await buildDoorbell({ stack: "stand-in" });
      const packageService = operatingModeOf(packageCamera);

      assert.equal(packageCamera.usesTierStack, true, "the package camera holds the tier decision");
      assert.deepEqual(details(packageService), { nightVision: false, statusLight: true },
        "its service carries the status light, reading the light, and no night vision");
      assert.deepEqual(details(operatingModeOf(camera)), { nightVision: true, statusLight: true }, "and the doorbell's carries both");

      // HomeKit's write passes the camera's handler, which refuses one only while the camera is unavailable and commands nothing itself: the stack reports the write
      // through its controller instead.
      await packageService.getCharacteristic(Characteristic.CameraOperatingModeIndicator).handleSetRequest(false);
      await settle();

      assert.deepEqual(commands(projection, "ledSettings"), [], "the characteristic commands nothing itself");
    });

  test("a change of the record's status light settings moves the doorbell's status light and the package camera's together", async () => {

    const { camera, id, packageCamera, store } = await buildDoorbell({ stack: "stand-in" });
    const config = store.snapshot().cameras.get(id);
    const statusLights = (): (boolean | undefined)[] => [ details(operatingModeOf(camera)).statusLight, details(operatingModeOf(packageCamera)).statusLight ];

    assert.ok(config, "the store holds the doorbell's record");
    assert.deepEqual(statusLights(), [ true, true ], "the doorbell's status light and the package camera's read the light on");

    store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: false } });
    await settle();

    assert.deepEqual(statusLights(), [ false, false ], "the light turning off moves the doorbell's and the package camera's together");

    store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: true } });
    await settle();

    assert.deepEqual(statusLights(), [ true, true ], "and the light turning on again moves them together");
  });

  test("a write on the package camera's status light commands the shared light with the written value, and a refused command puts the light's state back", async () => {

    const { packageCamera, projection } = await buildDoorbell({ stack: "stand-in" });
    const control = tierController(packageCamera);

    assert.equal(details(operatingModeOf(packageCamera)).statusLight, true, "the package camera carries the status light, reading the light on");

    const indicator = operatingModeOf(packageCamera).getCharacteristic(Characteristic.CameraOperatingModeIndicator);

    control.changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
    await settle();

    assert.deepEqual(commands(projection, "ledSettings"), [{ ledSettings: { isEnabled: false } }], "the write commands the light with its value");

    // HAP-NodeJS carries a write's value to every characteristic of its field before it reports the change, and the controller refuses this command.
    projection.updateRejection = new Error("The invented controller refused the command.");
    indicator.updateValue(false);
    control.changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
    await settle();

    assert.equal(commands(projection, "ledSettings").length, 2, "the second write commands the light as well");
    assert.equal(Boolean(indicator.value), true, "and its refusal leaves the setting reading the light's state");
  });

  test("the package camera's status light refuses a write while its controller reads lost, storing and commanding nothing, and takes one while it is available, " +
    "which commands the shared light once as the stack reports it", async () => {

    const { nvr, packageCamera, projection } = await buildDoorbell({ stack: "stand-in" });
    const indicator = operatingModeOf(packageCamera).getCharacteristic(Characteristic.CameraOperatingModeIndicator);

    nvr.client.connection.isLost = true;

    await assert.rejects(triggerSet(indicator, false), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), "the write is refused while the controller reads lost");

    assert.equal(Boolean(indicator.value), true, "storing nothing");
    assert.deepEqual(commands(projection, "ledSettings"), [], "and commanding nothing");

    nvr.client.connection.isLost = false;
    await triggerSet(indicator, false);
    tierController(packageCamera).changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
    await settle();

    assert.equal(Boolean(indicator.value), false, "a write while the camera is available is stored");
    assert.deepEqual(commands(projection, "ledSettings"), [{ ledSettings: { isEnabled: false } }], "and commands the shared light once");
  });

  test("with the doorbell's status light option off, neither camera carries the status light and a write on the package camera commands nothing", async () => {

    const { camera, packageCamera, projection } = await buildDoorbell({ stack: "stand-in", userOptions: ["Disable.Device.StatusLed"] });

    assert.equal(details(operatingModeOf(packageCamera)).statusLight, undefined, "the package camera carries no status light");
    assert.equal(details(operatingModeOf(camera)).statusLight, undefined, "and neither does the doorbell");

    tierController(packageCamera).changeOperatingMode({ field: "operatingModeIndicator", reason: "write", value: false });
    await settle();

    assert.deepEqual(commands(projection, "ledSettings"), [], "a write commands nothing");
  });

  test("a package camera that falls back to the single-tier camera stack sheds the status light an earlier run left on its operating-mode service", async () => {

    const { packageCamera } = await buildDoorbell({ packageCarriesStatusLight: true, stack: "stand-in",
      withTier: (tier) => { tier.refusal = new Error("The invented description was refused."); } });

    assert.equal(packageCamera.usesTierStack, false, "the package camera fell back to the single-tier camera stack");
    assert.deepEqual(details(operatingModeOf(packageCamera)), { nightVision: false, statusLight: undefined }, "and shed the status light, touching no night vision");
  });

  test("on a released host the package camera's operating-mode service carries no status light and no night vision, a status light change standing none there, " +
    "and the doorbell's carries both", async () => {

    const { camera, id, packageCamera, store } = await buildDoorbell({ stack: "none" });
    const config = store.snapshot().cameras.get(id);

    assert.ok(config, "the store holds the doorbell's record");
    assert.equal(packageCamera.usesTierStack, false, "the package camera stands on the single-tier camera stack");
    assert.deepEqual(details(operatingModeOf(packageCamera)), { nightVision: false, statusLight: undefined }, "its service carries neither");
    assert.deepEqual(details(operatingModeOf(camera)), { nightVision: true, statusLight: true }, "and the doorbell's carries both");

    store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: false } });
    await settle();

    assert.equal(details(operatingModeOf(camera)).statusLight, false, "the doorbell's status light follows the light turning off");
    assert.deepEqual(details(operatingModeOf(packageCamera)), { nightVision: false, statusLight: undefined }, "and the push stands nothing on the package camera's");
  });
});

/* A doorbell's HKSV recording switch is the one switch for the hardware it shares with its package camera, which stands none of its own and answers each recording
 * with its doorbell's signal, whichever stack it stands on.
 */
describe("a doorbell's package camera and its doorbell's HKSV recording switch", () => {

  // Build a doorbell with a package camera and the HKSV recording switch on the host a row names, and read the switch and the package camera.
  async function buildSwitchedDoorbell(stack: HostStack): Promise<BuiltCamera & { packageCamera: ProtectCameraPackage; recordingSwitch: Service }> {

    const built = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265", featureFlags: { hasPackageCamera: true, isDoorbell: true },
      production: true, stack, userOptions: ["Enable.Video.HKSV.Recording.Switch"] });
    const { packageCamera } = built.camera;
    const recordingSwitch = built.camera.accessory.getServiceById(Service.Switch, ProtectReservedNames.SWITCH_HKSV_RECORDING);

    assert.ok(packageCamera && recordingSwitch, "the vacuity guard: the doorbell composed its package camera and stands its HKSV recording switch");
    assert.equal(packageCamera.accessory.getServiceById(Service.Switch, ProtectReservedNames.SWITCH_HKSV_RECORDING), undefined,
      "the package camera stands no switch of its own");

    return { ...built, packageCamera, recordingSwitch };
  }

  test("on the stack, the doorbell's switch turning off ends the package camera's recording in flight and declines later ones, and turning it on records again",
    async () => {

      const { packageCamera, recordingSwitch } = await buildSwitchedDoorbell("stand-in");
      const control = tierController(packageCamera);
      const { stream } = packageCamera;
      const outcomes: string[] = [];

      assert.ok(packageCamera.usesTierStack && stream, "the package camera stands on the stack and holds its delegate");

      control.on("recording-ended", (end: { outcome: string }) => outcomes.push(end.outcome));
      control.startRecording({ streamId: 1 });

      assert.equal(stream.isRecordingTransmitting, true, "a package camera recording starts while the doorbell's switch is on");

      await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), false);
      await settle();

      assert.deepEqual(outcomes, ["aborted"], "turning the doorbell's switch off ends the package camera's recording in flight with the outcome aborted");

      control.startRecording({ streamId: 2 });

      assert.equal(stream.isRecordingTransmitting, false, "and a later package camera recording is declined while the switch is off");

      await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), true);
      control.startRecording({ streamId: 3 });
      await settle();

      assert.equal(stream.isRecordingTransmitting, true, "turning the doorbell's switch on again records the next one");
    });

  test("on the single-tier camera stack, the package camera's recording signal is its doorbell's, aborted while the switch is off and live once it is on again",
    async () => {

      const { camera, packageCamera, recordingSwitch } = await buildSwitchedDoorbell("none");

      assert.equal(packageCamera.usesTierStack, false, "the package camera stands on the single-tier camera stack");
      assert.equal(packageCamera.hksvRecordingSignal.aborted, false, "the package camera's signal is live while the doorbell's switch is on");

      await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), false);

      assert.equal(packageCamera.hksvRecordingSignal, camera.hksvRecordingSignal, "the package camera answers its doorbell's signal");
      assert.equal(packageCamera.hksvRecordingSignal.aborted, true, "which the switch turning off aborts");

      await triggerSet(recordingSwitch.getCharacteristic(Characteristic.On), true);

      assert.deepEqual([ packageCamera.hksvRecordingSignal === camera.hksvRecordingSignal, packageCamera.hksvRecordingSignal.aborted ], [ true, false ],
        "and turning the switch on again gives the doorbell and its package camera the fresh live signal");
    });
});

/* The local run loads a HAP-NodeJS that carries the multi-tier camera stack, on which each row builds a real camera over that HAP-NodeJS with the stack's real
 * controller. These rows read what HAP-NodeJS itself stands on the accessory. CI's released HAP-NodeJS carries no stack, and the rows skip there.
 */
describe("a camera on HAP-NodeJS's own multi-tier camera stack", () => {

  test("a camera with a speaker and two-way audio on stands a Speaker on its accessory, and one without a speaker stands none", { skip: REAL_TIER_STACK_SKIP },
    async () => {

      const talking = await buildCamera({ codec: "h265", featureFlags: { hasSpeaker: true }, production: true, stack: "installed" });
      const silent = await buildCamera({ codec: "h265", production: true, stack: "installed" });

      assert.deepEqual([ talking.camera.usesTierStack, silent.camera.usesTierStack ], [ true, true ], "the vacuity guard: both cameras stand on the stack");
      assert.ok(talking.camera.accessory.getService(Service.Speaker), "the camera with a speaker stands a Speaker");
      assert.equal(silent.camera.accessory.getService(Service.Speaker), undefined, "and the camera without one stands none");
    });

  test("the camera-wide service's status light refuses a write while the controller reads lost and takes one while it is available, with the status light option " +
    "on and off", { skip: REAL_TIER_STACK_SKIP }, async () => {

    for(const userOptions of [ [], ["Disable.Device.StatusLed"] ]) {

      const label = userOptions.length ? "with the option off" : "with the option on";

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, nvr } = await buildCamera({ codec: "h265", featureFlags: { hasLedStatus: true }, production: true, stack: "installed", userOptions });
      const global = camera.accessory.getService(Service.CameraGlobalOperatingMode);

      assert.ok(camera.usesTierStack && global, label + ": the vacuity guard: the camera stands on the stack, whose controller stood the camera-wide service");

      const indicator = global.getCharacteristic(Characteristic.CameraOperatingModeIndicator);
      const before = indicator.value;

      nvr.client.connection.isLost = true;

      // eslint-disable-next-line no-await-in-loop -- Each write is its own step.
      await assert.rejects(triggerSet(indicator, !before), hapStatus(HAPStatus.SERVICE_COMMUNICATION_FAILURE), label + ": a write is refused while the controller " +
        "reads lost");

      assert.equal(indicator.value, before, label + ": storing nothing");

      nvr.client.connection.isLost = false;

      // eslint-disable-next-line no-await-in-loop -- Each write is its own step.
      await assert.doesNotReject(triggerSet(indicator, !before), label + ": and a write is taken while it is available");
    }
  });

  /* Build a camera that reports a status light on HAP-NodeJS's own stack, its light as a row gives it and the status light option as a row gives it, and read the
   * camera-wide service its controller's registration stood and the real controller behind it. With the option off, the camera's own operating-mode service carries
   * no status light, which leaves the camera-wide service's the light's only setting.
   */
  async function buildStatusLight(options: { lightOn: boolean; optionOn: boolean }): Promise<BuiltCamera & { controller: ProtectTierDelegate["controller"];
    indicator: Characteristic; }> {

    const built = await buildCamera({ codec: "h265", featureFlags: { hasLedStatus: true }, production: true,
      seed: ({ id, store }) => {

        const config = store.snapshot().cameras.get(id);

        assert.ok(config, "the store holds the camera's record");
        store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: options.lightOn } });
      }, stack: "installed", userOptions: options.optionOn ? [] : ["Disable.Device.StatusLed"] });
    const { camera } = built;
    const global = camera.accessory.getService(Service.CameraGlobalOperatingMode);

    assert.ok(camera.usesTierStack && global && (camera.stream instanceof ProtectTierDelegate),
      "the vacuity guard: the camera stands on the stack, whose controller stood the camera-wide service");
    assert.equal(camera.accessory.getService(Service.CameraOperatingMode)?.testCharacteristic(Characteristic.CameraOperatingModeIndicator) ?? false, options.optionOn,
      "the camera's own operating-mode service carries the status light exactly where the option is on");

    return { ...built, controller: camera.stream.controller, indicator: global.getCharacteristic(Characteristic.CameraOperatingModeIndicator) };
  }

  // The values the real controller told its status light changes with, for one reason, as a row's step raises them.
  function toldLights(controller: ProtectTierDelegate["controller"], reason: OperatingModeChange["reason"]): boolean[] {

    const told: boolean[] = [];

    controller.on("operating-mode-change", (change: OperatingModeChange) => {

      if((change.field === "operatingModeIndicator") && (change.reason === reason)) {

        told.push(change.value);
      }
    });

    return told;
  }

  test("with the status light option off, a write on the camera-wide service's status light commands nothing and puts the camera's own light back",
    { skip: REAL_TIER_STACK_SKIP }, async () => {

      const { controller, indicator, projection } = await buildStatusLight({ lightOn: true, optionOn: false });
      const told = toldLights(controller, "write");

      assert.equal(Boolean(indicator.value), true, "the camera-wide status light reads the camera's light on");

      await triggerSet(indicator, false);
      await settle();

      assert.deepEqual(told, [false], "the vacuity guard: the controller told HomeKit's write of the light off");
      assert.equal(Boolean(indicator.value), true, "the camera's own light on is put back");
      assert.deepEqual(commands(projection, "ledSettings"), [], "and the write commands nothing");
    });

  test("with the status light option off, the camera-wide service's status light reads the camera's own light from the start and after the controller restores " +
    "another value", { skip: REAL_TIER_STACK_SKIP }, async () => {

    const { controller, indicator, projection } = await buildStatusLight({ lightOn: false, optionOn: false });

    assert.equal(Boolean(indicator.value), false, "the camera-wide status light reads the camera's light off from the start, over HAP-NodeJS's default of on");

    const state = controller.serialize();
    const told = toldLights(controller, "restore");

    assert.ok(state?.operatingMode, "the controller saves an operating mode");

    controller.deserialize({ ...state, operatingMode: { ...state.operatingMode, operatingModeIndicator: true } });
    await settle();

    assert.deepEqual(told, [true], "the vacuity guard: the controller restored the light on");
    assert.equal(Boolean(indicator.value), false, "the camera's own light off is put back");
    assert.deepEqual(commands(projection, "ledSettings"), [], "and nothing is commanded");
  });

  test("with the status light option off, the camera-wide service's status light reads the camera's own light after a factory reset", { skip: REAL_TIER_STACK_SKIP },
    async () => {

      const { controller, indicator, projection } = await buildStatusLight({ lightOn: false, optionOn: false });
      const told = toldLights(controller, "reset");

      controller.handleFactoryReset();
      await settle();

      assert.deepEqual(told, [true], "the vacuity guard: the reset told the light at HAP-NodeJS's default of on");
      assert.equal(Boolean(indicator.value), false, "the camera's own light off is put back");
      assert.deepEqual(commands(projection, "ledSettings"), [], "and nothing is commanded");
    });

  test("with the status light option on, a write on the camera-wide service's status light commands the camera's light, and a refused command puts the light back " +
    "on each service", { skip: REAL_TIER_STACK_SKIP }, async () => {

    const { camera, indicator, projection } = await buildStatusLight({ lightOn: true, optionOn: true });
    const own = camera.accessory.getService(Service.CameraOperatingMode)?.getCharacteristic(Characteristic.CameraOperatingModeIndicator);
    const lights = (): boolean[] => [ Boolean(indicator.value), Boolean(own?.value) ];

    assert.ok(own, "the camera's own operating-mode service carries the status light");

    // The controller refuses the first command, which leaves the camera's light on in its record.
    projection.updateRejection = new Error("The invented controller refused the command.");

    await triggerSet(indicator, false);
    await settle();

    assert.deepEqual(commands(projection, "ledSettings"), [{ ledSettings: { isEnabled: false } }], "the write commands the camera's light with its value");
    assert.deepEqual(lights(), [ true, true ], "and its refusal puts the camera's own light, on, back on each service");

    projection.updateRejection = null;

    await triggerSet(indicator, false);
    await settle();

    assert.equal(commands(projection, "ledSettings").length, 2, "a second write commands the light as well");
    assert.deepEqual(lights(), [ false, false ], "and its command taken, each service reads the light written");
  });

  test("with the doorbell's status light option off, the camera-wide status light of the doorbell and of its package camera each follow the shared light",
    { skip: REAL_TIER_STACK_SKIP }, async () => {

      const { camera, id, store } = await buildCamera({ channels: [ ...RTSP_CHANNELS, PACKAGE_CHANNEL ], codec: "h265",
        featureFlags: { hasLedStatus: true, hasPackageCamera: true, isDoorbell: true }, production: true, stack: "installed",
        userOptions: ["Disable.Device.StatusLed"] });
      const { packageCamera } = camera;
      const config = store.snapshot().cameras.get(id);

      assert.ok(packageCamera && config, "the doorbell composed its package camera");
      assert.deepEqual([ camera, packageCamera ].map((owner) => owner.usesTierStack && (owner.accessory.getService(Service.CameraGlobalOperatingMode) !== undefined)),
        [ true, true ], "the vacuity guard: the doorbell and its package camera each stand on the stack, with the camera-wide service its controller stood");

      const lights = (): boolean[] => [ camera, packageCamera ].map((owner) => Boolean(owner.accessory.getService(Service.CameraGlobalOperatingMode)?.
        getCharacteristic(Characteristic.CameraOperatingModeIndicator).value));

      assert.deepEqual(lights(), [ false, false ], "each camera-wide status light reads the shared light off");

      store.pushCameraPatch(id, { ledSettings: { ...config.ledSettings, isEnabled: true } });
      await settle();

      assert.deepEqual(lights(), [ true, true ], "and the light turning on moves each");
    });

  test("HAP-NodeJS builds a sensor at the defaults, one using the best channel alone with the view and record lists disabled, one serving Medium as the best used, " +
    "one recording a channel alone or viewing one alone, one serving Low alone timeshifted, and one keeping every quality running", { skip: REAL_TIER_STACK_SKIP },
  async () => {

    const cases: { label: string; userOptions: string[] }[] = [

      { label: "the defaults, keeping every tier running", userOptions: [] },
      { label: "the view and record lists disabled, the best channel viewed and recorded alone",
        userOptions: [ "Disable.Video.Stream.View", "Disable.Video.Stream.Record" ] },
      { label: "Medium the best used and kept running", userOptions: [ "Enable.Video.Stream.View=Medium,Low", "Enable.Video.Stream.Record=Medium,Low",
        "Enable.Video.Stream.Timeshift=Medium" ] },
      { label: "High recorded alone and timeshifted", userOptions: [ "Enable.Video.Stream.View=Medium,Low", "Enable.Video.Stream.Timeshift=High" ] },
      { label: "High viewed alone and timeshifted", userOptions: [ "Enable.Video.Stream.Record=Medium,Low", "Enable.Video.Stream.Timeshift=High" ] },
      { label: "Low alone timeshifted, buffered and served beside High and Medium on demand", userOptions: ["Enable.Video.Stream.Timeshift=Low"] },
      { label: "every quality timeshifted", userOptions: ["Enable.Video.Stream.Timeshift"] }
    ];

    for(const { label, userOptions } of cases) {

      // eslint-disable-next-line no-await-in-loop -- Each camera is its own case.
      const { camera, factory, logEntries } = await buildCamera({ codec: "h265", production: true, stack: "installed", userOptions });

      assert.equal(camera.usesTierStack, true, label + ": the camera stands on the stack");
      assert.ok(factory.productionDelegates[0] instanceof ProtectTierDelegate, label + ": on the tier delegate");
      assert.equal(logCount(logEntries, "warn", "modern iOS 27"), 0, label + ": with no refusal");
    }
  });
});
