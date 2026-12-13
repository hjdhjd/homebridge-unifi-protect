/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.ts: the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * A camera on HEVC that can back HomeKit Secure Video is built on HAP-NodeJS's multi-tier camera stack where the host's HAP-NodeJS carries it, which streams and records
 * straight from the camera's livestream with no FFmpeg between them. This module holds each decision that shapes that camera as a pure function - no `this`, no I/O -
 * which makes every cell unit-testable with constructed inputs, matching the pure-module voice of stream-source-policy.ts:
 *
 *   - whether the host's HAP-NodeJS carries the stack at all, read from the HAP object every owner holds;
 *   - the channels the camera uses as its tiers, the quality each tier is told as, whether HomeKit views it, records it or both, and the ones kept running, from its
 *     enabled channels and the qualities its options view, record and timeshift;
 *   - the video sensor the camera describes to HAP-NodeJS, one tier for each channel it uses, each stating its use, a recorded tier buffered where it is kept running
 *     and on demand otherwise, and the one HomeKit plays first, with a doorbell's package camera viewing and recording its channel, buffered where its parent buffers a
 *     channel it records;
 *   - the state of the camera's source the plugin states to HAP-NodeJS, from what the plugin knows of the camera and its controller;
 *   - the length of a recording HomeKit finished with, read from the event HAP-NodeJS's recorder publishes on its diagnostics channel as the recording ends.
 */
import type { CameraSourceState, CameraTierUse, CameraVideoSensor, CameraVideoTier } from "@homebridge/hap-nodejs";
import { answersToQuality, isPrimaryChannel } from "./resolution.ts";
import type { HAP } from "homebridge";
import type { Nullable } from "homebridge-plugin-utils";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import { STREAM_QUALITY_TIERS } from "../options.ts";
import type { StreamQualityTier } from "../options.ts";

/**
 * Decide whether a host's HAP-NodeJS carries the multi-tier camera stack. The stack's exports, the controller methods the tier path calls and the controller event
 * that tells of a refused snapshot are each read for presence, since one export's presence does not prove the rest, and a host that carries only part of them is read
 * as a host without the stack.
 *
 * @param hap - The host's HAP object.
 *
 * @returns `true` when every export, controller method and controller event the tier path reads is present, `false` otherwise.
 */
export function carriesTierStack(hap: HAP): boolean {

  return ("CameraSensorIntent" in hap) && ("CameraVideoQuality" in hap) && ("onCameraProblem" in hap) && ("updateSourceState" in hap.CameraController.prototype) &&
    ("latestKeyframe" in hap.CameraController.prototype) && ("SNAPSHOT_REFUSED" in hap.CameraControllerEvents);
}

// What a camera's options select for its streams on the multi-tier camera stack: the qualities HomeKit Secure Video records, the qualities that feed a timeshift
// buffer, or null where the timeshift option is off, and the qualities HomeKit views.
export interface TierSelection {

  record: readonly StreamQualityTier[];
  timeshift: Nullable<readonly StreamQualityTier[]>;
  view: readonly StreamQualityTier[];
}

// One channel a camera uses as a tier: the channel, whether it is kept running, which feeds a timeshift buffer from it, the quality its name states or null for a
// name that states none, the quality its tier is told as, and what HomeKit uses it for.
export interface TierChannel {

  channel: ProtectCameraChannelConfig;
  keepRunning: boolean;
  quality: Nullable<StreamQualityTier>;
  tierQuality: StreamQualityTier;
  use: CameraTierUse;
}

// The qualities a channel whose name states none takes by its place among the used channels ahead of it, the first high and the second medium, every further one a
// low tier.
const PLACE_QUALITIES: readonly StreamQualityTier[] = [ "HIGH", "MEDIUM" ];

// The quality a channel's name states, or null for a name that states none.
function namedQuality(channel: ProtectCameraChannelConfig): Nullable<StreamQualityTier> {

  return STREAM_QUALITY_TIERS.find(({ tier }) => answersToQuality(channel, tier))?.tier ?? null;
}

// The quality a channel whose name states none takes by its place, the number of used channels ahead of it.
function placeQuality(place: number): StreamQualityTier {

  return PLACE_QUALITIES[place] ?? "LOW";
}

