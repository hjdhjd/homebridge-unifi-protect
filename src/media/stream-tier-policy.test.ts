/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.test.ts: Unit tests for the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack (stream-tier-policy.ts).
 *
 * Each decision is a pure function, and each row drives the real leaf with constructed inputs: the host check over the released HAP object, a stand-in that carries the
 * stack and hosts that carry only part of it; the sensor description over invented channel sets; the source state over its whole input table; and the recording's
 * length over an invented recorder event, that event with one field the reader refuses, and messages that are no object. The enumerations a description reads are the
 * stand-in host's, at HAP-NodeJS's own values, since the released HAP object every suite loads carries none of them.
 */
import { TIER_RECORDER_CHANNEL, carriesTierStack, describeTierSensor, offeredTierChannels, recordingEndedSeconds, tierSourceState } from "./stream-tier-policy.ts";
import type { TierSelection, TierSourceInputs } from "./stream-tier-policy.ts";
import { describe, test } from "node:test";
import { hap, makeTierHost } from "../testing.helpers.ts";
import type { HAP } from "homebridge";
import { PACKAGE_CHANNEL_NAME } from "./resolution.ts";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import assert from "node:assert/strict";
import { makeChannel } from "../camera.fixtures.ts";

// The stand-in host whose enumerations every description below reads.
const tierHap = makeTierHost().hap;

// The selection a camera's options make at the catalog's defaults: every quality available, none kept running beyond the recorded one, and High recorded.
const DEFAULT_SELECTION: TierSelection = { alwaysOn: [], available: [ "HIGH", "MEDIUM", "LOW" ], recorded: "HIGH" };

// An invented channel: its identifier, size, bitrate in bps and frame rate, enabled unless a row says otherwise, and named for its identifier unless a row names it.
function channel(options: { bitrate: number; enabled?: boolean; fps?: number; height: number; id: number; name?: string; width: number }):
ProtectCameraChannelConfig {

  return { ...makeChannel({ fps: options.fps ?? 30, height: options.height, id: options.id, name: options.name ?? ("Channel " + options.id.toString()),
    width: options.width }), bitrate: options.bitrate, enabled: options.enabled ?? true };
}

// The fields of each tier a row compares, in the order the description ranks them, under the selection a row makes or the default one.
function tiersOf(channels: ProtectCameraChannelConfig[], selection: TierSelection = DEFAULT_SELECTION): { bitrate: number; id: number; keepRunning?: boolean;
  quality: number; recorded?: boolean; }[] {

  return describeTierSensor({ channels, hap: tierHap, isPackage: false, selection, uuid: "00000000-0000-4000-8000-000000000001" }).tiers.map(({ bitrate, id,
    keepRunning, quality, recorded }) => ({ bitrate, id, keepRunning, quality, recorded }));
}

// A channel named for each quality, each of its own size with the one named High the largest, which a row narrows or reorders.
const HIGH = channel({ bitrate: 4000000, height: 1080, id: 0, name: "High", width: 1920 });
const MEDIUM = channel({ bitrate: 1500000, height: 720, id: 1, name: "Medium", width: 1280 });
const LOW = channel({ bitrate: 300000, height: 360, id: 2, name: "Low", width: 640 });

describe("the host check (carriesTierStack)", () => {

  test("the stand-in host carries the stack and the released HAP-NodeJS every suite loads does not", () => {

    assert.equal(carriesTierStack(tierHap), true, "the stand-in carries every export and controller method the tier path reads");
    assert.equal(carriesTierStack(hap), false, "the released HAP-NodeJS carries none of them");
  });

  test("a host with the stack's enumerations and without its functions does not carry the stack", () => {

    // Each partial host is the stand-in with members taken away, which reads the same whichever HAP-NodeJS the suites load.
    const { onCameraProblem: _problems, ...withoutProblems } = tierHap;
    const bareController = { prototype: {} };

    assert.equal(carriesTierStack({ ...withoutProblems, CameraController: bareController } as unknown as HAP), false, "the enumerations alone are not the stack");
    assert.equal(carriesTierStack({ ...tierHap, CameraController: bareController } as unknown as HAP), false,
      "nor are they with the problems channel while the controller lacks the stack's methods");
  });

  test("a host missing any one export or controller method the tier path reads does not carry the stack", () => {

    for(const name of [ "CameraSensorIntent", "CameraVideoQuality", "onCameraProblem" ] as const) {

      const { [name]: _omitted, ...rest } = tierHap;

      assert.equal(carriesTierStack(rest as unknown as HAP), false, "a host without " + name);
    }

    // The controller's methods are read through its prototype, which each partial host below carries with every method but one.
    const methods = [ "latestKeyframe", "updateSourceState" ] as const;

    for(const method of methods) {

      const prototype = Object.fromEntries(methods.filter((name) => name !== method).map((name) => [ name, (): void => undefined ]));

      assert.equal(carriesTierStack({ ...tierHap, CameraController: { prototype } } as unknown as HAP), false, "a host whose controller has no " + method);
    }

    assert.equal(carriesTierStack({ ...tierHap, CameraController: { prototype: Object.fromEntries(methods.map((name) => [ name, (): void => undefined ])) } } as
      unknown as HAP), true, "and one carrying latestKeyframe and updateSourceState does, which makes each refusal above the missing method's");
  });
});

