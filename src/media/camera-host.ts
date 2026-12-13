/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * camera-host.ts: the camera contract the media delegates depend on for UniFi Protect.
 *
 * This is the dependency-inversion boundary on the camera side of the media stack: the streaming, recording, snapshot, and timeshift delegates each operate on a
 * camera, but they read only this narrow slice of it, not the whole concrete ProtectCamera. Typing the delegates against ProtectCameraHost (rather than the
 * class) decouples the media layer from the device leaf and lets a test construct a delegate against a small stub host instead of standing up a full camera.
 * ProtectCameraHost is the camera-specific media surface; it extends ProtectDeviceContext, the shared device-and-plugin-context slice every collaborator reads,
 * so the interface pair mirrors the real ProtectDevice -> ProtectCamera hierarchy. The imports here are type-only by design - this module adds no runtime edge,
 * and its type-only reference to StreamingDelegate (mirrored by that module's factory param) is the same benign, erased cycle the camera and its delegate already
 * formed directly.
 */
import type { ChannelProfile, SelectChannelOptions } from "./resolution.ts";
import type { LivestreamAudioCodec, ProtectCameraConfig, SnapshotOptions, TalkbackAudioCodec, TalkbackSession } from "unifi-protect";
import type { LivestreamSubscription } from "./livestream.ts";
import type { Nullable } from "homebridge-plugin-utils";
import type { ProtectCameraHints } from "../devices/cameras/camera.ts";
import type { ProtectDeviceContext } from "../devices/device.ts";
import type { StreamingDelegate } from "./stream-delegate.ts";
import type { WithoutIdentity } from "../types.ts";

// The per-subscription options a media consumer passes to ProtectCameraHost.livestream(). One definition shared by the interface contract below and ProtectCamera's
// implementation, so a widening lands in a single place rather than drifting between two inline literals.
export interface LivestreamHostOptions {

  // The audio codec the stream carries, which unifi-protect defaults to AAC. A camera on HAP-NodeJS's multi-tier camera stack asks for Opus, the one sound that stack
  // reads. The RTSP-debug adapter never serves such a camera.
  audio?: LivestreamAudioCodec;

  // Whether the request draws on the timeshift buffer's stream: the buffer's own start and a buffer-backed live view. The RTSP-debug option
  // (Debug.Video.Timeshift.UseRtsp) can serve only these from the camera's RTSP stream, and every other request, a snapshot's among them, reaches the pooled
  // livestream. It stays with the camera and never reaches the pool.
  bufferBacked?: boolean;

  // Discard any still-queued, undelivered segments the instant this subscription is disposed, rather than draining them first, so a restart never feeds the
  // freshly-committed buffer stale bytes from the replaced subscription. Forwarded to the pooled Camera.livestream(); the RTSP-debug adapter ignores it by construction,
  // since its own FFmpeg-fed subscription has no pooled queue to discard.
  discardOnDispose?: boolean;

  // The fMP4 segment length in milliseconds. It enters the pool's sharing key, so buffer-backed consumers must agree on it to share one pooled session.
  segmentLength?: number;

  // An abort signal that disposes this subscription (and only this one - a shared session lives as long as any subscriber remains).
  signal?: AbortSignal;

  // The consumer's recovery and media-stall urgency closure, pulled live by the pool's recovery and detection policy.
  urgency?: () => number;
}

// The camera surface the streaming, recording, snapshot, and timeshift delegates read off the camera they serve. ProtectCamera implements this; the package
// camera satisfies it by inheritance. Every member is read-only at the call sites, so properties are readonly and getters satisfy them directly.
export interface ProtectCameraHost extends ProtectDeviceContext {

  // Commands the status light or night vision for a write HomeKit made through HAP-NodeJS's multi-tier camera stack, under the same options that stand each control up.
  // The camera's set handler refuses a write while the camera is unavailable, and the stack reports one it lets through as an operating-mode change. A command the
  // controller refuses puts the camera's own state back, as does a status light write with the status light option off, which commands nothing. It never rejects.
  applyOperatingModeWrite(field: "nightVision" | "operatingModeIndicator", value: boolean): Promise<void>;

  // Turns the package camera's flashlight on or off for a streaming session, past the refusal a HomeKit write meets, so a session ending in an outage still darkens the
  // flashlight and clears its heartbeat. Any other camera has no flashlight and does nothing.
  driveFlashlight(on: boolean): void;

  // Builds the FFmpeg audio-filter chain at an output sample rate in hertz, the rate the live view or the HKSV recording encodes its audio at.
  getAudioFilters(outputSampleRate: number): string[];

  // Whether the camera currently has at least one RTSP-enabled stream to draw a direct session from. Read by the session-source decision so every RTSP-consuming path
  // stays honest about what it can actually stream from, on the published list's own freshness envelope.
  readonly hasRtspStream: boolean;

  // The camera family's hint bag, narrowed from the shared device shape the inherited device context declares: the media delegates read the streaming, transcoding, and
  // crop hints that live only on the camera extension.
  readonly hints: ProtectCameraHints;

  // The signal that reads the camera's HKSV recording switch: aborted while the switch is off and a fresh one once it is back on. Each recording on HAP-NodeJS's
  // multi-tier camera stack is answered with it, read at each recording a hub opens, which ends the recording in flight as it aborts and declines every later one,
  // and the single-tier camera stack's recording delegate reads it at each recording. A package camera answers its doorbell's, and any other camera without the
  // switch never aborts it.
  readonly hksvRecordingSignal: AbortSignal;

  // Whether this camera can back HomeKit Secure Video - gates recording-delegate construction and the recording/motion controller options.
  readonly isHksvCapable: boolean;

  // Whether the camera's record is present and reads the camera connected. The multi-tier camera stack's recording deferral reads it, which speaks of a camera that is
  // offline rather than one this controller no longer adopts.
  readonly isOnline: boolean;

  // Opens the pooled fMP4 livestream subscription for a channel profile (the live path, the HKSV timeshift buffer and a snapshot's short livestream draw from this).
  livestream(channelProfile: ChannelProfile, opts?: LivestreamHostOptions): LivestreamSubscription;

  // The bare device MAC for topic addressing - the immutable identity the narrowed live-state projection (ufp) below no longer carries. The MQTT snapshot topic scopes
  // under this.
  readonly mac: string;

  // Puts the camera's own status light or night vision back on the setting HomeKit sees, where HAP-NodeJS's multi-tier camera stack holds another value there: a write
  // the camera did not take, a reset or a restore. It writes in the turn it is called, each control under the option that stands it up and, on the stack, the
  // camera-wide service's status light whatever that option reads, and nothing for a camera whose record has gone.
  putOperatingModeBack(field: "nightVision" | "operatingModeIndicator"): void;

  // Reboots the camera through the controller - the consumer half of livestream self-heal.
  reboot(): Promise<void>;

  // The record's half of the camera's availability: its record is present, adopted by this controller and reads the camera connected. The multi-tier camera stack's
  // source state reads it apart from the controller's verdict.
  readonly recordAvailable: boolean;

  // Resolves the best-fit RTSP-enabled channel profile for a direct-RTSP live view's requested resolution, under the posture and the pixel cap the caller names.
  selectChannel(width: number, height: number, options: SelectChannelOptions): Nullable<ChannelProfile>;

  // Resolves the channel profile that populates the standing timeshift buffer feeding HomeKit Secure Video, buffer-backed live views, and snapshots.
  selectSubstrateChannel(): Nullable<ChannelProfile>;

  // Acquires a snapshot via the controller's snapshot command (the narrow controller-snapshot interface).
  snapshotFromController(opts?: SnapshotOptions): Promise<Buffer>;

  // The streaming delegate the camera owns - the gateway the recording, snapshot, and timeshift consumers read for ffmpegOptions, hksv, and the controller.
  readonly stream?: StreamingDelegate;

  // Whether the camera's status light is on, read without throwing: a camera whose record has gone reads off. The recording status light reads it.
  readonly statusLed: boolean;

  // Opens a send-direction two-way-audio (talkback) channel to the camera's speaker, in the codec the caller names, AAC by default.
  talkback(opts?: { audio?: TalkbackAudioCodec; signal?: AbortSignal }): Promise<TalkbackSession>;

  // The camera-narrowed Protect device live-state projection (featureFlags / videoCodec / talkbackSettings / ledSettings for the media paths), with device identity
  // dropped - the bare MAC is read through the dedicated mac member above, not this throwing projection.
  readonly ufp: Readonly<WithoutIdentity<ProtectCameraConfig>>;

  // Whether the camera stands on HAP-NodeJS's multi-tier camera stack, decided once at the first derivation that yields profiles and held until a restart, or until
  // the stack refuses the camera's description. While it holds, every RTSP selector answers nothing and no path dials RTSP for the camera.
  readonly usesTierStack: boolean;

  // Whether buffer-backed livestreaming is enabled for the camera - the streaming demand arm of the standing buffer, read live by the supervisor and
  // the session-source decision.
  readonly usesTimeshiftLivestream: boolean;

  // The codec the camera's record names, read without throwing: a camera whose record has gone reads null. The multi-tier camera stack streams HEVC alone, which makes
  // the codec decide a camera's stack and, once the camera stands on that stack, whether its source is in service. The label below is for log lines and decides nothing.
  readonly videoCodec: Nullable<string>;

  // The human-readable video codec label for log lines.
  readonly videoCodecName: string;
}
