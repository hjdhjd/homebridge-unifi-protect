/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.ts: the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * A camera on HEVC that can back HomeKit Secure Video is built on HAP-NodeJS's multi-tier camera stack where the host's HAP-NodeJS carries it, which streams and records
 * straight from the camera's livestream with no FFmpeg between them. This module holds each decision that shapes that camera as a pure function - no `this`, no I/O -
 * which makes every cell unit-testable with constructed inputs, matching the pure-module voice of stream-source-policy.ts:
 *
 *   - whether the host's HAP-NodeJS carries the stack at all, read from the HAP object every owner holds;
 *   - the channels the camera offers as its tiers, the quality each tier is told as, the ones HomeKit Secure Video records and the ones kept running, from its enabled
 *     channels and the qualities its options make available and timeshift;
 *   - the video sensor the camera describes to HAP-NodeJS, one tier for each channel it offers, the tiers it records, which the recording option names, each buffered
 *     where it is kept running and on demand otherwise, and the one HomeKit plays a recording from, with a doorbell's package camera buffering its channel where its
 *     parent buffers a channel it records;
 *   - the state of the camera's source the plugin states to HAP-NodeJS, from what the plugin knows of the camera and its controller;
 *   - the length of a recording HomeKit finished with, read from the event HAP-NodeJS's recorder publishes on its diagnostics channel as the recording ends.
 */
import type { CameraBufferRecordingOptions, CameraRecordingTier, CameraSourceState, CameraVideoSensor, CameraVideoTier } from "@homebridge/hap-nodejs";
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

// What a camera's options select for its streams on the multi-tier camera stack: the qualities it makes available, every quality the timeshift list names among them,
// and the qualities that feed a timeshift buffer, or null where the timeshift option is off.
export interface TierSelection {

  available: readonly StreamQualityTier[];
  timeshift: Nullable<readonly StreamQualityTier[]>;
}

// One channel a camera offers as a tier: the channel, the quality its name states or null for a name that states none, whether it is kept running, which feeds a
// timeshift buffer from it, whether HomeKit Secure Video records it, and the quality its tier is told as.
export interface OfferedTierChannel {

  channel: ProtectCameraChannelConfig;
  keepRunning: boolean;
  quality: Nullable<StreamQualityTier>;
  recorded: boolean;
  tierQuality: StreamQualityTier;
}

// The qualities a tier whose channel's name states none is told as by its place among the offered channels, the first high and the second medium, every further one
// a low tier.
const PLACE_QUALITIES: readonly StreamQualityTier[] = [ "HIGH", "MEDIUM" ];

// The quality a channel's name states, or null for a name that states none.
function namedQuality(channel: ProtectCameraChannelConfig): Nullable<StreamQualityTier> {

  return STREAM_QUALITY_TIERS.find(({ tier }) => answersToQuality(channel, tier))?.tier ?? null;
}

/**
 * Decide the channels a camera offers HAP-NodeJS as its tiers. The enabled channels are ranked by size, the larger bitrate and then the lower channel identifier
 * deciding between two of one size, and the offered channels keep that order, each once. A channel is offered where its name states a quality the selection makes
 * available, or where its name states no quality at all, which keeps a channel Protect names otherwise in HomeKit. The best available channel is the first ranked
 * channel offered. Where the selection makes none of the camera's channels available, the first ranked channel is the best available and is offered all the same,
 * which leaves no camera without a tier to stream and record from. Each offered channel's tier is told as the quality its name states, and one whose name states none
 * takes the quality its place among the offered channels gives it: the first a high tier, the second a medium one, and every further one a low tier.
 *
 * A channel kept running feeds a timeshift buffer, and the selection's timeshift list decides which are. With the list off, no channel is kept running. With it on, a
 * channel whose name states a quality is kept running where the list names that quality, and the best available channel whose name states none, as a top channel
 * Protect names otherwise does, is kept running where the list names the highest quality the selection makes available, or the tier table's highest where it makes
 * none available. Any other channel whose name states no quality is never kept running.
 *
 * HomeKit Secure Video records one channel of each tier quality, since HAP-NodeJS records no two tiers of one quality: the first ranked channel of that quality kept
 * running, or its first ranked channel where none is. A timeshifted channel is therefore recorded unless an earlier channel of its tier quality is kept running too,
 * and a recorded channel that is not kept running records on demand: it runs only while a recording or a view asks for it. A doorbell's package camera buffers its
 * channel where its parent buffers a channel it records, which describeTierSensor decides over the parent's channels.
 *
 * The selection's available qualities hold every quality its timeshift list names, which the camera joins as it reads its options. A timeshifted channel is therefore
 * always offered.
 *
 * @param options           - Selection inputs.
 * @param options.channels  - The camera's channels, each one the camera's livestream can serve.
 * @param options.selection - What the camera's options select for its streams.
 *
 * @returns The offered channels in rank order, each with the quality its name states, the quality its tier is told as and its marks.
 */
