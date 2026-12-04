/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.test.ts: Unit tests for the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack (stream-tier-policy.ts).
 *
 * Each decision is a pure function, and each row drives the real leaf with constructed inputs: the host check over a released host, a stand-in that carries the stack
 * and hosts that carry only part of it; the sensor description over invented channel sets; the source state over its whole input table; and the recording's length
 * over an invented recorder event, that event with one field the reader refuses, and messages that are no object. The enumerations a description reads are the
 * stand-in host's, at HAP-NodeJS's own values, since a released HAP object carries none of them.
 */
import { TIER_RECORDER_CHANNEL, carriesTierStack, describeTierSensor, offeredTierChannels, recordingEndedSeconds, tierSourceState } from "./stream-tier-policy.ts";
import type { TierSelection, TierSourceInputs } from "./stream-tier-policy.ts";
import { describe, test } from "node:test";
import { makeReleasedHost, makeTierHost } from "../testing.helpers.ts";
import type { HAP } from "homebridge";
import { PACKAGE_CHANNEL_NAME } from "./resolution.ts";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import { STREAM_QUALITY_TIERS } from "../options.ts";
import type { StreamQualityTier } from "../options.ts";
import assert from "node:assert/strict";
import { makeChannel } from "../camera.fixtures.ts";

// The stand-in host whose enumerations every description below reads.
const tierHap = makeTierHost().hap;

// The selection a camera's options make at the catalog's defaults: every quality available and the timeshift option off, which keeps no channel running.
const DEFAULT_SELECTION: TierSelection = { available: [ "HIGH", "MEDIUM", "LOW" ], timeshift: null };

// The selection a camera reads from its options: the qualities its available list names joined with those its timeshift list names, in the tier table's order, as
// the camera joins them, and the timeshift list as it reads.
function selectionOf(available: readonly StreamQualityTier[], timeshift: TierSelection["timeshift"] = null): TierSelection {

  const joined = [ ...available, ...(timeshift ?? []) ];

  return { available: STREAM_QUALITY_TIERS.map(({ tier }) => tier).filter((tier) => joined.includes(tier)), timeshift };
}

// An invented channel: its identifier, size, bitrate in bps and frame rate, enabled unless a row says otherwise, and named for its identifier unless a row names it.
function channel(options: { bitrate: number; enabled?: boolean; fps?: number; height: number; id: number; name?: string; width: number }):
ProtectCameraChannelConfig {

  return { ...makeChannel({ fps: options.fps ?? 30, height: options.height, id: options.id, name: options.name ?? ("Channel " + options.id.toString()),
    width: options.width }), bitrate: options.bitrate, enabled: options.enabled ?? true };
}

// How the recording option names a recorded tier: buffered, or marked on demand.
type RecordedAs = "buffered" | "on demand";

/* The fields of each tier a row compares, in the order the description ranks them, under the selection a row makes or the default one: how the recording option the
 * description answers names the tier, where it names it, and whether the tier is the served one. Every description read here is checked to carry no recorded mark on
 * any tier, since HAP-NodeJS reads the recorded tiers from the recording option alone and would leave a mark on a tier unread, and to name its recorded tiers in the
 * order the sensor lists them.
 */
function tiersOf(channels: ProtectCameraChannelConfig[], selection: TierSelection = DEFAULT_SELECTION): { bitrate: number; id: number; keepRunning?: boolean;
  quality: number; recorded?: RecordedAs; served?: true; }[] {

  const { sensor, servedTierId, tiers } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection, uuid: "00000000-0000-4000-8000-000000000001" });
  const recorded = new Map((tiers ?? []).map(({ id, onDemand }): [ number, RecordedAs ] => [ id, (onDemand === true) ? "on demand" : "buffered" ]));

  assert.equal(sensor.tiers.some((tier) => "recorded" in tier), false, "no tier carries a recorded mark");
  assert.deepEqual([...recorded.keys()], sensor.tiers.map(({ id }) => id).filter((id) => recorded.has(id)), "the recording option names its tiers in the sensor's order");

  return sensor.tiers.map(({ bitrate, id, keepRunning, quality }) => ({ bitrate, id, keepRunning, quality, recorded: recorded.get(id),
    served: (id === servedTierId) ? true : undefined }));
}