describe("the sensor description (describeTierSensor)", () => {

  test("a camera with three channels of distinct sizes ranks them by size into the high, medium and low tiers, the top one recorded and kept running", () => {

    const channels = [ channel({ bitrate: 2000000, height: 720, id: 1, width: 1280 }), channel({ bitrate: 300000, height: 360, id: 2, width: 640 }),
      channel({ bitrate: 8000000, fps: 24, height: 2160, id: 0, width: 3840 }) ];
    const sensor = describeTierSensor({ channels, hap: tierHap, isPackage: false, selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf(channels), [

      { bitrate: 8000, id: 0, keepRunning: true, quality: tierHap.CameraVideoQuality.HIGH, recorded: true },
      { bitrate: 2000, id: 1, keepRunning: undefined, quality: tierHap.CameraVideoQuality.MEDIUM, recorded: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: tierHap.CameraVideoQuality.LOW, recorded: undefined }
    ], "the ranking, the qualities, the kbps bitrates and the top tier's marks");

    assert.deepEqual(sensor.dimensions, { height: 2160, width: 3840 }, "the sensor's size is the top tier's");
    assert.deepEqual(sensor.tiers.map(({ frameRate, height, width }) => ({ frameRate, height, width })), [ { frameRate: 24, height: 2160, width: 3840 },
      { frameRate: 30, height: 720, width: 1280 }, { frameRate: 30, height: 360, width: 640 } ], "each tier runs at its channel's frame rate and size");
    assert.equal(sensor.intent, tierHap.CameraSensorIntent.MAIN, "a camera's sensor watches the scene");
    assert.deepEqual(sensor.audio, { bitrate: 64 }, "its sound is the camera's Opus at the bitrate it sends");
    assert.equal(sensor.uuid, "00000000-0000-4000-8000-000000000001", "and it carries the UUID it was given");
    assert.equal("strict" in sensor, false, "strict stays off");
  });

  test("a camera with two channels takes the high and medium tiers, and a bitrate rounds to the nearest kbps", () => {

    assert.deepEqual(tiersOf([ channel({ bitrate: 499499, height: 480, id: 1, width: 640 }), channel({ bitrate: 3000500, height: 1080, id: 0, width: 1920 }) ]), [

      { bitrate: 3001, id: 0, keepRunning: true, quality: tierHap.CameraVideoQuality.HIGH, recorded: true },
      { bitrate: 499, id: 1, keepRunning: undefined, quality: tierHap.CameraVideoQuality.MEDIUM, recorded: undefined }
    ]);
  });

  test("channels of one size rank by the larger bitrate, and then by the lower identifier", () => {

    assert.deepEqual(tiersOf([ channel({ bitrate: 1000000, height: 720, id: 3, width: 1280 }), channel({ bitrate: 2000000, height: 720, id: 4, width: 1280 }),
      channel({ bitrate: 1000000, height: 720, id: 1, width: 1280 }) ]).map(({ id, quality }) => ({ id, quality })), [

      { id: 4, quality: tierHap.CameraVideoQuality.HIGH },
      { id: 1, quality: tierHap.CameraVideoQuality.MEDIUM },
      { id: 3, quality: tierHap.CameraVideoQuality.LOW }
    ]);
  });

  test("a disabled channel is no tier, and the top enabled channel is the recorded one", () => {

    const channels = [ channel({ bitrate: 8000000, enabled: false, height: 2160, id: 0, width: 3840 }), channel({ bitrate: 2000000, height: 720, id: 1, width: 1280 }),
      channel({ bitrate: 300000, height: 360, id: 2, width: 640 }) ];
    const sensor = describeTierSensor({ channels, hap: tierHap, isPackage: false, selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000002" });

    assert.deepEqual(sensor.tiers.map(({ id }) => id), [ 1, 2 ], "the disabled channel is left out");
    assert.equal(sensor.tiers[0]?.recorded, true, "the top enabled channel is recorded");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "and sizes the sensor");
  });

  test("a doorbell's package camera describes a package sensor over its one channel", () => {

    const sensor = describeTierSensor({ channels: [channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, width: 1600 })], hap: tierHap, isPackage: true,
      selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000003" });

    assert.equal(sensor.intent, tierHap.CameraSensorIntent.PACKAGE, "a package camera watches for packages");
    assert.deepEqual(sensor.tiers.map(({ frameRate, id, keepRunning, quality, recorded }) => ({ frameRate, id, keepRunning, quality, recorded })), [

      { frameRate: 2, id: 3, keepRunning: true, quality: tierHap.CameraVideoQuality.HIGH, recorded: true }
    ], "its one channel is its recorded tier");
  });
});

describe("the channels a camera offers under its stream-quality selection (offeredTierChannels, describeTierSensor)", () => {

  const { HIGH: high, LOW: low, MEDIUM: medium } = tierHap.CameraVideoQuality;

  test("at the defaults, channels named High, Medium and Low in that order of size are each a tier of their own quality, High recorded and kept running", () => {

    const sensor = describeTierSensor({ channels: [ LOW, HIGH, MEDIUM ], hap: tierHap, isPackage: false, selection: DEFAULT_SELECTION,
      uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf([ LOW, HIGH, MEDIUM ]), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 1500, id: 1, keepRunning: undefined, quality: medium, recorded: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "every channel is a tier, High recorded and kept running");
    assert.deepEqual(sensor.dimensions, { height: 1080, width: 1920 }, "and High sizes the sensor");
  });

  test("a narrowed selection offers only its qualities beside the recorded one, and a channel keeps the quality its name states", () => {

    const selection: TierSelection = { ...DEFAULT_SELECTION, available: ["LOW"] };
    const offered = offeredTierChannels({ channels: [ HIGH, MEDIUM, LOW ], selection });

    assert.deepEqual(offered.map(({ channel: { name }, keepRunning, quality, recorded }) => ({ keepRunning, name, quality, recorded })), [

      { keepRunning: true, name: "High", quality: "HIGH", recorded: true },
      { keepRunning: false, name: "Low", quality: "LOW", recorded: false }
    ], "the offered channels, each with the quality its name states and its marks");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selection), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "Medium is left out, and Low stays a low tier rather than taking the second place's medium");
  });

  test("the recorded channel is offered though its quality is not available, and the first offered channel sizes the sensor", () => {

    const selection: TierSelection = { alwaysOn: [], available: ["LOW"], recorded: "MEDIUM" };
    const sensor = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ], hap: tierHap, isPackage: false, selection, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selection), [

      { bitrate: 1500, id: 1, keepRunning: true, quality: medium, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "Medium is offered as the recorded tier, and High is left out");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "the sensor takes Medium's size, the first offered");
  });

  test("the sensor's size is the first offered channel's, not the recorded one's", () => {

    const selection: TierSelection = { ...DEFAULT_SELECTION, recorded: "MEDIUM" };
    const sensor = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ], hap: tierHap, isPackage: false, selection, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selection), [

      { bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: undefined },
      { bitrate: 1500, id: 1, keepRunning: true, quality: medium, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "Medium is recorded and kept running, and High is not kept running");
    assert.deepEqual(sensor.dimensions, { height: 1080, width: 1920 }, "and High, the first offered, sizes the sensor");
  });

  test("the recorded channel is the one named for the recorded quality, though a channel of another name is larger", () => {

    // The channel named Medium is the larger here, and a recorded mark given by rank would land on it.
    const smallHigh = channel({ bitrate: 1500000, height: 720, id: 0, name: "High", width: 1280 });
    const largeMedium = channel({ bitrate: 4000000, height: 1080, id: 1, name: "Medium", width: 1920 });

    assert.deepEqual(tiersOf([ smallHigh, largeMedium, LOW ]), [

      { bitrate: 4000, id: 1, keepRunning: undefined, quality: medium, recorded: undefined },
      { bitrate: 1500, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "the channel named High is recorded and told high, and the larger channel named Medium ranks first and is told medium");
  });

  test("a camera without the recorded quality records from its first ranked channel", () => {

    assert.deepEqual(tiersOf([ HIGH, LOW ], { ...DEFAULT_SELECTION, recorded: "MEDIUM" }), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "High, the first ranked, is recorded, and Low stays low");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], { ...DEFAULT_SELECTION, recorded: null }).map(({ id, recorded }) => ({ id, recorded })),
      [ { id: 0, recorded: true }, { id: 1, recorded: undefined }, { id: 2, recorded: undefined } ], "as does a selection that names no recorded quality");
  });

  test("each offered channel of an always-on quality is kept running beside the recorded one, and an always-on quality that is not offered is no tier", () => {

    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], { ...DEFAULT_SELECTION, alwaysOn: ["LOW"] }).map(({ id, keepRunning }) => ({ id, keepRunning })),
      [ { id: 0, keepRunning: true }, { id: 1, keepRunning: undefined }, { id: 2, keepRunning: true } ], "Low is kept running beside the recorded High");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], { ...DEFAULT_SELECTION, alwaysOn: [ "HIGH", "MEDIUM", "LOW" ] }).map(({ keepRunning }) => keepRunning),
      [ true, true, true ], "every quality always on keeps every tier running");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], { alwaysOn: ["MEDIUM"], available: ["HIGH"], recorded: "HIGH" }), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true }
    ], "Medium, always on but not offered, stands no tier");
  });

  test("a channel of an unknown name is offered under any selection and takes the quality its place among the offered channels gives it", () => {

    const sub = channel({ bitrate: 1500000, height: 720, id: 5, name: "Sub", width: 1280 });

    assert.deepEqual(tiersOf([ HIGH, sub, LOW ]), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 1500, id: 5, keepRunning: undefined, quality: medium, recorded: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "the unknown channel in second place is told medium");
    assert.deepEqual(tiersOf([ HIGH, sub, LOW ], { ...DEFAULT_SELECTION, available: [] }).map(({ id, quality }) => ({ id, quality })),
      [ { id: 0, quality: high }, { id: 5, quality: medium } ], "and with no quality available it is still offered beside the recorded High");
  });

  test("a doorbell's package channel is offered, recorded and kept running under a narrowing selection", () => {

    const packageChannel = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });

    assert.deepEqual(tiersOf([packageChannel], { alwaysOn: [], available: [], recorded: "LOW" }), [

      { bitrate: 500, id: 3, keepRunning: true, quality: high, recorded: true }
    ], "its one channel is its recorded tier, told high by its place");
  });

  test("a camera with no channel named High offers no high tier", () => {

    assert.deepEqual(tiersOf([ MEDIUM, LOW ]), [

      { bitrate: 1500, id: 1, keepRunning: true, quality: medium, recorded: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "Medium is recorded and told medium");
  });

  test("channels sharing one name are each offered once, and only the first ranked of them is recorded", () => {

    const secondHigh = channel({ bitrate: 1500000, height: 720, id: 4, name: "High", width: 1280 });

    assert.deepEqual(tiersOf([ secondHigh, LOW, HIGH ]), [

      { bitrate: 4000, id: 0, keepRunning: true, quality: high, recorded: true },
      { bitrate: 1500, id: 4, keepRunning: undefined, quality: high, recorded: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: undefined }
    ], "one recorded mark, on the larger channel named High, and each channel once");
  });

  test("a camera with no enabled channel describes no tier and a size of zero", () => {

    const sensor = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ].map((entry) => ({ ...entry, enabled: false })), hap: tierHap, isPackage: false,
      selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(sensor.tiers, [], "no tier");
    assert.deepEqual(sensor.dimensions, { height: 0, width: 0 }, "and no size");
  });
});

