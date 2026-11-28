/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-policy.ts: the pure decisions of a camera on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * A camera on HEVC that can back HomeKit Secure Video is built on HAP-NodeJS's multi-tier camera stack where the host's HAP-NodeJS carries it, which streams and records
 * straight from the camera's livestream with no FFmpeg between them. This module holds each decision that shapes that camera as a pure function - no `this`, no I/O -
 * which makes every cell unit-testable with constructed inputs, matching the pure-module voice of stream-source-policy.ts:
 *
 *   - whether the host's HAP-NodeJS carries the stack at all, read from the HAP object every owner holds;
 *   - the channels the camera offers as its tiers, the one HomeKit Secure Video records from and the ones kept running, from its enabled channels and the stream
 *     qualities its options select;
 *   - the video sensor the camera describes to HAP-NodeJS, one tier for each channel it offers, each told as the quality its channel's name states;
 *   - the state of the camera's source the plugin states to HAP-NodeJS, from what the plugin knows of the camera and its controller;
 *   - the length of a recording HomeKit finished with, read from the event HAP-NodeJS's recorder publishes on its diagnostics channel as the recording ends.
 */
import type { CameraSourceState, CameraVideoSensor, CameraVideoTier } from "@homebridge/hap-nodejs";
import type { HAP } from "homebridge";
import type { Nullable } from "homebridge-plugin-utils";
import type { ProtectCameraChannelConfig } from "unifi-protect";
import { STREAM_QUALITY_TIERS } from "../options.ts";
import type { StreamQualityTier } from "../options.ts";
import { answersToQuality } from "./resolution.ts";

/**
 * Decide whether a host's HAP-NodeJS carries the multi-tier camera stack. The stack's exports and the controller methods the tier path calls are each read for
 * presence, since one export's presence does not prove the rest, and a host that carries only part of them is read as a host without the stack.
 *
 * @param hap - The host's HAP object.
 *
 * @returns `true` when every export and controller method the tier path reads is present, `false` otherwise.
 */
export function carriesTierStack(hap: HAP): boolean {

  return ("CameraSensorIntent" in hap) && ("CameraVideoQuality" in hap) && ("onCameraProblem" in hap) && ("updateSourceState" in hap.CameraController.prototype) &&
    ("latestKeyframe" in hap.CameraController.prototype);
}

// The stream qualities a camera's options select for the multi-tier camera stack: the qualities it offers, the ones it keeps running, and the one HomeKit Secure Video
// records from, or null where the options name none.
export interface TierSelection {

  alwaysOn: readonly StreamQualityTier[];
  available: readonly StreamQualityTier[];
  recorded: Nullable<StreamQualityTier>;
}

// One channel a camera offers as a tier: the channel, the quality its name states or null for a name that states none, whether it is kept running, and whether
// HomeKit Secure Video records from it.
export interface OfferedTierChannel {

  channel: ProtectCameraChannelConfig;
  keepRunning: boolean;
  quality: Nullable<StreamQualityTier>;
  recorded: boolean;
}

// The quality a channel's name states, or null for a name that states none.
function namedQuality(channel: ProtectCameraChannelConfig): Nullable<StreamQualityTier> {

  return STREAM_QUALITY_TIERS.find(({ tier }) => answersToQuality(channel, tier))?.tier ?? null;
}

/**
 * Decide the channels a camera offers HAP-NodeJS as its tiers. The enabled channels are ranked by size, the larger bitrate and then the lower channel identifier
 * deciding between two of one size, and the offered channels keep that order, each once. The recorded channel is the first ranked channel whose name states the
 * selection's recorded quality, or the first ranked channel where none does or the selection names none. A channel is offered where it is the recorded one, where
 * its name states a quality the selection makes available, or where its name states no quality at all, which keeps a channel Protect names otherwise in HomeKit. The
 * recorded channel is kept running, as is each offered channel whose name states a quality the selection keeps running.
 *
 * @param options           - Selection inputs.
 * @param options.channels  - The camera's channels, each one the camera's livestream can serve.
 * @param options.selection - The stream qualities the camera's options select.
 *
 * @returns The offered channels in rank order, each with the quality its name states and its marks.
 */