// A channel named for each quality, each of its own size with the one named High the largest, which a row narrows or reorders.
const HIGH = channel({ bitrate: 4000000, height: 1080, id: 0, name: "High", width: 1920 });
const MEDIUM = channel({ bitrate: 1500000, height: 720, id: 1, name: "Medium", width: 1280 });
const LOW = channel({ bitrate: 300000, height: 360, id: 2, name: "Low", width: 640 });

describe("the host check (carriesTierStack)", () => {

  test("the stand-in host carries the stack and a released host does not", () => {

    assert.equal(carriesTierStack(tierHap), true, "the stand-in carries every export, controller method and controller event the tier path reads");
    assert.equal(carriesTierStack(makeReleasedHost().hap), false, "a released host carries none of the stack's enumerations, which is no stack");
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

  // The refused-snapshot event is read for presence beside every other member the tier path reads, and a host carrying every member but that event is no stack.
  test("a host whose controller events carry no refused-snapshot event does not carry the stack", () => {

    const { SNAPSHOT_REFUSED: _refused, ...events } = tierHap.CameraControllerEvents;

    assert.equal(carriesTierStack({ ...tierHap, CameraControllerEvents: events } as unknown as HAP), false, "a host without the refused-snapshot event");
    assert.equal(carriesTierStack(tierHap), true, "and the same host with it does, which makes the refusal above the event's");
  });
});

describe("the sensor description (describeTierSensor)", () => {

  test("a camera with three channels of distinct sizes ranks them by size into the high, medium and low tiers, each recorded on demand and the top one served", () => {

    const channels = [ channel({ bitrate: 2000000, height: 720, id: 1, width: 1280 }), channel({ bitrate: 300000, height: 360, id: 2, width: 640 }),
      channel({ bitrate: 8000000, fps: 24, height: 2160, id: 0, width: 3840 }) ];
    const { sensor } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf(channels), [

      { bitrate: 8000, id: 0, keepRunning: undefined, quality: tierHap.CameraVideoQuality.HIGH, recorded: "on demand", served: true },
      { bitrate: 2000, id: 1, keepRunning: undefined, quality: tierHap.CameraVideoQuality.MEDIUM, recorded: "on demand", served: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: tierHap.CameraVideoQuality.LOW, recorded: "on demand", served: undefined }
    ], "the ranking, the qualities, the kbps bitrates, every tier recorded on demand and the top one served, with no tier kept running at the defaults");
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

      { bitrate: 3001, id: 0, keepRunning: undefined, quality: tierHap.CameraVideoQuality.HIGH, recorded: "on demand", served: true },
      { bitrate: 499, id: 1, keepRunning: undefined, quality: tierHap.CameraVideoQuality.MEDIUM, recorded: "on demand", served: undefined }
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

  test("a disabled channel is no tier, and the top enabled channel is the served one", () => {

    const channels = [ channel({ bitrate: 8000000, enabled: false, height: 2160, id: 0, width: 3840 }), channel({ bitrate: 2000000, height: 720, id: 1, width: 1280 }),
      channel({ bitrate: 300000, height: 360, id: 2, width: 640 }) ];
    const { sensor, servedTierId, tiers } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection: DEFAULT_SELECTION,
      uuid: "00000000-0000-4000-8000-000000000002" });

    assert.deepEqual(sensor.tiers.map(({ id }) => id), [ 1, 2 ], "the disabled channel is left out");
    assert.deepEqual(tiers?.map(({ id }) => id), [ 1, 2 ], "and is not recorded");
    assert.equal(servedTierId, 1, "the top enabled channel is served");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "and sizes the sensor");
  });

  test("a doorbell's package camera describes a package sensor over its one channel", () => {

    const packageChannel = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });
    const { sensor, servedTierId, tiers } = describeTierSensor({ channels: [packageChannel], hap: tierHap, parentChannels: [ HIGH, MEDIUM, LOW, packageChannel ],
      selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000003" });

    assert.equal(sensor.intent, tierHap.CameraSensorIntent.PACKAGE, "a package camera watches for packages");
    assert.deepEqual(sensor.tiers, [{ bitrate: 500, frameRate: 2, height: 1200, id: 3, quality: tierHap.CameraVideoQuality.HIGH, width: 1600 }],
      "its one channel is its one tier, carrying no recorded mark and, as its parent buffers nothing at the defaults, not kept running");
    assert.deepEqual(tiers, [{ id: 3, onDemand: true }], "it is recorded on demand");
    assert.equal(servedTierId, 3, "and served");
  });

  /* A doorbell's package camera buffers its channel and keeps it running exactly where its parent buffers a channel it records, which the parent's own primary
   * channels decide under the selection the two share, and never a quality standing in for any of them. Each case states the parent's recorded channels it buffers,
   * which the package camera's one tier then reads. The package channel among the parent's channels is none of the parent's primary channels, and a parent that
   * records nothing buffers nothing.
   */
  test("a doorbell's package camera buffers its channel exactly where its parent buffers a channel it records", () => {

    const packageChannel = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });
    const main = channel({ bitrate: 4000000, height: 1080, id: 7, name: "Main", width: 1920 });
    const every = [ "HIGH", "MEDIUM", "LOW" ] as const;
    const cases: { buffered: string[]; label: string; parent: ProtectCameraChannelConfig[]; selection: TierSelection }[] = [

      { buffered: [], label: "the timeshift option off", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(every) },
      { buffered: [], label: "an emptied list", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(every, []) },
      { buffered: [ "High", "Medium", "Low" ], label: "every quality timeshifted", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(every, every) },
      { buffered: ["Low"], label: "Low timeshifted with every quality available", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(every, ["LOW"]) },
      { buffered: ["Low"], label: "Low timeshifted with Low alone available", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(["LOW"], ["LOW"]) },
      { buffered: ["High"], label: "High timeshifted with Low alone available", parent: [ HIGH, MEDIUM, LOW ], selection: selectionOf(["LOW"], ["HIGH"]) },
      { buffered: ["Low"], label: "Low timeshifted with Medium available on a parent whose Medium is disabled", parent: [ HIGH, { ...MEDIUM, enabled: false }, LOW ],
        selection: selectionOf(["MEDIUM"], ["LOW"]) },
      { buffered: ["Low"], label: "Low timeshifted with Medium available on a parent with no Medium, its package channel among its channels",
        parent: [ HIGH, LOW, packageChannel ], selection: selectionOf(["MEDIUM"], ["LOW"]) },
      { buffered: ["Main"], label: "High timeshifted on a parent whose top channel Protect names Main", parent: [ main, LOW ],
        selection: selectionOf(every, ["HIGH"]) },
      { buffered: ["Low"], label: "Low timeshifted on a parent whose top channel Protect names Main", parent: [ main, LOW ], selection: selectionOf(every, ["LOW"]) },
      { buffered: [], label: "every quality timeshifted on a parent with no channel enabled",
        parent: [ HIGH, MEDIUM, LOW ].map((entry) => ({ ...entry, enabled: false })), selection: selectionOf(every, every) }
    ];

    for(const { buffered, label, parent, selection } of cases) {

      const parentBuffered = offeredTierChannels({ channels: parent.filter(({ name }) => name !== PACKAGE_CHANNEL_NAME), selection })
        .filter(({ keepRunning, recorded }) => keepRunning && recorded).map(({ channel: { name } }) => name);
      const { sensor, tiers } = describeTierSensor({ channels: [packageChannel], hap: tierHap, parentChannels: parent, selection,
        uuid: "00000000-0000-4000-8000-000000000003" });
      const kept = buffered.length > 0;

      assert.deepEqual(parentBuffered, buffered, label + ": the vacuity guard: the parent buffers the recorded channels the row names");
      assert.deepEqual(sensor.tiers.map(({ id, keepRunning }) => ({ id, keepRunning })), [{ id: 3, keepRunning: kept ? true : undefined }],
        label + ": the package channel is kept running exactly where its parent buffers a recorded channel");
      assert.deepEqual(tiers, [kept ? { id: 3 } : { id: 3, onDemand: true }], label + ": and buffered there, and recorded on demand everywhere else");
    }
  });
});

