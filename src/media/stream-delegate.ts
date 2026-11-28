/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-delegate.ts: FFmpeg-free streaming-delegate abstractions for UniFi Protect.
 *
 * These abstractions are the dependency-inversion boundary between the camera devices and the concrete, FFmpeg-bound ProtectStreamingDelegate. A camera depends only on
 * the StreamingDelegate surface it reads off this.stream, and constructs its delegate through the StreamingDelegateFactory the platform holds (typed as the abstraction).
 * This keeps the camera free of any direct dependency on the FFmpeg-backed implementation, and lets a test platform substitute a stub factory so construction completes
 * without a real FFmpeg/HAP environment. The imports here are type-only by design except for what the helpers below compute with, unifi-protect's typed abort the
 * talkback classifier reads among them, and each of those is a leaf that reaches no FFmpeg, and this module never drags FFmpeg into the dependency graph. The helpers
 * and sentences every streaming delegate shares live here too, since each delegate already reads this module and none reads another delegate's.
 */
import { AudioRecordingCodecType, AudioRecordingSamplerate, AudioStreamingSamplerate } from "homebridge-plugin-utils";
import type { CameraController, SnapshotRequest, SnapshotRequestCallback } from "homebridge";
import type { FfmpegOptions, Nullable } from "homebridge-plugin-utils";
import { ProtectReservedNames, isPackageCameraContext } from "../types.ts";
import type { AdvertisedStreams } from "../devices/cameras/camera.ts";
import type { LivestreamDescription } from "unifi-protect";
import { ProtectAbortedError } from "unifi-protect";
import type { ProtectCameraHost } from "./camera-host.ts";
import type { ProtectRecordingDelegate } from "./record.ts";
import type { ProtectTimeshiftSupervisor } from "./timeshift-supervisor.ts";
import type { SnapshotSource } from "./timeshift.ts";

// The identity a CameraController is built for: every live-volatile camera fact its constructor freezes into it. HAP fixes a controller's options at construction, so
// a camera the controller reports a capability for only after adoption carries a controller built for the wrong identity; the live capability reconcile compares the
// camera's current identity against this and rebuilds in place only when a term has appeared.
export interface ControllerIdentity {

  // Whether the camera could back HomeKit Secure Video when the controller was built, which decides its recording arm and its link to the motion sensor.
  readonly hksvCapable: boolean;

  // Whether the controller was built for a doorbell, which decides its streaming sample rates.
  readonly isDoorbell: boolean;

  // Whether the controller was built with two-way audio, which decides its streaming audio options and its speaker service on the single-tier camera stack. On the
  // multi-tier camera stack the Speaker follows the delegate's talkbackStarted, set as the delegate is built, and the term reads true to keep the capability reconcile
  // from rebuilding that controller, whose removal would clear the camera's recording state...a speaker reported later takes its talk button at the next start.
  readonly twoWayAudio: boolean;
}

// True when current carries a term that built lacked - the additive-eager, subtractive-conservative rising edge over a controller identity. A term appearing (false to
// true) warrants an in-place controller rebuild; a term reading false (a transient incomplete-bootstrap drain, a settled withdrawal) never does, so the symmetric "the
// identities differ" comparison - which would rebuild on the all-false drain a deep re-adopt delivers - is deliberately not what this expresses. The edge runs over the
// record's own keys, so a term the identity gains joins it with no edit here.
export function controllerCapabilityAppeared(built: ControllerIdentity, current: ControllerIdentity): boolean {

  return (Object.keys(current) as (keyof ControllerIdentity)[]).some((term) => current[term] && !built[term]);
}

// The one derivation of a controller identity from the camera a controller serves. The production delegate and the test stub both capture their builtFor through it,
// and the live capability reconcile reads the camera's current identity through it, so the identity a controller is built for and the identity it is checked against
// are spelled once.
export function controllerIdentityOf(host: ProtectCameraHost): ControllerIdentity {

  return { hksvCapable: host.isHksvCapable, isDoorbell: host.ufp.featureFlags.isDoorbell, twoWayAudio: host.hints.twoWayAudio };
}