describe("the source state (tierSourceState)", () => {

  test("the source is away for a shut-down delegate, an unavailable controller, an offline, unadopted or absent camera, or a codec other than HEVC, and recovering " +
    "otherwise while the connection is unhealthy", () => {

    const healthy: TierSourceInputs = { codec: "h265", connectionHealthy: true, controllerAvailable: true, recordAvailable: true, shutDown: false };
    const cases: { expected: ReturnType<typeof tierSourceState>; inputs: Partial<TierSourceInputs>; label: string }[] = [

      { expected: "available", inputs: {}, label: "every input healthy" },
      { expected: "recovering", inputs: { connectionHealthy: false }, label: "an unhealthy connection" },
      { expected: "away", inputs: { shutDown: true }, label: "a shut-down delegate" },
      { expected: "away", inputs: { connectionHealthy: false, shutDown: true }, label: "a shut-down delegate over an unhealthy connection" },
      { expected: "away", inputs: { controllerAvailable: false }, label: "an unavailable controller" },
      { expected: "away", inputs: { connectionHealthy: false, controllerAvailable: false }, label: "an unavailable controller over an unhealthy connection" },
      { expected: "away", inputs: { recordAvailable: false }, label: "an offline camera" },
      { expected: "away", inputs: { codec: "h265", recordAvailable: false }, label: "a record that is present, still naming HEVC, and unavailable, as one unadopted is" },
      { expected: "away", inputs: { codec: null, recordAvailable: false }, label: "a camera whose record has gone" },
      { expected: "away", inputs: { codec: null }, label: "no codec to read" },
      { expected: "away", inputs: { codec: "h264" }, label: "H.264" },
      { expected: "away", inputs: { codec: "av1" }, label: "AV1" },
      { expected: "away", inputs: { codec: "h264", connectionHealthy: false }, label: "H.264 over an unhealthy connection" }
    ];

    for(const { expected, inputs, label } of cases) {

      assert.equal(tierSourceState({ ...healthy, ...inputs }), expected, label);
    }
  });
});