describe("the channels a camera offers under its stream-quality selection (offeredTierChannels, describeTierSensor)", () => {

  const { HIGH: high, LOW: low, MEDIUM: medium } = tierHap.CameraVideoQuality;
  const every = [ "HIGH", "MEDIUM", "LOW" ] as const;

  test("at the defaults, channels named High, Medium and Low in that order of size are each a tier of their own quality, each recorded on demand, High served and " +
    "none kept running", () => {

    const { sensor } = describeTierSensor({ channels: [ LOW, HIGH, MEDIUM ], hap: tierHap, parentChannels: null, selection: DEFAULT_SELECTION,
      uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf([ LOW, HIGH, MEDIUM ]), [

      { bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: true },
      { bitrate: 1500, id: 1, keepRunning: undefined, quality: medium, recorded: "on demand", served: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "every channel is a tier recorded on demand, High served and none kept running");
    assert.deepEqual(sensor.dimensions, { height: 1080, width: 1920 }, "and High sizes the sensor");
  });

  test("a narrowed selection offers only its qualities, records each, serves the best of them, and a channel keeps the quality its name states", () => {

    const selection = selectionOf([ "MEDIUM", "LOW" ]);
    const offered = offeredTierChannels({ channels: [ HIGH, MEDIUM, LOW ], selection });
    const { sensor } = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ], hap: tierHap, parentChannels: null, selection,
      uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(offered.map(({ channel: { name }, keepRunning, quality, recorded, tierQuality }) => ({ keepRunning, name, quality, recorded, tierQuality })), [

      { keepRunning: false, name: "Medium", quality: "MEDIUM", recorded: true, tierQuality: "MEDIUM" },
      { keepRunning: false, name: "Low", quality: "LOW", recorded: true, tierQuality: "LOW" }
    ], "the offered channels, each with the quality its name states, the quality its tier is told as and its marks");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selection), [

      { bitrate: 1500, id: 1, keepRunning: undefined, quality: medium, recorded: "on demand", served: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "High is left out, and Medium and Low keep their own qualities rather than taking the high and medium their places would give them");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "and Medium, the served channel and the first offered, sizes the sensor");
  });

  test("a camera serves its best available channel, the first ranked one offered, though a smaller channel's name states a higher quality", () => {

    // The channel named Medium is the larger here, and a served mark given by the name stating the higher quality would land on the smaller channel named High.
    const smallHigh = channel({ bitrate: 1500000, height: 720, id: 0, name: "High", width: 1280 });
    const largeMedium = channel({ bitrate: 4000000, height: 1080, id: 1, name: "Medium", width: 1920 });

    assert.deepEqual(tiersOf([ smallHigh, largeMedium, LOW ]), [

      { bitrate: 4000, id: 1, keepRunning: undefined, quality: medium, recorded: "on demand", served: true },
      { bitrate: 1500, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "the larger channel named Medium ranks first and is served, told medium, and the channel named High is told high");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selectionOf(["LOW"])).map(({ id, recorded, served }) => ({ id, recorded, served })),
      [{ id: 2, recorded: "on demand", served: true }], "and a camera with Low alone available records and serves Low");
  });

  // Where the selection makes none of the camera's channels available, the first ranked channel is recorded and offered alone, which leaves the camera a tier to
  // stream and record from: an emptied available list, and one naming only a quality the camera has no channel for.
  test("a selection that makes none of the camera's channels available records and offers the first ranked channel alone", () => {

    const cases: { channels: ProtectCameraChannelConfig[]; label: string; selection: TierSelection }[] = [

      { channels: [ HIGH, MEDIUM, LOW ], label: "nothing available", selection: selectionOf([]) },
      { channels: [ HIGH, MEDIUM, LOW ], label: "nothing available with an emptied timeshift list", selection: selectionOf([], []) },
      { channels: [ HIGH, LOW ], label: "Medium available on a camera with no channel named Medium", selection: selectionOf(["MEDIUM"]) },
      { channels: [ LOW, HIGH ], label: "Medium available on a camera with no Medium, its channels listed out of rank order", selection: selectionOf(["MEDIUM"], []) }
    ];

    for(const { channels, label, selection } of cases) {

      const { sensor, servedTierId } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection, uuid: "00000000-0000-4000-8000-000000000001" });

      assert.deepEqual(tiersOf(channels, selection), [{ bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: true }],
        label + ": High alone is offered, recorded on demand, served, told high and not kept running");
      assert.deepEqual([ servedTierId, sensor.dimensions ], [ 0, { height: 1080, width: 1920 } ], label + ": and the served tier and the sensor's size are High's");
    }
  });

  test("each offered channel whose quality the timeshift list names is kept running and buffered, the served one is the best buffered, and a listed quality without a " +
    "channel is no tier", () => {

    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selectionOf(every, [ "HIGH", "LOW" ])).map(({ id, keepRunning, recorded, served }) => ({ id, keepRunning, recorded,
      served })), [ { id: 0, keepRunning: true, recorded: "buffered", served: true }, { id: 1, keepRunning: undefined, recorded: "on demand", served: undefined },
      { id: 2, keepRunning: true, recorded: "buffered", served: undefined } ],
    "High and Low are kept running and buffered, Medium is recorded on demand, and High is served");
    assert.deepEqual(tiersOf([ HIGH, MEDIUM, LOW ], selectionOf(every, every)).map(({ keepRunning, recorded }) => [ keepRunning, recorded ]),
      [ [ true, "buffered" ], [ true, "buffered" ], [ true, "buffered" ] ], "every quality listed keeps every tier running and buffers it");
    assert.deepEqual(tiersOf([ HIGH, LOW ], selectionOf(["HIGH"], [ "MEDIUM", "LOW" ])), [

      { bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: undefined },
      { bitrate: 300, id: 2, keepRunning: true, quality: low, recorded: "buffered", served: true }
    ], "Medium, listed on a camera with no channel named Medium, stands no tier, and Low, listed, is offered, kept running, buffered and served beside High on demand");
  });

  /* Every list the timeshift option reads against every set of qualities the available list names, each joined as the camera joins them. The camera records each
   * channel it offers, each named for a quality of its own, keeps each running and buffers it exactly where the list names its quality, and serves the best buffered
   * channel, or its best available channel where none is buffered, which is High where the selection makes none available.
   */
  test("under every timeshift list and every available selection, every offered channel is recorded, each is kept running and buffered exactly where it is listed, " +
    "and the best buffered one is served, or the best available where none is", () => {

    const lists: TierSelection["timeshift"][] = [ null, [], every, ["HIGH"], ["LOW"] ];
    const subsets: StreamQualityTier[][] = [ [], ["HIGH"], ["MEDIUM"], ["LOW"], [ "HIGH", "MEDIUM" ], [ "HIGH", "LOW" ], [ "MEDIUM", "LOW" ], [...every] ];

    for(const timeshift of lists) {

      for(const available of subsets) {

        const selection = selectionOf(available, timeshift);
        const listed = (timeshift === null) ? "with the option off" : ((timeshift.length > 0) ? timeshift.join(", ") : "nothing");
        const label = "available " + ((available.length > 0) ? available.join(", ") : "none") + ", timeshifting " + listed;
        const offered = offeredTierChannels({ channels: [ LOW, HIGH, MEDIUM ], selection });
        const expected: readonly StreamQualityTier[] = (selection.available.length > 0) ? selection.available : ["HIGH"];
        const kept = expected.map((quality) => timeshift?.includes(quality) === true);
        const served = expected[kept.indexOf(true)] ?? expected[0];

        assert.deepEqual(offered.map(({ quality }) => quality), expected, label + ": the offered channels, every one available or High alone");
        assert.deepEqual(offered.map(({ recorded }) => recorded), expected.map(() => true), label + ": every offered channel is recorded");
        assert.deepEqual(offered.map(({ keepRunning }) => keepRunning), kept, label + ": each is kept running exactly where the list names its quality");
        assert.deepEqual(tiersOf([ LOW, HIGH, MEDIUM ], selection).map(({ recorded, served: isServed }) => [ recorded, isServed ]),
          expected.map((quality, index) => [ kept[index] ? "buffered" : "on demand", (quality === served) ? true : undefined ]),
          label + ": each is buffered exactly where it is kept running, and the best buffered one is served, or the best where none is");
      }
    }
  });

  /* A camera records one channel of each quality its tiers are told as, since HAP-NodeJS records no two tiers of one quality: the first ranked channel of that
   * quality kept running, or its first ranked one where none is. A channel whose name states no quality takes its tier's quality by its place, which can match a
   * later channel's named quality, and a timeshifted channel of that quality is then the one recorded and buffered, rather than the earlier channel on demand.
   */
  test("a camera records one channel of each tier quality, a kept-running one ahead of an earlier one that is not, and an unnamed top channel ahead of High", () => {

    const sub = channel({ bitrate: 1500000, height: 720, id: 5, name: "Sub", width: 1280 });
    const smallMedium = channel({ bitrate: 800000, height: 480, id: 6, name: "Medium", width: 854 });
    const main = channel({ bitrate: 8000000, height: 2160, id: 7, name: "Main", width: 3840 });

    assert.deepEqual(tiersOf([ HIGH, sub, smallMedium, LOW ], selectionOf(every, ["MEDIUM"])).map(({ bitrate: _bitrate, ...tier }) => tier), [

      { id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: undefined },
      { id: 5, keepRunning: undefined, quality: medium, recorded: undefined, served: undefined },
      { id: 6, keepRunning: true, quality: medium, recorded: "buffered", served: true },
      { id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "the timeshifted Medium is recorded and buffered for the medium tier, and the unnamed channel told medium by its place ahead of it is not recorded");

    const cases: { expected: { id: number; keepRunning?: true; recorded?: RecordedAs; served?: true }[]; label: string; selection: TierSelection }[] = [

      { expected: [ { id: 7, recorded: "on demand", served: true }, { id: 0 }, { id: 2, recorded: "on demand" } ], label: "the option off",
        selection: selectionOf(every) },
      { expected: [ { id: 7, keepRunning: true, recorded: "buffered", served: true }, { id: 0, keepRunning: true }, { id: 2, recorded: "on demand" } ],
        label: "High timeshifted", selection: selectionOf(every, ["HIGH"]) },
      { expected: [ { id: 7, recorded: "on demand" }, { id: 0 }, { id: 2, keepRunning: true, recorded: "buffered", served: true } ], label: "Low timeshifted",
        selection: selectionOf(every, ["LOW"]) },
      { expected: [ { id: 7, keepRunning: true, recorded: "buffered", served: true }, { id: 0, keepRunning: true }, { id: 2, keepRunning: true, recorded: "buffered" } ],
        label: "every quality timeshifted", selection: selectionOf(every, every) }
    ];

    for(const { expected, label, selection } of cases) {

      assert.deepEqual(tiersOf([ HIGH, main, LOW ], selection).map(({ id, keepRunning, quality, recorded, served }) => ({ id, quality,
        ...((keepRunning === true) ? { keepRunning } : {}), ...((recorded !== undefined) ? { recorded } : {}), ...((served === true) ? { served } : {}) })),
      expected.map((entry, index) => ({ ...entry, quality: [ high, high, low ][index] })),
      label + ": the unnamed top channel and High are both told high, and the top one, kept running wherever High is, is the one recorded for the high tier");
    }
  });

  /* The best available channel whose name states no quality reads the timeshift list for the highest quality the selection makes available, or for High, the tier
   * table's highest, where it makes none available, which only a selection handed over directly reaches, since the camera joins every timeshifted quality into the
   * available list. A camera's top channel Protect names otherwise is one, and so is a doorbell's package channel, offered alone. Any other channel of such a name is
   * never kept running.
   */
  test("the best available channel whose name states no quality is kept running where the timeshift list names the highest available quality, or High where none is",
    () => {

      const packageChannel = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });
      const main = channel({ bitrate: 4000000, height: 1080, id: 7, name: "Main", width: 1920 });
      const cases: { channels: ProtectCameraChannelConfig[]; expected: boolean[]; label: string; selection: TierSelection }[] = [

        { channels: [packageChannel], expected: [false], label: "the package channel, every quality available, the option off", selection: selectionOf(every) },
        { channels: [packageChannel], expected: [false], label: "the package channel, every quality available, an emptied list", selection: selectionOf(every, []) },
        { channels: [packageChannel], expected: [true], label: "the package channel, every quality available and listed", selection: selectionOf(every, every) },
        { channels: [packageChannel], expected: [false], label: "the package channel, every quality available, Low listed", selection: selectionOf(every, ["LOW"]) },
        { channels: [packageChannel], expected: [true], label: "the package channel, Low available and listed", selection: selectionOf(["LOW"], ["LOW"]) },
        { channels: [packageChannel], expected: [false], label: "the package channel, Medium available, Low listed", selection: selectionOf(["MEDIUM"], ["LOW"]) },
        { channels: [packageChannel], expected: [false], label: "the package channel, nothing available, the option off", selection: selectionOf([]) },
        { channels: [packageChannel], expected: [true], label: "the package channel, nothing available as handed over, High listed",
          selection: { available: [], timeshift: ["HIGH"] } },
        { channels: [packageChannel], expected: [false], label: "the package channel, nothing available as handed over, Low listed",
          selection: { available: [], timeshift: ["LOW"] } },
        { channels: [ main, LOW ], expected: [ false, false ], label: "a top channel named Main, every quality available, the option off",
          selection: selectionOf(every) },
        { channels: [ main, LOW ], expected: [ false, false ], label: "a top channel named Main, every quality available, an emptied list",
          selection: selectionOf(every, []) },
        { channels: [ main, LOW ], expected: [ true, true ], label: "a top channel named Main, every quality available and listed",
          selection: selectionOf(every, every) },
        { channels: [ main, LOW ], expected: [ false, true ], label: "a top channel named Main, every quality available, Low listed",
          selection: selectionOf(every, ["LOW"]) },
        { channels: [ main, LOW ], expected: [ true, false ], label: "a top channel named Main, every quality available, High listed",
          selection: selectionOf(every, ["HIGH"]) },
        { channels: [ main, LOW ], expected: [ true, true ], label: "a top channel named Main, Low available and listed", selection: selectionOf(["LOW"], ["LOW"]) },
        { channels: [ main, LOW ], expected: [ true, false ], label: "a top channel named Main, Medium and Low available, Medium listed",
          selection: selectionOf([ "MEDIUM", "LOW" ], ["MEDIUM"]) },
        { channels: [ main, LOW ], expected: [ false, true ], label: "a top channel named Main, Medium available, Low listed",
          selection: selectionOf(["MEDIUM"], ["LOW"]) }
      ];

      for(const { channels, expected, label, selection } of cases) {

        const offered = offeredTierChannels({ channels, selection });

        assert.deepEqual(offered.map((entry) => [ entry.channel.id, entry.recorded ]), channels.map(({ id }) => [ id, true ]),
          label + ": the vacuity guard: every channel is offered, the first the best available, and each is recorded for a tier quality of its own");
        assert.deepEqual(offered.map((entry) => entry.keepRunning), expected, label);
      }

      const sub = channel({ bitrate: 1500000, height: 720, id: 5, name: "Sub", width: 1280 });

      assert.deepEqual(offeredTierChannels({ channels: [ HIGH, sub, LOW ], selection: selectionOf(every, every) })
        .map(({ channel: { name }, keepRunning }) => ({ keepRunning, name })), [ { keepRunning: true, name: "High" }, { keepRunning: false, name: "Sub" },
        { keepRunning: true, name: "Low" } ], "a channel named Sub that is not the best available is not kept running, though every quality is listed");
    });

  test("a channel of an unknown name is offered under any selection and takes the quality its place among the offered channels gives it", () => {

    const sub = channel({ bitrate: 1500000, height: 720, id: 5, name: "Sub", width: 1280 });

    assert.deepEqual(tiersOf([ HIGH, sub, LOW ]), [

      { bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: true },
      { bitrate: 1500, id: 5, keepRunning: undefined, quality: medium, recorded: "on demand", served: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "the unknown channel in second place is told medium, and recorded as the medium tier");
    assert.deepEqual(tiersOf([ HIGH, sub, LOW ], selectionOf([])).map(({ id, quality, recorded, served }) => ({ id, quality, recorded, served })),
      [{ id: 5, quality: high, recorded: "on demand", served: true }],
      "and with no quality available it alone is offered, the best available channel, recorded, served and told high by its place");
  });

  test("a doorbell's package channel is offered, recorded and served under any selection, told high by its place", () => {

    const packageChannel = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });

    assert.deepEqual(tiersOf([packageChannel], selectionOf([])), [

      { bitrate: 500, id: 3, keepRunning: undefined, quality: high, recorded: "on demand", served: true }
    ], "its one channel is its recorded and served tier with no quality available");
  });

  test("a camera with no channel named High offers no high tier", () => {

    assert.deepEqual(tiersOf([ MEDIUM, LOW ]), [

      { bitrate: 1500, id: 1, keepRunning: undefined, quality: medium, recorded: "on demand", served: true },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "Medium is served and told medium");
  });

  test("channels sharing one name are each offered once, and only the first ranked of them is recorded", () => {

    const secondHigh = channel({ bitrate: 1500000, height: 720, id: 4, name: "High", width: 1280 });

    assert.deepEqual(tiersOf([ secondHigh, LOW, HIGH ]), [

      { bitrate: 4000, id: 0, keepRunning: undefined, quality: high, recorded: "on demand", served: true },
      { bitrate: 1500, id: 4, keepRunning: undefined, quality: high, recorded: undefined, served: undefined },
      { bitrate: 300, id: 2, keepRunning: undefined, quality: low, recorded: "on demand", served: undefined }
    ], "one recorded high tier, the larger channel named High, and each channel once");
    assert.deepEqual(tiersOf([ secondHigh, LOW, HIGH ], selectionOf(every, ["HIGH"])).map(({ id, recorded }) => ({ id, recorded })),
      [ { id: 0, recorded: "buffered" }, { id: 4, recorded: undefined }, { id: 2, recorded: "on demand" } ],
      "and with High timeshifted, both channels named High are kept running and the larger alone is recorded");
  });

  test("a camera with no enabled channel describes no tier, no recorded tier, no served tier and a size of zero", () => {

    const { sensor, servedTierId, tiers } = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ].map((entry) => ({ ...entry, enabled: false })), hap: tierHap,
      parentChannels: null, selection: DEFAULT_SELECTION, uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(sensor.tiers, [], "no tier");
    assert.equal(tiers, undefined, "no recorded tier, which leaves the recording option's tiers out");
    assert.equal(servedTierId, null, "no served tier");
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