/**
 * Decide the channels a camera uses as its tiers, and what HomeKit uses each one for. The enabled channels are ranked by size, the larger bitrate and then the lower
 * channel identifier deciding between two of one size, and the used channels keep that order, each once. The decision runs in steps, each over what the one before
 * it left:
 *
 *   1. Each channel is read at a quality: the one its name states, or for a name that states none, the one its place among the channels used ahead of it gives it,
 *      the first high, the second medium and every further one low. A channel whose name states a quality is viewed where the view list names that quality, and one
 *      whose name states none is always viewed, which keeps a channel Protect names otherwise in HomeKit. A channel is recorded where the record list names the
 *      quality it is read at.
 *   2. Where no channel is viewed, the first ranked channel is viewed, and where none is recorded, the first ranked channel is recorded, which leaves no camera
 *      without a tier to view and one to record.
 *   3. Each channel viewed or recorded is used, and its tier is told as the quality its name states, or as the one its place among the used channels gives it. A
 *      first ranked channel step 2 brings in therefore moves every channel whose name states no quality one place later than step 1 read it at.
 *   4. HomeKit Secure Video records one channel of each tier quality, since HAP-NodeJS records no two tiers of one quality: the first ranked channel of that quality
 *      kept running, or its first ranked channel where none is. Every other recorded channel of that quality is viewed alone where it is viewed and used for nothing
 *      otherwise, the qualities step 3 told every channel left as they are.
 *
 * A channel kept running feeds a timeshift buffer, and the selection's timeshift list decides which are. With the list off, no channel is kept running. With it on, a
 * channel whose name states a quality is kept running where the list names that quality, and the first used channel, where its name states none, as a top channel
 * Protect names otherwise does, is kept running where the list names the highest quality the view and record lists name, or High where they name none. Any other
 * channel whose name states no quality is never kept running. A recorded channel that is not kept running records on demand: it runs only while a recording or a
 * view asks for it. A doorbell's package camera views and records its one channel, buffered where its parent buffers a channel it records, which
 * describeTierSensor decides over the parent's channels.
 *
 * @param options           - Selection inputs.
 * @param options.channels  - The camera's channels, each one the camera's livestream can serve.
 * @param options.selection - What the camera's options select for its streams.
 *
 * @returns The used channels in rank order, each with the quality its name states, the quality its tier is told as, whether it is kept running and its use.
 */
export function tierChannels(options: { channels: readonly ProtectCameraChannelConfig[]; selection: TierSelection }): TierChannel[] {

  const { record, timeshift, view } = options.selection;
  const ranked = options.channels.filter((channel) => channel.enabled).toSorted((a, b) => ((b.width * b.height) - (a.width * a.height)) || (b.bitrate - a.bitrate) ||
    (a.id - b.id));

  // Step 1: each channel read at its quality, and marked viewed and recorded by the lists, a channel whose name states none read at its place among those used ahead.
  const read: { channel: ProtectCameraChannelConfig; quality: Nullable<StreamQualityTier>; recorded: boolean; viewed: boolean }[] = [];
  let usedAhead = 0;

  for(const channel of ranked) {

    const quality = namedQuality(channel);
    const viewed = (quality === null) || view.includes(quality);
    const recorded = record.includes(quality ?? placeQuality(usedAhead));

    read.push({ channel, quality, recorded, viewed });

    if(viewed || recorded) {

      usedAhead++;
    }
  }

  // Step 2: the first ranked channel is viewed where no channel is, and recorded where none is.
  const [first] = read;

  if(first && !read.some(({ viewed }) => viewed)) {

    first.viewed = true;
  }

  if(first && !read.some(({ recorded }) => recorded)) {

    first.recorded = true;
  }

  // Step 3: each used channel told as its named quality or by its place among the used channels, and kept running by the timeshift list. The first used channel whose
  // name states no quality is read in the timeshift list at the highest quality the view and record lists name, or High where they name none.
  const unnamedQuality = (STREAM_QUALITY_TIERS.find(({ tier }) => view.includes(tier) || record.includes(tier)) ?? STREAM_QUALITY_TIERS[0])?.tier;
  const used = read.filter(({ recorded, viewed }) => recorded || viewed).map((entry, place) => {

    const timeshiftQuality = entry.quality ?? ((place === 0) ? unnamedQuality : undefined);

    return { ...entry, keepRunning: (timeshift !== null) && (timeshiftQuality !== undefined) && timeshift.includes(timeshiftQuality),
      tierQuality: entry.quality ?? placeQuality(place) };
  });

  // Step 4: the channel each tier quality records, its first ranked recorded channel kept running or its first ranked recorded channel where none is.
  const groups = Map.groupBy(used.filter(({ recorded }) => recorded), ({ tierQuality }) => tierQuality);
  const recordedPerQuality = new Set([...groups.values()].map((group) => group.find(({ keepRunning }) => keepRunning) ?? group[0]));

  return used.flatMap((entry): TierChannel[] => {

    const { channel, keepRunning, quality, tierQuality, viewed } = entry;

    if(recordedPerQuality.has(entry)) {

      return [{ channel, keepRunning, quality, tierQuality, use: viewed ? "both" : "record" }];
    }

    return viewed ? [{ channel, keepRunning, quality, tierQuality, use: "view" }] : [];
  });
}

