/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.test.ts: Unit tests for the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack (stream-tier-policy.ts).
 *
 * Each decision is a pure function, and each row drives the real leaf with constructed inputs: the host check over a released host, a stand-in that carries the stack
 * and hosts that carry only part of it; the channels a camera uses and the sensor description over invented channel sets; the source state over its whole input
 * table; and the recording's length over an invented recorder event, that event with one field the reader refuses, and messages that are no object. The enumerations
 * a description reads are the stand-in host's, at HAP-NodeJS's own values, since a released HAP object carries none of them.
 */
import type { CameraTierUse, CameraVideoTierOptions } from "@homebridge/hap-nodejs";
import { TIER_RECORDER_CHANNEL, carriesTierStack, describeTierSensor, recordingEndedSeconds, tierChannels, tierSourceState } from "./stream-tier-policy.ts";
import type { TierSelection, TierSourceInputs } from "./stream-tier-policy.ts";
import { describe, test } from "node:test";
import { makeReleasedHost, makeTierHost } from "../testing.helpers.ts";
import type { HAP } from "homebridge";
import { PACKAGE_CHANNEL_NAME } from "./resolution.ts";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import type { StreamQualityTier } from "../options.ts";
import assert from "node:assert/strict";
import { makeChannel } from "../camera.fixtures.ts";
import { makeTierSelection } from "./testing.helpers.ts";

// The stand-in host whose enumerations every description below reads.
const tierHap = makeTierHost().hap;

// Every quality, in the tier table's order.
const EVERY: readonly StreamQualityTier[] = [ "HIGH", "MEDIUM", "LOW" ];

// An invented channel: its identifier, size, bitrate in bps and frame rate, enabled unless a row says otherwise, and named for its identifier unless a row names it.
function channel(options: { bitrate: number; enabled?: boolean; fps?: number; height: number; id: number; name?: string; width: number }):
ProtectCameraChannelConfig {

  return { ...makeChannel({ fps: options.fps ?? 30, height: options.height, id: options.id, name: options.name ?? ("Channel " + options.id.toString()),
    width: options.width }), bitrate: options.bitrate, enabled: options.enabled ?? true };
}

// The fields of each tier a row compares: its bitrate, identifier and quality, its use, each supply mark it states, and whether it is the served one.
interface TierRow {

  bitrate: number;
  id: number;
  keepRunning?: true;
  quality: number;
  recordOnDemand?: true;
  served?: true;
  use: CameraTierUse;
}

/* Each tier of the description under the selection a row makes, or every quality viewed and recorded with the timeshift option off, in the order the description
 * ranks them, with a supply mark or the served mark present only where it holds. Every description read here is checked to state each tier's use, to state each
 * supply mark only as true, and to state no supply member a tier's use refuses, which HAP-NodeJS refuses at construction.
 */
function tiersOf(channels: ProtectCameraChannelConfig[], selection: TierSelection = makeTierSelection()): TierRow[] {

  const { sensor, servedTierId } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection, uuid: "00000000-0000-4000-8000-000000000001" });

  // Each tier is read through every member a tier states, as HAP-NodeJS reads it, since a tier read as the union narrows to never inside a check of a member its use
  // refuses.
  const tiers: readonly CameraVideoTierOptions[] = sensor.tiers;

  return tiers.map((tier) => {

    assert.ok(tier.use !== undefined, "the tier " + tier.id.toString() + " states its use");
    assert.ok((tier.keepRunning !== false) && (tier.recordOnDemand !== false), "the tier " + tier.id.toString() + " states a supply mark only as true");
    assert.ok(!((tier.use === "record") && (tier.keepRunning !== undefined)) && !((tier.use === "view") && (tier.recordOnDemand !== undefined)),
      "the tier " + tier.id.toString() + " states no supply member its use refuses");

    return { bitrate: tier.bitrate, id: tier.id, ...((tier.keepRunning === true) ? { keepRunning: true } : {}), quality: tier.quality,
      ...((tier.recordOnDemand === true) ? { recordOnDemand: true } : {}), ...((tier.id === servedTierId) ? { served: true } : {}), use: tier.use };
  });
}

// The fields of each tier a row compares, its bitrate left out, which a row about the uses, the marks and the qualities reads.
function usesOf(channels: ProtectCameraChannelConfig[], selection: TierSelection = makeTierSelection()): Omit<TierRow, "bitrate">[] {

  return tiersOf(channels, selection).map(({ bitrate: _bitrate, ...tier }) => tier);
}

// A channel named for each quality, each of its own size with the one named High the largest, which a row narrows or reorders.
const HIGH = channel({ bitrate: 4000000, height: 1080, id: 0, name: "High", width: 1920 });
const MEDIUM = channel({ bitrate: 1500000, height: 720, id: 1, name: "Medium", width: 1280 });
const LOW = channel({ bitrate: 300000, height: 360, id: 2, name: "Low", width: 640 });