export function offeredTierChannels(options: { channels: readonly ProtectCameraChannelConfig[]; selection: TierSelection }): OfferedTierChannel[] {

  const { available, timeshift } = options.selection;
  const ranked = options.channels.filter((channel) => channel.enabled).toSorted((a, b) => ((b.width * b.height) - (a.width * a.height)) || (b.bitrate - a.bitrate) ||
    (a.id - b.id));
  const isAvailable = (quality: Nullable<StreamQualityTier>): boolean => (quality === null) || available.includes(quality);
  const bestChannel = ranked.find((channel) => isAvailable(namedQuality(channel))) ?? ranked[0];

  // The quality the best available channel whose name states none is read in the timeshift list for: the highest the selection makes available, or the tier table's
  // highest.
  const unnamedQuality = (STREAM_QUALITY_TIERS.find(({ tier }) => available.includes(tier)) ?? STREAM_QUALITY_TIERS[0])?.tier;
  const offered: Omit<OfferedTierChannel, "recorded">[] = [];

  for(const channel of ranked) {

    const quality = namedQuality(channel);
    const best = channel === bestChannel;

    // A channel whose name states a quality the selection leaves out is offered only where it is the best available, as it is where the selection makes no channel
    // available.
    if(!best && !isAvailable(quality)) {

      continue;
    }

    // The quality the timeshift list is read for: the one the channel's name states, or the unnamed quality for the best available channel whose name states none.
    const timeshiftQuality = quality ?? (best ? unnamedQuality : undefined);

    offered.push({ channel, keepRunning: (timeshift !== null) && (timeshiftQuality !== undefined) && timeshift.includes(timeshiftQuality), quality,
      tierQuality: quality ?? PLACE_QUALITIES[offered.length] ?? "LOW" });
  }

  // The channel each tier quality records, its first ranked channel kept running or its first ranked channel where none is.
  const recorded = new Set([...Map.groupBy(offered, ({ tierQuality }) => tierQuality).values()].map((group) => group.find(({ keepRunning }) => keepRunning) ??
    group[0]));

  return offered.map((entry) => ({ ...entry, recorded: recorded.has(entry) }));
}

/* A camera's video sensor as the plugin describes it to HAP-NodeJS, the tiers HomeKit Secure Video records as the recording option names them, absent where the
 * sensor offers no tier, and the identifier of the served tier, the one HomeKit plays a recording from, or null where the sensor offers no tier.
 */
export interface TierSensorDescription {

  sensor: CameraVideoSensor;
  servedTierId: Nullable<number>;
  tiers: CameraBufferRecordingOptions["tiers"];
}

/* Whether a camera's recorded tiers form a list HAP-NodeJS's recording option takes, which holds one to four tiers. A camera records one tier of each quality it
 * offers, and the tier table names no more qualities than that list holds tiers, which leaves out only the empty list of a camera that offers no tier.
 */
function isRecordingTiers(tiers: readonly CameraRecordingTier[]): tiers is NonNullable<CameraBufferRecordingOptions["tiers"]> {

  return (tiers.length > 0) && (tiers.length <= 4);
}