// The streaming audio sample rates a camera advertises to HomeKit, which picks one per session and has the live view's audio encoded at that rate. A doorbell offers
// HomeKit 16 and 24 kHz to choose from, and every other camera 16 kHz alone. A pure helper, red-green testable per population.
export function streamingSamplerates(input: { isDoorbell: boolean }): AudioStreamingSamplerate | AudioStreamingSamplerate[] {

  return input.isDoorbell ? [ AudioStreamingSamplerate.KHZ_16, AudioStreamingSamplerate.KHZ_24 ] : AudioStreamingSamplerate.KHZ_16;
}

// The audio format a camera's livestream carries, as its init segment describes it: the codec, the channel count, and the sample rate in hertz.
export interface LivestreamAudioFormat {

  channels: number;
  codec: "aac" | "opus";
  sampleRate: number;
}

/* The audio format HomeKit Secure Video is told a camera records at when the camera's own stream gives it none to advertise: a stream not read before the controller
 * was built, or one at a rate HomeKit has no recording member for. It is the format unifi-protect's own captures read from first-party cameras, the G6 Pro Entry
 * doorbell included, so it is one value for every camera. It stands in only for those streams: the camera record carries no audio format of its own, so the stream is
 * the one source, and a recording whose stream turns out to differ is transcoded to this format rather than mislabeled.
 */
export const RECORDING_AUDIO_STAND_IN: { format: LivestreamAudioFormat; samplerate: AudioRecordingSamplerate } = {

  format: { channels: 1, codec: "aac", sampleRate: 16000 },
  samplerate: AudioRecordingSamplerate.KHZ_16
};

// Each HomeKit recording sample rate and the rate it stands for in hertz, the one table both directions of the mapping below read.
const RECORDING_SAMPLERATE_HZ: Record<AudioRecordingSamplerate, number> = {

  [AudioRecordingSamplerate.KHZ_8]: 8000,
  [AudioRecordingSamplerate.KHZ_16]: 16000,
  [AudioRecordingSamplerate.KHZ_24]: 24000,
  [AudioRecordingSamplerate.KHZ_32]: 32000,
  [AudioRecordingSamplerate.KHZ_44_1]: 44100,
  [AudioRecordingSamplerate.KHZ_48]: 48000
};

// The audio format a livestream carries, read from its init segment's description: the first audio track, which is the track the recording pipeline maps, or null
// when the stream has no audio track or the library could not read that track's configuration.
export function livestreamAudioFormat(description: LivestreamDescription): LivestreamAudioFormat | null {

  const track = description.tracks.find((candidate) => candidate.kind === "audio");

  if((track?.kind !== "audio") || (track.codec === "unknown")) {

    return null;
  }

  return { channels: track.channels, codec: track.codec, sampleRate: track.sampleRate };
}

// The video format a camera's livestream carries, as its init segment describes it: the codec and the coded frame size in pixels.
export interface LivestreamVideoFormat {

  readonly codec: "av1" | "h264" | "h265";
  readonly height: number;
  readonly width: number;
}

// The video format a livestream carries, read from its init segment's description: the first video track, or null when the stream has no video track or
// unifi-protect could not read that track's configuration.
export function livestreamVideoFormat(description: LivestreamDescription): LivestreamVideoFormat | null {

  const track = description.tracks.find((candidate) => candidate.kind === "video");

  if((track?.kind !== "video") || (track.codec === "unknown")) {

    return null;
  }

  return { codec: track.codec, height: track.height, width: track.width };
}

// The HomeKit recording sample rate a rate in hertz names, or null when HomeKit has no recording rate for it.
export function recordingSamplerateOf(hz: number): AudioRecordingSamplerate | null {

  return Object.values(AudioRecordingSamplerate).find((samplerate) => RECORDING_SAMPLERATE_HZ[samplerate] === hz) ?? null;
}

// The rate in hertz a HomeKit recording sample rate stands for.
export function sampleRateHzOf(samplerate: AudioRecordingSamplerate): number {

  return RECORDING_SAMPLERATE_HZ[samplerate];
}