export function offeredTierChannels(options: { channels: readonly ProtectCameraChannelConfig[]; selection: TierSelection }): OfferedTierChannel[] {

  const { alwaysOn, available, recorded: recordedQuality } = options.selection;
  const ranked = options.channels.filter((channel) => channel.enabled).toSorted((a, b) => ((b.width * b.height) - (a.width * a.height)) || (b.bitrate - a.bitrate) ||
    (a.id - b.id));
  const recordedChannel = ((recordedQuality !== null) ? ranked.find((channel) => answersToQuality(channel, recordedQuality)) : undefined) ?? ranked[0];
  const offered: OfferedTierChannel[] = [];

  for(const channel of ranked) {

    const quality = namedQuality(channel);
    const recorded = channel === recordedChannel;

    // A channel whose name states a quality the selection leaves out is offered only where HomeKit Secure Video records from it.
    if(!recorded && (quality !== null) && !available.includes(quality)) {

      continue;
    }

    offered.push({ channel, keepRunning: recorded || ((quality !== null) && alwaysOn.includes(quality)), quality, recorded });
  }

  return offered;
}

/**
 * Describe a camera's video sensor to HAP-NodeJS: one tier for each channel the camera offers, in the order offeredTierChannels gives them, its identifier the
 * channel's, at the channel's size and frame rate and with its bitrate in kbps. A tier whose channel's name states a quality is told as that quality, and one whose
 * name states none takes the quality its place among the offered channels gives it: the first a high tier, the second a medium one, and every further one a low
 * tier. The recorded channel's tier is marked recorded, and each kept-running channel's tier is marked to be kept running, which lets a view start at once and a
 * recording reach back before the event that starts it. The sensor's size is the first offered channel's, and its sound is the camera's Opus at the bitrate it sends.
 *
 * @param options           - Description inputs.
 * @param options.channels  - The camera's channels, each one the camera's livestream can serve.
 * @param options.hap       - The host's sensor intent and video quality enumerations.
 * @param options.isPackage - Whether the sensor is a doorbell's package camera, which watches for packages rather than the scene in front of the camera.
 * @param options.selection - The stream qualities the camera's options select.
 * @param options.uuid      - The sensor's UUID, generated from the camera's stable identity.
 *
 * @returns The camera's video sensor.
 */
export function describeTierSensor(options: { channels: readonly ProtectCameraChannelConfig[]; hap: Pick<HAP, "CameraSensorIntent" | "CameraVideoQuality">;
  isPackage: boolean; selection: TierSelection; uuid: string; }): CameraVideoSensor {

  const { CameraSensorIntent, CameraVideoQuality } = options.hap;
  const qualities = [ CameraVideoQuality.HIGH, CameraVideoQuality.MEDIUM ];
  const offered = offeredTierChannels({ channels: options.channels, selection: options.selection });

  const tiers = offered.map(({ channel, keepRunning, quality, recorded }, index): CameraVideoTier => ({

    bitrate: Math.round(channel.bitrate / 1000),
    frameRate: channel.fps,
    height: channel.height,
    id: channel.id,
    quality: (quality !== null) ? CameraVideoQuality[quality] : (qualities[index] ?? CameraVideoQuality.LOW),
    width: channel.width,
    ...(keepRunning ? { keepRunning } : {}),
    ...(recorded ? { recorded } : {})
  }));

  return {

    audio: { bitrate: 64 },
    dimensions: { height: offered[0]?.channel.height ?? 0, width: offered[0]?.channel.width ?? 0 },
    intent: options.isPackage ? CameraSensorIntent.PACKAGE : CameraSensorIntent.MAIN,
    tiers: tiers,
    uuid: options.uuid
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
 * `recording-ended` event, its `seconds` the length of the video in the segments the recording counts, the prebuffer among them. Any publisher in the process can put a
 * message on the channel, and every camera shares it, which is why each field is read as untrusted: a length is answered only for an object of that kind naming the
 * camera given, whose outcome is `ended`, whose segment count is a number above zero and whose length is a finite number.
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