/**
 * Describe a camera's video sensor to HAP-NodeJS: one tier for each channel the camera offers, in the order offeredTierChannels gives them, its identifier the
 * channel's, at the channel's size and frame rate, with its bitrate in kbps and told as the quality offeredTierChannels gives its tier. Each kept-running channel's tier
 * is marked to be kept running, which feeds a timeshift buffer from it and lets a view start at once. Each recorded channel's tier is named in the recording option's
 * tiers, in the same order: one kept running is buffered, which lets a recording reach back before the event that starts it, and one that is not is marked on demand,
 * which starts its stream at each recording. A doorbell's package camera buffers its channel and marks it kept running exactly where its parent buffers a channel it
 * records, read from offeredTierChannels over the parent's primary channels with the selection the two share, which makes the package camera record on demand exactly
 * where its parent buffers nothing. The sensor's size is the first offered channel's, and its sound is the camera's Opus at the bitrate it sends.
 *
 * The served tier is answered beside them: the first ranked recorded tier that is buffered, or the first ranked recorded tier where none is. It mirrors the tier
 * HAP-NodeJS serves a hub's recording from, the best buffered tier or the best recorded one where none is buffered, ranked by the most pixels and then the higher
 * bitrate, which is the order the tiers are listed in, and which HAP-NodeJS settles for itself and exports nowhere. offeredTierChannels stays the one place that
 * decides which channels are offered, kept running and recorded.
 *
 * @param options                - Description inputs.
 * @param options.channels       - The camera's channels, each one the camera's livestream can serve.
 * @param options.hap            - The host's sensor intent and video quality enumerations.
 * @param options.parentChannels - For a doorbell's package camera, which watches for packages rather than the scene in front of the camera, its parent's channels as
 *                                 the parent's record lists them, and null for every other camera.
 * @param options.selection      - What the camera's options select for its streams.
 * @param options.uuid           - The sensor's UUID, generated from the camera's stable identity.
 *
 * @returns The camera's video sensor, its recorded tiers and the identifier of its served tier.
 */
export function describeTierSensor(options: { channels: readonly ProtectCameraChannelConfig[]; hap: Pick<HAP, "CameraSensorIntent" | "CameraVideoQuality">;
  parentChannels: Nullable<readonly ProtectCameraChannelConfig[]>; selection: TierSelection; uuid: string; }): TierSensorDescription {

  const { CameraSensorIntent, CameraVideoQuality } = options.hap;

  // Whether a package camera's parent buffers a channel it records, which the package camera's channel follows, or null for a camera of its own.
  const parentBuffers = (options.parentChannels === null) ? null : offeredTierChannels({ channels: options.parentChannels.filter(isPrimaryChannel),
    selection: options.selection }).some(({ keepRunning, recorded }) => keepRunning && recorded);

  const offered = offeredTierChannels({ channels: options.channels, selection: options.selection }).map((entry) => ({ ...entry,
    keepRunning: parentBuffers ?? entry.keepRunning }));
  const recorded = offered.filter((entry) => entry.recorded);
  const tiers = recorded.map(({ channel, keepRunning }): CameraRecordingTier => ({ id: channel.id, ...(keepRunning ? {} : { onDemand: true }) }));

  return {

    sensor: {

      audio: { bitrate: 64 },
      dimensions: { height: offered[0]?.channel.height ?? 0, width: offered[0]?.channel.width ?? 0 },
      intent: (options.parentChannels !== null) ? CameraSensorIntent.PACKAGE : CameraSensorIntent.MAIN,
      tiers: offered.map(({ channel, keepRunning, tierQuality }): CameraVideoTier => ({

        bitrate: Math.round(channel.bitrate / 1000),
        frameRate: channel.fps,
        height: channel.height,
        id: channel.id,
        quality: CameraVideoQuality[tierQuality],
        width: channel.width,
        ...(keepRunning ? { keepRunning: true } : {})
      })),
      uuid: options.uuid
    },
    servedTierId: (recorded.find(({ keepRunning }) => keepRunning) ?? recorded[0])?.channel.id ?? null,
    tiers: isRecordingTiers(tiers) ? tiers : undefined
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