/**
 * Compute the recording audio format HomeKit Secure Video is told a camera records at, from the format its stream carries. This is the one place a stream's format
 * becomes what HomeKit is told: AAC-LC, because that is the codec every advertisement HBUP ships names; one channel, because every advertisement is mono and a stereo
 * stream is transcoded to it; the stream's own rate only when HomeKit has a recording member for it; and the stand-in for a stream not read or a rate HomeKit cannot
 * express. The controller is built from it and the supervisor's restart hint compares against it, so the two never disagree.
 *
 * @param format - The stream's audio format, or null when its audio could not be read.
 *
 * @returns The advertised format, with the HomeKit recording sample rate that names its rate.
 */
export function recordingAdvertisementOf(format: LivestreamAudioFormat | null): { format: LivestreamAudioFormat; samplerate: AudioRecordingSamplerate } {

  const member = format ? recordingSamplerateOf(format.sampleRate) : null;

  if(member === null) {

    return RECORDING_AUDIO_STAND_IN;
  }

  return { format: { channels: 1, codec: "aac", sampleRate: sampleRateHzOf(member) }, samplerate: member };
}

/**
 * Decide whether a recording can copy a stream's audio as it is: true only when the stream's audio is AAC and the format HomeKit selected is AAC-LC at the same rate
 * and channel count. Anything else - an Opus stream, a different rate, a different channel count, a codec HomeKit selected other than AAC-LC, or a stream with no
 * readable audio track - is transcoded to the selected format instead.
 *
 * @param format - The stream's audio format, or null when its audio could not be read.
 * @param codec  - The recording audio codec HomeKit selected; an absent channel count reads as HAP's default of one.
 *
 * @returns `true` when the stream's audio already is the selected format, `false` otherwise.
 */
export function recordingAudioMatches(format: LivestreamAudioFormat | null, codec: { audioChannels?: number; samplerate: AudioRecordingSamplerate;
  type: AudioRecordingCodecType; }): boolean {

  return (format !== null) && (format.codec === "aac") && (codec.type === AudioRecordingCodecType.AAC_LC) &&
    (recordingSamplerateOf(format.sampleRate) === codec.samplerate) && (format.channels === (codec.audioChannels ?? 1));
}

// Render an audio format for a log line: its rate and its channels, as in "8 kHz mono", with the codec named only when the stream is Opus, so two formats that
// differ by codec alone still read differently.
export function describeAudioFormat(format: LivestreamAudioFormat): string {

  const channels = (format.channels === 1) ? "mono" : ((format.channels === 2) ? "stereo" : format.channels.toString() + " channels");

  return (format.sampleRate / 1000).toString() + " kHz " + channels + ((format.codec === "opus") ? " Opus" : "");
}

/* The sentences every streaming delegate writes, each declared once: a camera says the same thing in the same words whichever delegate serves it. Each is a whole
 * log line or a format string whose arguments its writer supplies.
 */
export const DELEGATE_LINES = {

  // A live view starting on a camera whose audio is off or that has no microphone.
  audioDisabled: "Audio support disabled.",

  // The acknowledgment of HomeKit Secure Video recording: the hardware marker, the channel's name, the codec label, the size recorded and the bitrate.
  recordingAcknowledged: "HKSV: %s%s [%s], recording %s at %s.",

  // A recording HomeKit asked for while the camera is away, and its close once the recorded stream runs again.
  recordingDeferred: "HomeKit Secure Video event recording is deferred until the camera is online.",
  recordingDisabled: "Disabling HomeKit Secure Video event recording.",

  // A recording that ended before HomeKit finished with it: the reason, and the telemetry that follows it when it is enabled.
  recordingEndedEarly: "HKSV recording event ended early: %s%s",

  // The reason a recording ended because HomeKit stopped allowing it.
  recordingNotAllowed: "HomeKit stopped allowing the camera to record, as it does when the camera is turned off in the Home app.",
  recordingResumed: "HomeKit Secure Video event recording has started now that the camera is online.",

  // A recording sent to HomeKit in full, its length and the unit it is counted in.
  recordingTransmitted: "HKSV: transmitted a %s %s recording to HomeKit.",
  streamingStopped: "Stopped video streaming session.",

  // A talkback channel that closed as its view or its talker ended, one that faulted as it sent, one that could not open, and one stopped before it opened, the
  // faulted and the open-failed lines naming the error.
  talkbackClosed: "Return audio channel closed.",
  talkbackFaulted: "The return audio channel encountered an error: %s.",
  talkbackOpenFailed: "Unable to connect to the return audio channel: %s.",
  talkbackStopped: "The talkback connection was stopped."
} as const;