/* A camera's video sensor as the plugin describes it to HAP-NodeJS, each tier stating its use, and the identifier of the served tier, the one HomeKit plays first, or
 * null where the sensor holds no tier.
 */
export interface TierSensorDescription {

  sensor: CameraVideoSensor;
  servedTierId: Nullable<number>;
}

/* One used channel's tier as HAP-NodeJS takes it, built in a branch on its use, since each use takes its own supply members: a tier a viewer is offered is marked to
 * keep running where its channel is kept running, and a tier the camera records is marked to record on demand where its channel is not kept running, a recorded tier
 * kept running being buffered instead.
 */
function videoTier({ channel, keepRunning, quality, use }: Omit<TierChannel, "quality" | "tierQuality"> & Pick<CameraVideoTier, "quality">): CameraVideoTier {

  const tier = { bitrate: Math.round(channel.bitrate / 1000), frameRate: channel.fps, height: channel.height, id: channel.id, quality, width: channel.width };

  switch(use) {

    case "both":

      return { ...tier, ...(keepRunning ? { keepRunning: true } : { recordOnDemand: true }), use };

    case "record":

      return { ...tier, ...(keepRunning ? {} : { recordOnDemand: true }), use };

    case "view":

      return { ...tier, ...(keepRunning ? { keepRunning: true } : {}), use };
  }
}

/**
 * Describe a camera's video sensor to HAP-NodeJS: one tier for each channel the camera uses, in the order tierChannels gives them, its identifier the channel's, at
 * the channel's size and frame rate, with its bitrate in kbps, told as the quality tierChannels gives its tier and stating the use tierChannels gives it. HAP-NodeJS
 * records each tier whose use is `'both'` or `'record'`. A recorded channel kept running is buffered, which lets a recording reach back before the event that starts
 * it, and one that is not is marked to record on demand, which starts its stream at each recording. A viewed channel kept running is marked to keep running, which
 * feeds a timeshift buffer from it and lets a view start at once. A doorbell's package camera views and records its one channel, and buffers it and marks it kept
 * running exactly where its parent buffers a channel it records, read from tierChannels over the parent's primary channels with the selection the two share, which
 * makes the package camera record on demand exactly where its parent buffers nothing. The sensor's size is the first used channel's, and its sound is the camera's
 * Opus at the bitrate it sends.
 *
 * The served tier is answered beside them: the first ranked recorded tier that is buffered, or the first ranked recorded tier where none is. It mirrors the tier
 * HAP-NodeJS serves a hub's recording from, the best buffered tier or the best recorded one where none is buffered, ranked by the most pixels and then the higher
 * bitrate, which is the order the tiers are listed in, and which HAP-NodeJS settles for itself and exports nowhere. tierChannels stays the one place that decides
 * which channels are used, what each is used for and which are kept running.
 *
 * @param options                - Description inputs.
 * @param options.channels       - The camera's channels, each one the camera's livestream can serve.
 * @param options.hap            - The host's sensor intent and video quality enumerations.
 * @param options.parentChannels - For a doorbell's package camera, which watches for packages rather than the scene in front of the camera, its parent's channels as
 *                                 the parent's record lists them, and null for every other camera.
 * @param options.selection      - What the camera's options select for its streams.
 * @param options.uuid           - The sensor's UUID, generated from the camera's stable identity.
 *
 * @returns The camera's video sensor and the identifier of its served tier.
 */