describe("the recording's length (recordingEndedSeconds)", () => {

  // The name is written out here as HAP-NodeJS's recorder gives it, since every other row publishes through the plugin's own constant and would follow a wrong name.
  test("the recorder's channel is named as HAP-NodeJS names it", () => {

    assert.equal(TIER_RECORDER_CHANNEL, "HAP-NodeJS:Camera:BufferRecorder", "the plugin subscribes to the channel HAP-NodeJS's recorder publishes on");
  });

  test("a length is answered for the recorder's ended event of the camera given, with a segment and a finite length, and for no other message", () => {

    const accessoryUUID = "00000000-0000-4000-8000-000000000004";
    const ended = { accessoryUUID, dropped: 0, kind: "recording-ended", outcome: "ended", seconds: 21.5, segments: 5, sensorUUID: "00000000-0000-4000-8000-000000000001",
      sentence: "The invented recording ended.", streamId: 1, tierId: 0 };
    const { seconds: _seconds, ...withoutLength } = ended;
    const cases: { expected: number | undefined; label: string; message: unknown }[] = [

      { expected: 21.5, label: "the ended event of the camera given, with segments and a length", message: ended },
      { expected: undefined, label: "a message that is no object", message: "recording-ended" },
      { expected: undefined, label: "a null message", message: null },
      { expected: undefined, label: "an event of another kind", message: { ...ended, kind: "recording-refused" } },
      { expected: undefined, label: "another camera's event", message: { ...ended, accessoryUUID: "00000000-0000-4000-8000-000000000005" } },
      { expected: undefined, label: "an event naming no camera", message: { ...ended, accessoryUUID: undefined } },
      { expected: undefined, label: "a cancelled recording", message: { ...ended, outcome: "cancelled" } },
      { expected: undefined, label: "a recording that failed", message: { ...ended, outcome: "failed" } },
      { expected: undefined, label: "a recording whose video stopped", message: { ...ended, outcome: "gap" } },
      { expected: undefined, label: "a recording that carried no segment", message: { ...ended, segments: 0 } },
      { expected: undefined, label: "a segment count that is no number", message: { ...ended, segments: "5" } },
      { expected: undefined, label: "a NaN segment count", message: { ...ended, segments: Number.NaN } },
      { expected: undefined, label: "an event without a length", message: withoutLength },
      { expected: undefined, label: "a length that is no number", message: { ...ended, seconds: "21.5" } },
      { expected: undefined, label: "a NaN length", message: { ...ended, seconds: Number.NaN } },
      { expected: undefined, label: "an infinite length", message: { ...ended, seconds: Number.POSITIVE_INFINITY } }
    ];

    for(const { expected, label, message } of cases) {

      assert.equal(recordingEndedSeconds({ accessoryUUID, message }), expected, label);
    }
  });
});