// A channel whose name states no quality, of the medium channel's size, a doorbell's package channel, and a top channel Protect names otherwise.
const SUB = channel({ bitrate: 1500000, height: 720, id: 5, name: "Sub", width: 1280 });
const PACKAGE = channel({ bitrate: 500000, fps: 2, height: 1200, id: 3, name: PACKAGE_CHANNEL_NAME, width: 1600 });
const MAIN = channel({ bitrate: 4000000, height: 1080, id: 7, name: "Main", width: 1920 });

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

  test("a camera with three channels of distinct sizes ranks them by size into the high, medium and low tiers, each viewed and recorded on demand and the top one " +
    "served", () => {

    const channels = [ channel({ bitrate: 2000000, height: 720, id: 1, width: 1280 }), channel({ bitrate: 300000, height: 360, id: 2, width: 640 }),
      channel({ bitrate: 8000000, fps: 24, height: 2160, id: 0, width: 3840 }) ];
    const { sensor } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection: makeTierSelection(), uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf(channels), [

      { bitrate: 8000, id: 0, quality: tierHap.CameraVideoQuality.HIGH, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 2000, id: 1, quality: tierHap.CameraVideoQuality.MEDIUM, recordOnDemand: true, use: "both" },
      { bitrate: 300, id: 2, quality: tierHap.CameraVideoQuality.LOW, recordOnDemand: true, use: "both" }
    ], "the ranking, the qualities, the kbps bitrates, every tier viewed and recorded on demand and the top one served, with no tier kept running");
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

      { bitrate: 3001, id: 0, quality: tierHap.CameraVideoQuality.HIGH, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 499, id: 1, quality: tierHap.CameraVideoQuality.MEDIUM, recordOnDemand: true, use: "both" }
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
    const { sensor, servedTierId } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection: makeTierSelection(),
      uuid: "00000000-0000-4000-8000-000000000002" });

    assert.deepEqual(sensor.tiers.map(({ id, use }) => ({ id, use })), [ { id: 1, use: "both" }, { id: 2, use: "both" } ],
      "the disabled channel is left out, neither viewed nor recorded");
    assert.equal(servedTierId, 1, "the top enabled channel is served");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "and sizes the sensor");
  });

  test("a doorbell's package camera describes a package sensor over its one channel, viewed and recorded", () => {

    const { sensor, servedTierId } = describeTierSensor({ channels: [PACKAGE], hap: tierHap, parentChannels: [ HIGH, MEDIUM, LOW, PACKAGE ],
      selection: makeTierSelection(), uuid: "00000000-0000-4000-8000-000000000003" });

    assert.equal(sensor.intent, tierHap.CameraSensorIntent.PACKAGE, "a package camera watches for packages");
    assert.deepEqual(sensor.tiers, [{ bitrate: 500, frameRate: 2, height: 1200, id: 3, quality: tierHap.CameraVideoQuality.HIGH, recordOnDemand: true, use: "both",
      width: 1600 }], "its one channel is its one tier, viewed and recorded, and, as its parent buffers nothing with the timeshift option off, recorded on demand");
    assert.equal(servedTierId, 3, "and served");
  });

  /* A doorbell's package camera always views and records its one channel, and buffers it and keeps it running exactly where its parent buffers a channel it
   * records, which the parent's own primary channels decide under the selection the two share, and never a quality standing in for any of them. Each case states
   * the parent's recorded channels it buffers, which the package camera's one tier then reads: a timeshifted channel the parent views alone, or uses for nothing,
   * buffers nothing. The package channel among the parent's channels is none of the parent's primary channels, and a parent with no channel enabled buffers nothing.
   */
  test("a doorbell's package camera always views and records its channel, and buffers it exactly where its parent buffers a channel it records", () => {

    const cases: { buffered: string[]; label: string; parent: ProtectCameraChannelConfig[]; selection: TierSelection }[] = [

      { buffered: [], label: "the timeshift option off", parent: [ HIGH, MEDIUM, LOW ], selection: makeTierSelection() },
      { buffered: [], label: "an emptied list", parent: [ HIGH, MEDIUM, LOW ], selection: makeTierSelection({ timeshift: [] }) },
      { buffered: [ "High", "Medium", "Low" ], label: "every quality timeshifted", parent: [ HIGH, MEDIUM, LOW ], selection: makeTierSelection({ timeshift: EVERY }) },
      { buffered: ["Low"], label: "Low timeshifted", parent: [ HIGH, MEDIUM, LOW ], selection: makeTierSelection({ timeshift: ["LOW"] }) },
      { buffered: ["Low"], label: "Low timeshifted, viewed and recorded alone", parent: [ HIGH, MEDIUM, LOW ],
        selection: makeTierSelection({ record: ["LOW"], timeshift: ["LOW"], view: ["LOW"] }) },
      { buffered: [], label: "High timeshifted, with Low alone viewed and recorded", parent: [ HIGH, MEDIUM, LOW ],
        selection: makeTierSelection({ record: ["LOW"], timeshift: ["HIGH"], view: ["LOW"] }) },
      { buffered: [], label: "High timeshifted and viewed, with Low alone recorded", parent: [ HIGH, MEDIUM, LOW ],
        selection: makeTierSelection({ record: ["LOW"], timeshift: ["HIGH"] }) },
      { buffered: ["High"], label: "High timeshifted, with the record list emptied", parent: [ HIGH, MEDIUM, LOW ],
        selection: makeTierSelection({ record: [], timeshift: ["HIGH"] }) },
      { buffered: ["Low"], label: "Low timeshifted with Medium and Low viewed and recorded on a parent whose Medium is disabled",
        parent: [ HIGH, { ...MEDIUM, enabled: false }, LOW ],
        selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["LOW"], view: [ "MEDIUM", "LOW" ] }) },
      { buffered: ["Low"], label: "Low timeshifted with Medium and Low viewed and recorded on a parent with no Medium, its package channel among its channels",
        parent: [ HIGH, LOW, PACKAGE ], selection: makeTierSelection({ record: [ "MEDIUM", "LOW" ], timeshift: ["LOW"], view: [ "MEDIUM", "LOW" ] }) },
      { buffered: ["Main"], label: "High timeshifted on a parent whose top channel Protect names Main", parent: [ MAIN, LOW ],
        selection: makeTierSelection({ timeshift: ["HIGH"] }) },
      { buffered: ["Low"], label: "Low timeshifted on a parent whose top channel Protect names Main", parent: [ MAIN, LOW ],
        selection: makeTierSelection({ timeshift: ["LOW"] }) },
      { buffered: [], label: "every quality timeshifted on a parent with no channel enabled",
        parent: [ HIGH, MEDIUM, LOW ].map((entry) => ({ ...entry, enabled: false })), selection: makeTierSelection({ timeshift: EVERY }) }
    ];

    for(const { buffered, label, parent, selection } of cases) {

      const parentBuffered = tierChannels({ channels: parent.filter(({ name }) => name !== PACKAGE_CHANNEL_NAME), selection })
        .filter(({ keepRunning, use }) => keepRunning && (use !== "view")).map(({ channel: { name } }) => name);
      const { sensor, servedTierId } = describeTierSensor({ channels: [PACKAGE], hap: tierHap, parentChannels: parent, selection,
        uuid: "00000000-0000-4000-8000-000000000003" });
      const kept = buffered.length > 0;

      assert.deepEqual(parentBuffered, buffered, label + ": the vacuity guard: the parent buffers the recorded channels the row names");
      assert.deepEqual(sensor.tiers.map(({ id, keepRunning, recordOnDemand, use }) => ({ id, keepRunning, recordOnDemand, use })),
        [{ id: 3, keepRunning: kept ? true : undefined, recordOnDemand: kept ? undefined : true, use: "both" }],
        label + ": the package channel is viewed and recorded, kept running and buffered exactly where its parent buffers a recorded channel, and on demand elsewhere");
      assert.equal(servedTierId, 3, label + ": and it is served");
    }
  });

  test("a camera with no enabled channel describes no tier, no served tier and a size of zero", () => {

    const { sensor, servedTierId } = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ].map((entry) => ({ ...entry, enabled: false })), hap: tierHap,
      parentChannels: null, selection: makeTierSelection(), uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(sensor.tiers, [], "no tier");
    assert.equal(servedTierId, null, "no served tier");
    assert.deepEqual(sensor.dimensions, { height: 0, width: 0 }, "and no size");
  });
});