export function describeTierSensor(options: { channels: readonly ProtectCameraChannelConfig[]; hap: Pick<HAP, "CameraSensorIntent" | "CameraVideoQuality">;
  parentChannels: Nullable<readonly ProtectCameraChannelConfig[]>; selection: TierSelection; uuid: string; }): TierSensorDescription {

  const { CameraSensorIntent, CameraVideoQuality } = options.hap;

  // Whether a package camera's parent buffers a channel it records, which the package camera's channel follows, or null for a camera of its own.
  const parentBuffers = (options.parentChannels === null) ? null : tierChannels({ channels: options.parentChannels.filter(isPrimaryChannel),
    selection: options.selection }).some(({ keepRunning, use }) => keepRunning && (use !== "view"));

  // The package camera's one channel is its only channel, which tierChannels always views and records, and only whether it is kept running follows the parent.
  const used = tierChannels({ channels: options.channels, selection: options.selection }).map((entry): TierChannel => (parentBuffers === null) ? entry :
    { ...entry, keepRunning: parentBuffers });
  const recorded = used.filter(({ use }) => use !== "view");

  return {

    sensor: {

      audio: { bitrate: 64 },
      dimensions: { height: used[0]?.channel.height ?? 0, width: used[0]?.channel.width ?? 0 },
      intent: (options.parentChannels !== null) ? CameraSensorIntent.PACKAGE : CameraSensorIntent.MAIN,
      tiers: used.map(({ channel, keepRunning, tierQuality, use }) => videoTier({ channel, keepRunning, quality: CameraVideoQuality[tierQuality], use })),
      uuid: options.uuid
    },
    servedTierId: (recorded.find(({ keepRunning }) => keepRunning) ?? recorded[0])?.channel.id ?? null
  };
}

// What a camera's source state is decided from, each read without throwing for a camera whose record has gone.
export interface TierSourceInputs {

  codec: Nullable<string>;
  connectionHealthy: boolean;
  controllerAvailable: boolean;
  recordAvailable: boolean;
  shutDown: boolean;
}

/**
 * Decide the state of a camera's source, which the plugin states to HAP-NodeJS for the camera as a whole. The source is away when the delegate has been shut down, the
 * controller cannot be vouched for, the camera's record has gone, is no longer adopted by this controller or reads the camera offline, or its codec has left HEVC,
 * since the stack streams HEVC alone. It is recovering when none of those holds and the controller's connection is not healthy, which HAP-NodeJS holds each running tier
 * through, and available otherwise. The camera's own reachability is deliberately not an input: it folds the connection's health into the camera's, where the stack
 * tells a reconnect from an absence.
 *
 * @param input                     - Source inputs.
 * @param input.codec               - The codec the camera's record names, or null for a camera whose record has gone.
 * @param input.connectionHealthy   - Whether the controller's connection is healthy.
 * @param input.controllerAvailable - Whether the controller can be vouched for: the connection is neither lost nor rebooting and the plugin is not shutting it down.
 * @param input.recordAvailable     - Whether the camera's record says it is here: present, adopted by this controller and reading the camera connected.
 * @param input.shutDown            - Whether the camera's delegate has been shut down.
 *
 * @returns The camera's source state.
 */
export function tierSourceState(input: TierSourceInputs): CameraSourceState {

  if(input.shutDown || !input.controllerAvailable || !input.recordAvailable || (input.codec !== "h265")) {

    return "away";
  }

  return input.connectionHealthy ? "available" : "recovering";
}

// The `node:diagnostics_channel` channel HAP-NodeJS's recorder publishes its events on, which every camera on the stack shares.
export const TIER_RECORDER_CHANNEL = "HAP-NodeJS:Camera:BufferRecorder";

/**
 * Read the length of a recording HomeKit finished with from a message on HAP-NodeJS's recorder channel. HAP-NodeJS promises every field of the recorder's
 * `recording-ended` event, its `seconds` the length of the video in the segments the recording counts, any video from before HomeKit asked for it among them. Any
 * publisher in the process can put a message on the channel, and every camera shares it, which is why each field is read as untrusted: a length is answered only for
 * an object of that kind naming the camera given, whose outcome is `ended`, whose segment count is a number above zero and whose length is a finite number.
 *
 * @param options               - Reading inputs.
 * @param options.accessoryUUID - The camera's accessory UUID, which the event names its camera by.
 * @param options.message       - The message published on the channel.
 *
 * @returns The recording's length in seconds, or `undefined` for any other message.
 */
export function recordingEndedSeconds(options: { accessoryUUID: string; message: unknown }): number | undefined {

  if((typeof options.message !== "object") || (options.message === null)) {

    return undefined;
  }

  const { accessoryUUID, kind, outcome, seconds, segments } = options.message as Readonly<Record<string, unknown>>;

  if((kind === "recording-ended") && (accessoryUUID === options.accessoryUUID) && (outcome === "ended") && (typeof segments === "number") && (segments > 0) &&
    (typeof seconds === "number") && Number.isFinite(seconds)) {

    return seconds;
  }

  return undefined;
}