/**
 * Classify a talkback teardown as a clean stop rather than a fault: either the session's own AbortController fired (our own teardown), or unifi-protect's typed
 * abort surfaced. Each talkback-adjacent failure site consumes this one definition, which keeps the clean-versus-fault decision in a single place: in the single-tier
 * camera stack's startStream, the RTP demuxer's mediaReady wait, the open-call catch and the in-flight send catch, and on the multi-tier camera stack, a talker's open
 * and send, whose signal is the talker's own, aborted at the talker's end and at the delegate's shutdown. unifi-protect raises ProtectAbortedError for a talkback
 * session our signal stops, on its connect or its send, and for a controller connection disposed while a talkback is still connecting, which is a stop too and not a
 * fault of the return audio. The signal.aborted arm is required, not the error type alone: the demuxer's mediaReady rejects with the session signal's own reason,
 * which is HBPU's abort error rather than any unifi-protect error, and the error type alone would read our own teardown as a fault.
 *
 * @param error  - What the talkback's wait, open or send rejected with.
 * @param signal - The signal the talkback runs under, aborted by its own teardown.
 *
 * @returns `true` for a clean stop, which is noted quietly, and `false` for a fault, which is logged as an error.
 */
export function isCleanTalkbackStop(error: unknown, signal: AbortSignal): boolean {

  return signal.aborted || (error instanceof ProtectAbortedError);
}

/**
 * Render a recording's length for the line that reports it: raw seconds under a second, rounded seconds under a minute, and a clock reading beyond, counted in
 * minutes under an hour and in hours past it.
 *
 * @param seconds - The recording's length in seconds.
 *
 * @returns The length as written and the unit it is written in.
 */
export function recordingLength(seconds: number): { time: string; unit: "hour" | "minute" | "second" } {

  if(seconds < 1) {

    return { time: seconds.toString(), unit: "second" };
  }

  if(seconds < 60) {

    return { time: Math.round(seconds).toString(), unit: "second" };
  }

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = Math.floor(seconds % 60);

  if(hours > 0) {

    return { time: hours.toString().padStart(2, "0") + ":" + minutes.toString().padStart(2, "0") + ":" + remainder.toString().padStart(2, "0"), unit: "hour" };
  }

  return { time: minutes.toString() + ":" + remainder.toString().padStart(2, "0"), unit: "minute" };
}

/**
 * Light a package camera's flashlight for a live view that starts while it is dark, unless the flashlight is already on, which we take as the user's own choice and
 * leave alone. Any other camera has no flashlight. The caller records the answer, and the view that lit the flashlight is the one that turns it off as it ends.
 *
 * @param host - The camera the live view starts on.
 *
 * @returns `true` when this call lit the flashlight, `false` otherwise.
 */
export function lightPackageFlashlight(host: ProtectCameraHost): boolean {

  if(!isPackageCameraContext(host.accessory.context)) {

    return false;
  }

  const { Characteristic, Service } = host.api.hap;
  const flashlight = host.accessory.getServiceById(Service.Lightbulb, ProtectReservedNames.LIGHTBULB_PACKAGE_FLASHLIGHT);

  if(!host.ufp.isDark || !flashlight || flashlight.getCharacteristic(Characteristic.On).value) {

    return false;
  }

  // The camera runs the flashlight's own set body, past the refusal a HomeKit write meets.
  host.driveFlashlight(true);

  return true;
}