describe("the channels a camera uses under its view, record and timeshift lists (tierChannels, describeTierSensor)", () => {

  const { HIGH: high, LOW: low, MEDIUM: medium } = tierHap.CameraVideoQuality;

  test("at the defaults, channels named High, Medium and Low in that order of size are each a tier of their own quality, each viewed and recorded on demand, High " +
    "served and none kept running", () => {

    const { sensor } = describeTierSensor({ channels: [ LOW, HIGH, MEDIUM ], hap: tierHap, parentChannels: null, selection: makeTierSelection(),
      uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(tiersOf([ LOW, HIGH, MEDIUM ]), [

      { bitrate: 4000, id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 1500, id: 1, quality: medium, recordOnDemand: true, use: "both" },
      { bitrate: 300, id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "every channel is a tier viewed and recorded on demand, High served and none kept running");
    assert.deepEqual(sensor.dimensions, { height: 1080, width: 1920 }, "and High sizes the sensor");
  });

  test("a narrowed view list records alone the channel it leaves out, and a narrowed record list views alone the channel it leaves out", () => {

    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ view: [ "MEDIUM", "LOW" ] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "record" },
      { id: 1, quality: medium, recordOnDemand: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "High, left out of the view list, is recorded alone and served as the best recorded channel");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ record: [ "MEDIUM", "LOW" ] })), [

      { id: 0, quality: high, use: "view" },
      { id: 1, quality: medium, recordOnDemand: true, served: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "and High, left out of the record list, is viewed alone, carrying no recording mark, with Medium served as the best recorded channel");
  });

  test("narrowing the view and record lists leaves out a channel neither names, and a channel keeps the quality its name states", () => {

    const selection = makeTierSelection({ record: [ "MEDIUM", "LOW" ], view: [ "MEDIUM", "LOW" ] });
    const used = tierChannels({ channels: [ HIGH, MEDIUM, LOW ], selection });
    const { sensor } = describeTierSensor({ channels: [ HIGH, MEDIUM, LOW ], hap: tierHap, parentChannels: null, selection,
      uuid: "00000000-0000-4000-8000-000000000001" });

    assert.deepEqual(used.map(({ channel: { name }, keepRunning, quality, tierQuality, use }) => ({ keepRunning, name, quality, tierQuality, use })), [

      { keepRunning: false, name: "Medium", quality: "MEDIUM", tierQuality: "MEDIUM", use: "both" },
      { keepRunning: false, name: "Low", quality: "LOW", tierQuality: "LOW", use: "both" }
    ], "the used channels, each with the quality its name states, the quality its tier is told as and its use");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], selection), [

      { id: 1, quality: medium, recordOnDemand: true, served: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "High is left out, and Medium and Low keep their own qualities rather than taking the high and medium their places would give them");
    assert.deepEqual(sensor.dimensions, { height: 720, width: 1280 }, "and Medium, the served channel and the first used, sizes the sensor");
  });

  test("a camera serves its best recorded channel, the first ranked one recorded, though a smaller channel's name states a higher quality", () => {

    // The channel named Medium is the larger here, and a served mark given by the name stating the higher quality would land on the smaller channel named High.
    const smallHigh = channel({ bitrate: 1500000, height: 720, id: 0, name: "High", width: 1280 });
    const largeMedium = channel({ bitrate: 4000000, height: 1080, id: 1, name: "Medium", width: 1920 });

    assert.deepEqual(tiersOf([ smallHigh, largeMedium, LOW ]), [

      { bitrate: 4000, id: 1, quality: medium, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 1500, id: 0, quality: high, recordOnDemand: true, use: "both" },
      { bitrate: 300, id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "the larger channel named Medium ranks first and is served, told medium, and the channel named High is told high");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ record: ["LOW"], view: ["LOW"] })), [{ id: 2, quality: low, recordOnDemand: true, served: true,
      use: "both" }], "and a camera viewing and recording Low alone uses and serves Low");
  });

  /* Where neither list names a quality any of the camera's channels states, the first ranked channel is viewed and recorded alone, which leaves the camera a tier
   * to view and one to record: emptied lists, and lists naming only a quality the camera has no channel for.
   */
  test("lists that name none of the camera's channels view and record the first ranked channel alone", () => {

    const cases: { channels: ProtectCameraChannelConfig[]; label: string; selection: TierSelection }[] = [

      { channels: [ HIGH, MEDIUM, LOW ], label: "the view and record lists emptied", selection: makeTierSelection({ record: [], view: [] }) },
      { channels: [ HIGH, MEDIUM, LOW ], label: "the view and record lists emptied with an emptied timeshift list",
        selection: makeTierSelection({ record: [], timeshift: [], view: [] }) },
      { channels: [ HIGH, LOW ], label: "Medium alone listed on a camera with no channel named Medium",
        selection: makeTierSelection({ record: ["MEDIUM"], view: ["MEDIUM"] }) },
      { channels: [ LOW, HIGH ], label: "Medium alone listed on a camera with no Medium, its channels listed out of rank order",
        selection: makeTierSelection({ record: ["MEDIUM"], timeshift: [], view: ["MEDIUM"] }) }
    ];

    for(const { channels, label, selection } of cases) {

      const { sensor, servedTierId } = describeTierSensor({ channels, hap: tierHap, parentChannels: null, selection, uuid: "00000000-0000-4000-8000-000000000001" });

      assert.deepEqual(tiersOf(channels, selection), [{ bitrate: 4000, id: 0, quality: high, recordOnDemand: true, served: true, use: "both" }],
        label + ": High alone is used, viewed, recorded on demand, served, told high and not kept running");
      assert.deepEqual([ servedTierId, sensor.dimensions ], [ 0, { height: 1080, width: 1920 } ], label + ": and the served tier and the sensor's size are High's");
    }
  });

  /* Each list falls back on its own: an emptied view list views the first ranked channel and leaves the record list's channels recorded alone, an emptied record list
   * records it and leaves the view list's channels viewed alone, and a list naming only a quality the camera lacks falls back as an emptied one does.
   */
  test("an emptied view list views the first ranked channel, and an emptied record list records it, each leaving the other list's channels as it names them", () => {

    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ view: [] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { id: 1, quality: medium, recordOnDemand: true, use: "record" },
      { id: 2, quality: low, recordOnDemand: true, use: "record" }
    ], "an emptied view list views High beside recording it, and Medium and Low are recorded alone");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ record: [] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { id: 1, quality: medium, use: "view" },
      { id: 2, quality: low, use: "view" }
    ], "an emptied record list records High beside viewing it, and Medium and Low are viewed alone");
    assert.deepEqual(usesOf([ HIGH, LOW ], makeTierSelection({ view: ["MEDIUM"] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "record" }
    ], "and a view list naming only Medium on a camera with no channel named Medium views High as an emptied one does");
  });

  test("each used channel whose quality the timeshift list names is kept running, a recorded one buffered and the best buffered served, and a listed quality " +
    "without a channel, or on a channel neither list names, is no tier", () => {

    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ timeshift: [ "HIGH", "LOW" ] })).map(({ id, keepRunning, recordOnDemand, served }) => ({ id,
      keepRunning, recordOnDemand, served })), [ { id: 0, keepRunning: true, recordOnDemand: undefined, served: true },
      { id: 1, keepRunning: undefined, recordOnDemand: true, served: undefined }, { id: 2, keepRunning: true, recordOnDemand: undefined, served: undefined } ],
    "High and Low are kept running and buffered, Medium is recorded on demand, and High is served");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ timeshift: EVERY })).map(({ keepRunning, recordOnDemand }) => [ keepRunning, recordOnDemand ]),
      [ [ true, undefined ], [ true, undefined ], [ true, undefined ] ], "every quality listed keeps every tier running and buffers it");
    assert.deepEqual(tiersOf([ HIGH, LOW ], makeTierSelection({ record: ["HIGH"], timeshift: [ "MEDIUM", "LOW" ], view: ["HIGH"] })), [

      { bitrate: 4000, id: 0, quality: high, recordOnDemand: true, served: true, use: "both" }
    ], "Medium, listed on a camera with no channel named Medium, stands no tier, and Low, listed and named by neither the view nor the record list, is no tier too");
  });

  /* A channel the record list names and the view list leaves out is recorded alone, and one the view list names and the record list leaves out is viewed alone.
   * Each kept running supplies its use apart: a tier recorded alone is buffered with no keepRunning, which HAP-NodeJS refuses on it, and a tier viewed alone is
   * marked to keep running with no recordOnDemand, which HAP-NodeJS refuses on it too.
   */
  test("a channel recorded alone and kept running is buffered, and a channel viewed alone and kept running is marked to keep running", () => {

    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ timeshift: ["HIGH"], view: ["LOW"] })), [

      { id: 0, quality: high, served: true, use: "record" },
      { id: 1, quality: medium, recordOnDemand: true, use: "record" },
      { id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "High, recorded alone and timeshifted, is buffered and served, and Medium, recorded alone, records on demand");
    assert.deepEqual(usesOf([ HIGH, MEDIUM, LOW ], makeTierSelection({ record: ["LOW"], timeshift: ["HIGH"] })), [

      { id: 0, keepRunning: true, quality: high, use: "view" },
      { id: 1, quality: medium, use: "view" },
      { id: 2, quality: low, recordOnDemand: true, served: true, use: "both" }
    ], "and High, viewed alone and timeshifted, is marked to keep running, with Low recorded on demand and served");
  });

  /* Every timeshift list against every view list and every record list over channels each named for a quality of its own: each channel is viewed where the view
   * list names its quality and recorded where the record list does, the first ranked channel standing in for an emptied list, each is kept running exactly where the
   * timeshift list names its quality, and the best buffered recorded channel is served, or the best recorded one where none is buffered.
   */
  test("under every timeshift, view and record list, each channel's use follows the view and record lists, each is kept running exactly where it is listed, and " +
    "the best buffered recorded channel is served, or the best recorded one where none is", () => {

    const lists: TierSelection["timeshift"][] = [ null, [], EVERY, ["HIGH"], ["LOW"] ];
    const subsets: StreamQualityTier[][] = [ [], ["HIGH"], ["MEDIUM"], ["LOW"], [ "HIGH", "MEDIUM" ], [ "HIGH", "LOW" ], [ "MEDIUM", "LOW" ], [...EVERY] ];
    const ids: Readonly<Record<StreamQualityTier, number>> = { HIGH: 0, LOW: 2, MEDIUM: 1 };
    const named = (list: readonly StreamQualityTier[]): string => (list.length > 0) ? list.join(", ") : "none";

    for(const timeshift of lists) {

      for(const view of subsets) {

        for(const record of subsets) {

          const viewed = (view.length > 0) ? view : ["HIGH"];
          const recorded = (record.length > 0) ? record : ["HIGH"];
          const used = EVERY.filter((quality) => viewed.includes(quality) || recorded.includes(quality));
          const kept = (quality: StreamQualityTier): boolean => timeshift?.includes(quality) === true;
          const recordedUsed = used.filter((quality) => recorded.includes(quality));
          const served = recordedUsed.find(kept) ?? recordedUsed[0];
          const label = "viewing " + named(view) + ", recording " + named(record) + ", timeshifting " + ((timeshift === null) ? "with the option off" : named(timeshift));
          const expected = used.map((quality) => {

            const use: CameraTierUse = !recorded.includes(quality) ? "view" : (viewed.includes(quality) ? "both" : "record");

            return { id: ids[quality], keepRunning: (kept(quality) && (use !== "record")) ? true : undefined,
              recordOnDemand: (!kept(quality) && (use !== "view")) ? true : undefined, served: (quality === served) ? true : undefined, use };
          });

          const actual = usesOf([ LOW, HIGH, MEDIUM ], makeTierSelection({ record, timeshift, view }));

          assert.deepEqual(actual.map(({ id, keepRunning, recordOnDemand, served: isServed, use }) => ({ id, keepRunning, recordOnDemand, served: isServed, use })),
            expected, label);
        }
      }
    }
  });

  /* A camera records one channel of each quality its tiers are told as, since HAP-NodeJS records no two tiers of one quality: the first ranked channel of that
   * quality kept running, or its first ranked one where none is. A channel whose name states no quality takes its tier's quality by its place, which can match a
   * later channel's named quality, and a timeshifted channel of that quality is then the one recorded and buffered, rather than the earlier channel on demand, which
   * is viewed alone.
   */
  test("a camera records one channel of each tier quality, a kept-running one ahead of an earlier one that is not, and an unnamed top channel ahead of High", () => {

    const smallMedium = channel({ bitrate: 800000, height: 480, id: 6, name: "Medium", width: 854 });
    const largeMain = channel({ bitrate: 8000000, height: 2160, id: 7, name: "Main", width: 3840 });

    assert.deepEqual(usesOf([ HIGH, SUB, smallMedium, LOW ], makeTierSelection({ timeshift: ["MEDIUM"] })), [

      { id: 0, quality: high, recordOnDemand: true, use: "both" },
      { id: 5, quality: medium, use: "view" },
      { id: 6, keepRunning: true, quality: medium, served: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "the timeshifted Medium is recorded and buffered for the medium tier, and the unnamed channel told medium by its place ahead of it is viewed alone");

    const cases: { expected: Omit<TierRow, "bitrate" | "quality">[]; label: string; selection: TierSelection }[] = [

      { expected: [ { id: 7, recordOnDemand: true, served: true, use: "both" }, { id: 0, use: "view" }, { id: 2, recordOnDemand: true, use: "both" } ],
        label: "the option off", selection: makeTierSelection() },
      { expected: [ { id: 7, keepRunning: true, served: true, use: "both" }, { id: 0, keepRunning: true, use: "view" }, { id: 2, recordOnDemand: true, use: "both" } ],
        label: "High timeshifted", selection: makeTierSelection({ timeshift: ["HIGH"] }) },
      { expected: [ { id: 7, recordOnDemand: true, use: "both" }, { id: 0, use: "view" }, { id: 2, keepRunning: true, served: true, use: "both" } ],
        label: "Low timeshifted", selection: makeTierSelection({ timeshift: ["LOW"] }) },
      { expected: [ { id: 7, keepRunning: true, served: true, use: "both" }, { id: 0, keepRunning: true, use: "view" }, { id: 2, keepRunning: true, use: "both" } ],
        label: "every quality timeshifted", selection: makeTierSelection({ timeshift: EVERY }) }
    ];

    for(const { expected, label, selection } of cases) {

      assert.deepEqual(usesOf([ HIGH, largeMain, LOW ], selection), expected.map((entry, index) => ({ ...entry, quality: [ high, high, low ][index] })),
        label + ": the unnamed top channel and High are both told high, and the top one, kept running wherever High is, is the one recorded for the high tier");
    }
  });

  /* The first used channel whose name states no quality reads the timeshift list at the highest quality the view and record lists name, or High, the tier table's
   * highest, where they name none. A camera's top channel Protect names otherwise is one, and so is a doorbell's package channel, used alone. Any other channel of
   * such a name is never kept running.
   */
  test("the first used channel whose name states no quality is kept running where the timeshift list names the highest quality the view and record lists name, or " +
    "High where they name none", () => {

    const listing = (lists: readonly StreamQualityTier[], timeshift: TierSelection["timeshift"]): TierSelection => makeTierSelection({ record: lists, timeshift,
      view: lists });
    const cases: { channels: ProtectCameraChannelConfig[]; expected: boolean[]; label: string; selection: TierSelection }[] = [

      { channels: [PACKAGE], expected: [false], label: "the package channel, every quality listed, the option off", selection: listing(EVERY, null) },
      { channels: [PACKAGE], expected: [false], label: "the package channel, every quality listed, an emptied list", selection: listing(EVERY, []) },
      { channels: [PACKAGE], expected: [true], label: "the package channel, every quality listed and timeshifted", selection: listing(EVERY, EVERY) },
      { channels: [PACKAGE], expected: [false], label: "the package channel, every quality listed, Low timeshifted", selection: listing(EVERY, ["LOW"]) },
      { channels: [PACKAGE], expected: [true], label: "the package channel, Low listed and timeshifted", selection: listing(["LOW"], ["LOW"]) },
      { channels: [PACKAGE], expected: [false], label: "the package channel, Medium listed, Low timeshifted", selection: listing(["MEDIUM"], ["LOW"]) },
      { channels: [PACKAGE], expected: [false], label: "the package channel, nothing listed, the option off", selection: listing([], null) },
      { channels: [PACKAGE], expected: [true], label: "the package channel, nothing listed, High timeshifted", selection: listing([], ["HIGH"]) },
      { channels: [PACKAGE], expected: [false], label: "the package channel, nothing listed, Low timeshifted", selection: listing([], ["LOW"]) },
      { channels: [PACKAGE], expected: [true], label: "the package channel, Low viewed alone and Medium recorded alone, Medium timeshifted",
        selection: makeTierSelection({ record: ["MEDIUM"], timeshift: ["MEDIUM"], view: ["LOW"] }) },
      { channels: [ MAIN, LOW ], expected: [ false, false ], label: "a top channel named Main, every quality listed, the option off", selection: listing(EVERY, null) },
      { channels: [ MAIN, LOW ], expected: [ false, false ], label: "a top channel named Main, every quality listed, an emptied list", selection: listing(EVERY, []) },
      { channels: [ MAIN, LOW ], expected: [ true, true ], label: "a top channel named Main, every quality listed and timeshifted", selection: listing(EVERY, EVERY) },
      { channels: [ MAIN, LOW ], expected: [ false, true ], label: "a top channel named Main, every quality listed, Low timeshifted",
        selection: listing(EVERY, ["LOW"]) },
      { channels: [ MAIN, LOW ], expected: [ true, false ], label: "a top channel named Main, every quality listed, High timeshifted",
        selection: listing(EVERY, ["HIGH"]) },
      { channels: [ MAIN, LOW ], expected: [ true, true ], label: "a top channel named Main, Low listed and timeshifted", selection: listing(["LOW"], ["LOW"]) },
      { channels: [ MAIN, LOW ], expected: [ true, false ], label: "a top channel named Main, Medium and Low listed, Medium timeshifted",
        selection: listing([ "MEDIUM", "LOW" ], ["MEDIUM"]) },
      { channels: [ MAIN, LOW ], expected: [ false, true ], label: "a top channel named Main, Medium and Low listed, Low timeshifted",
        selection: listing([ "MEDIUM", "LOW" ], ["LOW"]) }
    ];

    for(const { channels, expected, label, selection } of cases) {

      const used = tierChannels({ channels, selection });

      assert.deepEqual(used.map((entry) => entry.channel.id), channels.map(({ id }) => id), label + ": the vacuity guard: every channel is used, the first ranked first");
      assert.deepEqual(used.map((entry) => entry.keepRunning), expected, label);
    }

    assert.deepEqual(tierChannels({ channels: [ HIGH, SUB, LOW ], selection: makeTierSelection({ timeshift: EVERY }) })
      .map(({ channel: { name }, keepRunning }) => ({ keepRunning, name })), [ { keepRunning: true, name: "High" }, { keepRunning: false, name: "Sub" },
      { keepRunning: true, name: "Low" } ], "a channel named Sub that is not the first used is not kept running, though every quality is listed");
  });

  /* A channel whose name states no quality is always viewed, and it is recorded where the record list names the quality its place among the channels used ahead of
   * it reads it at, which is the quality its tier is told as wherever no fallback brings a channel in ahead of it.
   */
  test("a channel of an unknown name is always viewed, and is recorded where the record list names the quality its place gives it", () => {

    assert.deepEqual(tiersOf([ HIGH, SUB, LOW ]), [

      { bitrate: 4000, id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 1500, id: 5, quality: medium, recordOnDemand: true, use: "both" },
      { bitrate: 300, id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "the unknown channel in second place is told medium, and viewed and recorded as the medium tier");
    assert.deepEqual(usesOf([ HIGH, SUB, LOW ], makeTierSelection({ record: ["MEDIUM"] })), [

      { id: 0, quality: high, use: "view" },
      { id: 5, quality: medium, recordOnDemand: true, served: true, use: "both" },
      { id: 2, quality: low, use: "view" }
    ], "a record list naming Medium records the unknown channel its place reads as medium, and nothing else");
    assert.deepEqual(usesOf([ HIGH, SUB, LOW ], makeTierSelection({ record: ["HIGH"] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { id: 5, quality: medium, use: "view" },
      { id: 2, quality: low, use: "view" }
    ], "and a record list naming High leaves it viewed alone");
    assert.deepEqual(usesOf([ HIGH, SUB, LOW ], makeTierSelection({ view: [] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "record" },
      { id: 5, quality: medium, recordOnDemand: true, use: "both" },
      { id: 2, quality: low, recordOnDemand: true, use: "record" }
    ], "an emptied view list leaves the first ranked channel recorded alone, since the unknown channel is viewed");
    assert.deepEqual(usesOf([ HIGH, SUB, LOW ], makeTierSelection({ record: [], view: [] })), [

      { id: 0, quality: high, recordOnDemand: true, served: true, use: "record" },
      { id: 5, quality: medium, use: "view" }
    ], "and with the view and record lists emptied the unknown channel is viewed and the first ranked channel recorded, Low used for nothing");
  });

  /* The decision runs in order, which lets a fallback move a channel whose name states no quality: with High named and the larger, an unnamed channel beside it, and
   * Medium alone viewed and recorded, step 1 views the unnamed channel at the first place, reading it high, which the record list does not name, and records nothing.
   * Step 2 then records High, which takes the first place, and step 3 tells the unnamed channel medium by its second place.
   */
  test("a fallback that records the first ranked channel moves an unnamed channel's place, which tells it as the quality its new place gives it", () => {

    const selection = makeTierSelection({ record: ["MEDIUM"], view: ["MEDIUM"] });

    assert.deepEqual(tierChannels({ channels: [ HIGH, SUB ], selection }).map(({ channel: { name }, keepRunning, quality, tierQuality, use }) => ({ keepRunning, name,
      quality, tierQuality, use })), [ { keepRunning: false, name: "High", quality: "HIGH", tierQuality: "HIGH", use: "record" },
      { keepRunning: false, name: "Sub", quality: null, tierQuality: "MEDIUM", use: "view" } ],
    "High is recorded alone, and the unnamed channel is viewed alone and told as medium");
    assert.deepEqual(usesOf([ HIGH, SUB ], selection), [ { id: 0, quality: high, recordOnDemand: true, served: true, use: "record" },
      { id: 5, quality: medium, use: "view" } ], "and the description states the same");
  });

  test("a doorbell's package channel is used, viewed, recorded and served under any selection, told high by its place", () => {

    assert.deepEqual(tiersOf([PACKAGE], makeTierSelection({ record: [], view: [] })), [

      { bitrate: 500, id: 3, quality: high, recordOnDemand: true, served: true, use: "both" }
    ], "its one channel is its viewed, recorded and served tier with the view and record lists emptied");
    assert.deepEqual(tiersOf([PACKAGE], makeTierSelection({ record: ["LOW"], view: ["LOW"] })), [

      { bitrate: 500, id: 3, quality: high, recordOnDemand: true, served: true, use: "both" }
    ], "and with lists naming Low alone, which it is never read at");
  });

  test("a camera with no channel named High offers no high tier", () => {

    assert.deepEqual(tiersOf([ MEDIUM, LOW ]), [

      { bitrate: 1500, id: 1, quality: medium, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 300, id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "Medium is served and told medium");
  });

  test("channels sharing one name are each used once, and only the first ranked of them is recorded, the other viewed alone", () => {

    const secondHigh = channel({ bitrate: 1500000, height: 720, id: 4, name: "High", width: 1280 });

    assert.deepEqual(tiersOf([ secondHigh, LOW, HIGH ]), [

      { bitrate: 4000, id: 0, quality: high, recordOnDemand: true, served: true, use: "both" },
      { bitrate: 1500, id: 4, quality: high, use: "view" },
      { bitrate: 300, id: 2, quality: low, recordOnDemand: true, use: "both" }
    ], "one recorded high tier, the larger channel named High, and each channel once");
    assert.deepEqual(usesOf([ secondHigh, LOW, HIGH ], makeTierSelection({ timeshift: ["HIGH"] })).map(({ id, keepRunning, use }) => ({ id, keepRunning, use })),
      [ { id: 0, keepRunning: true, use: "both" }, { id: 4, keepRunning: true, use: "view" }, { id: 2, keepRunning: undefined, use: "both" } ],
      "and with High timeshifted, both channels named High are kept running and the larger alone is recorded");
    assert.deepEqual(usesOf([ secondHigh, LOW, HIGH ], makeTierSelection({ view: ["LOW"] })).map(({ id, use }) => ({ id, use })),
      [ { id: 0, use: "record" }, { id: 2, use: "both" } ], "and a smaller channel named High that neither list keeps is used for nothing");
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