/* The surface consumers read off this.stream - the exact set grounded across camera, camera-package, record, and snapshot (no more, no less). The production
 * implementation is ProtectStreamingDelegate; a test substitutes a stub. Properties are listed alphabetically.
 *
 * A reader outside the delegate asks the delegate itself whether recording is on, whether a recording is being sent and for the newest keyframe, rather than reaching
 * through it into the recording delegate or the buffer, which keeps the answer the delegate's to give however it holds that state. A member only some delegates can
 * answer is optional, and its readers read it as such.
 */
export interface StreamingDelegate {

  // The controller identity this delegate's CameraController was built for, captured at construction through controllerIdentityOf. Every surface the identity decides
  // is constructor-frozen, so the live capability reconcile reads this to tell a controller built for a stale identity from a current one, and rebuilds in place only
  // when a term has appeared since, performing zero controller churn when the delegate was already built for the current identity.
  readonly builtFor: ControllerIdentity;

  // The HAP CameraController this delegate drives.
  controller: CameraController;

  // The resolved FFmpeg invocation options every pipeline this delegate spawns shares.
  readonly ffmpegOptions: FfmpegOptions;

  // HAP's snapshot-request entry point, forwarded to the camera's multi-source snapshot acquisition.
  handleSnapshotRequest(request?: SnapshotRequest, callback?: SnapshotRequestCallback): void;

  // The camera's HomeKit Secure Video recording delegate, or null when the camera cannot back HKSV.
  hksv: Nullable<ProtectRecordingDelegate>;

  // Whether HomeKit has recording switched on for the camera, which decides whether bare motion trips its motion sensor and whether its motion reaches its package
  // camera. A camera that cannot back HKSV reads false.
  readonly isRecordingEnabled: boolean;

  // Whether a HomeKit Secure Video recording is being sent to HomeKit, which a scheduled controller reboot waits on and which raises a stream's urgency.
  readonly isRecordingTransmitting: boolean;

  // What the newest keyframe comes from, as the snapshot path's debug lines name it.
  readonly keyframeSource: string;

  // The newest keyframe the delegate holds for a snapshot, as a minimal fMP4 with its frame rate, or why it has none to give.
  latestKeyframe(): SnapshotSource;

  // Note that something the camera's source state reads may have moved: the camera's state, its adoption by the controller, the controller's connection, or the camera's
  // codec. The camera notes each at its edge, its adoption at the membership reconcile's note. A delegate whose controller is told of the source restates it here, and
  // one that is not leaves this out.
  noteSourceChanged?(): void;

  // The current FFmpeg probesize, self-tuned upward after a probesize-estimation failure and read by the delegate's next spawn, where the delegate tunes one.
  readonly probesize?: number;

  // Clear any self-tuned probesize override, returning the next spawn to the configured default, where the delegate tunes one.
  resetProbesizeOverride?(): void;

  // End every streaming session this delegate holds and wind its probesize self-tuning back. Safe to call more than once - a repeat call finds no sessions and nothing
  // to reset - so a caller that pairs this with another teardown never needs to track whether it has already run.
  shutdown(): void;

  // The camera's standing-buffer supervision interface: the timeshift supervisor that owns the standing buffer's lifecycle, which stands for every camera and reads null
  // in the test stub alone. The controller-disconnect and camera-teardown paths reach through this to shut supervision down terminally, and the snapshot and
  // livestream paths read the supervised buffer through it.
  timeshift: Nullable<ProtectTimeshiftSupervisor>;
}

// The creational abstraction: build a StreamingDelegate for a camera and the streams it derived - its advertised resolutions, the recording audio format read from its
// livestream, and the probe subscription that read it. Creation is deferred because the delegate needs the camera and its derived streams, so this is a factory rather
// than instance injection. The platform holds the production factory typed as this abstraction.
export interface StreamingDelegateFactory {

  create(camera: ProtectCameraHost, derived: AdvertisedStreams): StreamingDelegate;
}
