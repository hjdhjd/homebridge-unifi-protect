/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier.ts: the streaming delegate of a camera on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * HAP-NodeJS's multi-tier camera stack owns every live view and every HomeKit Secure Video recording of a camera that stands on it: it asks for each tier's stream as
 * a viewer or a recording first needs it, paces that stream to every consumer, keeps the camera buffer recordings are cut from, and builds each recording itself. What
 * it asks of the plugin is the stream, written as the camera sends it, and this delegate writes each tier's livestream from unifi-protect straight into the stack, with
 * no FFmpeg between them. FFmpeg serves snapshots alone, through the same snapshot acquisition every camera uses.
 *
 * The stack tells of each view, recording, switch change and refused snapshot through its controller's events rather than calling a handler of the plugin's. The
 * delegate reads those events to write the lines the single-tier camera stack's delegate writes, tell a refused snapshot by its cause, drive the recording status
 * light and the package camera's flashlight, and hand HomeKit's status light and night vision writes to the camera. The line telling of a recording HomeKit finished
 * with is written from the event HAP-NodeJS's recorder publishes on its diagnostics channel as the recording ends, which states the recording's length. The delegate
 * states the camera's source to the stack at every edge the camera hands it, and the stack takes the camera out of service, and every stream and recording with it,
 * while that source is away.
 *
 * Talkback goes to the camera through unifi-protect's own Opus talkback, with no FFmpeg either: each talker the stack starts is handed a sink of its own, behind which
 * a talkback session of its own runs until the talker's end (stream-tier-talkback.ts). The stack stands the camera's Speaker exactly where the delegate carries
 * talkbackStarted, and a delegate built for a camera without a speaker, or with two-way audio off, carries none.
 */
import type { CameraBufferRecordingOptions, CameraKeyframe, CameraLiveView, CameraProblem, CameraRecordingEnd, CameraRecordingStart, CameraSnapshotRefusal,
  CameraSnapshotRequest, CameraSourceState, CameraVideoTier, MultiTierStreamingDelegate, OperatingModeChange, TalkbackSink, Talker,
  TierStream } from "@homebridge/hap-nodejs";
import type { CameraController, HAP, SnapshotRequest, SnapshotRequestCallback } from "homebridge";
import type { ControllerIdentity, RecordingPause, SnapshotLivestream, StreamingDelegate } from "./stream-delegate.ts";
import { DELEGATE_LINES, lightPackageFlashlight, readRecordingPause, recordingLength, recordingPauseCause, writeRecordingPause } from "./stream-delegate.ts";
import { FfmpegOptions, HDSProtocolSpecificErrorReason, formatBps, formatErrorMessage } from "homebridge-plugin-utils";
import type { HomebridgePluginLogging, Nullable } from "homebridge-plugin-utils";
import { PROTECT_HKSV_PREBUFFER, PROTECT_KEYFRAME_STALE_AGE, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS,
  PROTECT_TIER_REFUSAL_RESET_MS, TIMESHIFT_MARKER } from "../settings.ts";
import { TIER_RECORDER_CHANNEL, describeTierSensor, recordingEndedSeconds, tierSourceState } from "./stream-tier-policy.ts";
import { exhaustiveGuard, isPackageCameraContext, packageCameraId } from "../types.ts";
import { logLivestreamIterationError, selfHealLivestream } from "./livestream.ts";
import type { AdvertisedStreams } from "../devices/cameras/camera.ts";
import type { ChannelProfile } from "./resolution.ts";
import type { LivestreamAudioCodec } from "unifi-protect";
import type { LivestreamSubscription } from "./livestream.ts";
import type { ProtectCameraHost } from "./camera-host.ts";
import { ProtectSnapshot } from "./snapshot.ts";
import type { SnapshotSource } from "./timeshift.ts";
import diagnosticsChannel from "node:diagnostics_channel";
import { formatResolution } from "./resolution.ts";
import { startTalkback } from "./stream-tier-talkback.ts";

/* The sentences only this delegate writes, each the owner's wording. The codec sentences are written together as one warning, the ended-early sentences tell event
 * footage the stack ended as `gap` or `failed`, the problem sentences tell the camera problems the stack raises in HBUP's words, a cause's own reason and then a
 * timed-out recording's telemetry closing the footage line where the problem names why HBUP could not provide event footage, and the snapshot sentences tell the
 * snapshots the stack refuses by their cause.
 */
export const TIER_LINES = {

  // The camera's codec left HEVC, which takes it out of service until the codec returns or HBUP restarts.
  codecLeft: "The camera's video codec is now %s, which the modern iOS 27 HomeKit camera support cannot stream.",
  codecUnavailable: "The camera is unavailable in HomeKit until its codec returns to HEVC or HBUP restarts.",

  // Event footage that ended before HomeKit finished with it: footage the stack could not finish, a line of its own followed by the telemetry when it is enabled, and
  // the camera going silent, the reason the shared ended-early line carries.
  endedFailed: "HKSV: unable to finish sending event footage.%s",
  endedGap: "The camera stopped sending video.",

  // Why HBUP could not provide event footage, the reason the footage line gives: the stack declined the recording, its footage not ready or its video not
  // decodable, or HomeKit stopped waiting on a recording that had sent no video, no decodable video or no footage.
  footageNoVideoInTime: "The camera sent no video before HomeKit stopped waiting.",
  footageNotReady: "The camera's footage was not ready yet.",
  footageNotReadyInTime: "The footage was not ready before HomeKit stopped waiting.",
  footageUndecodable: "The camera's video could not be decoded.",
  footageUndecodableInTime: "The camera's video could not be decoded before HomeKit stopped waiting.",

  // A tier the stack asked for that no channel of the camera's streams, which the delegate fails itself.
  noChannel: "The camera has no channel for this tier.",

  // The camera problems the stack raises, by kind. A failure's sentence closes on the error it carries, where it carries one, and the HKSV ones tell what became
  // of the event footage HBUP provides. The footage line gives its cause's reason and closes on the telemetry a timed-out recording's end kept under the telemetry
  // option, which a declined recording leaves empty.
  problemBufferTrimmed: "HKSV: the camera's video buffer reached its limit. Dropping its oldest video.",
  problemFootageUnavailable: "HKSV: unable to provide event footage. %s%s",
  problemLibraryFailure: "Homebridge's camera support ran into an error",
  problemPluginFailure: "Unable to complete a camera request",
  problemSegmentOverCap: "HKSV: event footage was larger than HomeKit allows for one segment. Sent it as it was.",
  problemStorageFailed: "Unable to save this camera's HomeKit state",
  problemStoreFull: "HKSV: the event footage held for HomeKit reached its size limit.",
  problemStreamFault: "The livestream sent video or audio HomeKit cannot use as it is.",
  problemStreamRefused: "Unable to send the livestream to HomeKit: HomeKit could not use its video. Ending the video streaming sessions using it.",
  problemUploadFailed: "HKSV: unable to send event footage to HomeKit.",
  problemUploadRefused: "HKSV: event footage is not being sent to HomeKit.",
  problemValueRefused: "A motion zone or motion setting for this camera was refused.",
  problemViewFailed: "A remote video streaming session failed.",

  // The acknowledgment of HomeKit Secure Video recording, naming the codec label and every recorded tier, each clip carrying all of them as its video tracks.
  recordingAcknowledged: "HKSV: event footage in %s from %s.",

  // HomeKit's snapshot requests the stack refused, and the reason the line closes on by the refusal's cause.
  snapshotNotAllowed: "streaming is not allowed for this camera right now.",
  snapshotOutOfService: "the camera is unavailable.",
  snapshotRefused: "HomeKit snapshot requests are being refused: %s",
  snapshotSizeRefused: "HomeKit asked for an invalid snapshot size.",
  snapshotSwitchedOff: "this kind of snapshot is turned off for this camera in the Home app.",

  // The stack threw as the camera's source was stated to it, naming the error.
  sourceUpdateFailed: "Unable to update the camera's state in HomeKit: %s.",

  // A live view starting from away, naming the codec label and every tier the view is sent, each by its channel's name and bitrate.
  streamingAway: "Streaming remotely [%s]: %s.",

  // A live view starting at home, naming the tier's channel, the codec label and the channel's bitrate.
  streamingHome: "Streaming %s [%s], %s."
} as const;

// A failure's sentence closed on the error it carries, in the form every failure line takes, or closed with a period alone where the problem carries no error.
function withError(sentence: string, error: unknown): string {

  return sentence + ((error === undefined) ? "." : (": " + formatErrorMessage(error) + "."));
}

/**
 * The snapshot function's rejection when no source had an image to give. The snapshot acquisition has already said what a user needs by then, and the problem the
 * stack raises for this rejection is written at debug alone.
 */
export class TierSnapshotUnavailableError extends Error {

  constructor() {

    super("Unable to retrieve a snapshot.");
    this.name = "TierSnapshotUnavailableError";
  }
}

// One tier's demand, from the stack's start to the release of what the start registered, which marks it ended, and whether the stack told of refusing its stream.
interface TierDemand {

  ended: boolean;
  refused: boolean;
}

// What one tier's feed writes: the demand it serves, whether its tier is the served one, the stream it writes to and the livestream it reads.
interface TierFeed {

  demand: TierDemand;
  served: boolean;
  stream: TierStream;
  subscription: LivestreamSubscription;
}

// One recording in flight: the moment it started.
interface TierRecording {

  readonly startedAt: number;
}

// The streaming delegate of a camera on HAP-NodeJS's multi-tier camera stack. See the module header for the design.
export class ProtectTierDelegate implements MultiTierStreamingDelegate, StreamingDelegate {

  // Every term reads as built, which keeps the capability reconcile from rebuilding this controller, whose removal would clear the camera's recording state. On the
  // stack the Speaker follows talkbackStarted, set as the delegate is built, rather than the two-way audio term...a speaker the controller reports later takes its talk
  // button at the next start.
  public readonly builtFor: ControllerIdentity = { hksvCapable: true, isDoorbell: true, twoWayAudio: true };
  public readonly controller: CameraController;
  public readonly ffmpegOptions: FfmpegOptions;

  // The stack records the camera itself, with no recording delegate or standing buffer of the plugin's.
  public readonly hksv = null;
  public readonly keyframeSource = "newest keyframe";
  public readonly log: HomebridgePluginLogging;

  // The start of each talker's talkback, which the stack calls at the talker's first talkback packet. It stands only where the camera has a speaker and two-way audio
  // is on, since the stack publishes the camera's Speaker from this member's presence alone, and a member on every camera would stand a talk button that does nothing.
  public readonly talkbackStarted?: (talker: Talker) => TalkbackSink | undefined;
  public readonly timeshift = null;

  // The views at home on each tier and the views from away, which every running tier a viewer is offered serves. Together with the recordings, they set each tier's
  // urgency.
  #awayViews = 0;

  // Whether the camera's record named HEVC at the last note, which lets the codec leaving HEVC be told once, at its edge.
  #codecWasHevc = true;

  // The camera's event footage pause, from the pause line until the served tier is ready again: its cause and whether the controller expected the disruption,
  // latched as it opened or became the camera's, which tell how the pause and its resume read.
  #deferral: Nullable<RecordingPause> = null;

  // Each tier's demand while it stands, by the tier's identifier, which a stream refusal the stack tells of is read against: the stack holds one demand of a tier at
  // a time and tells of a refusal before that demand ends.
  readonly #demands = new Map<number, TierDemand>();

  // The views a live view lit the package camera's flashlight for, by their session: the view that lit it is the one that darkens it.
  readonly #flashlitViews = new Set<string>();
  readonly #hap: HAP;
  readonly #homeViews = new Map<number, number>();
  readonly #host: ProtectCameraHost;

  // The recorded tiers other than the served one, by identifier. HAP-NodeJS uploads each as a video track of each clip after the served tier's, and a trimmed buffer
  // or a stream fault of its own degrades that track alone.
  readonly #lesserRecordedTiers: ReadonlySet<number>;

  // The subscription to the camera's problems on the stack's channel, which the stack prints itself where nothing subscribes.
  readonly #problems: Disposable;

  // The subscription to HAP-NodeJS's recorder channel, which every camera on the stack shares, for the event that tells of a recording HomeKit finished with.
  readonly #recorder: Disposable;

  // Each of the camera's channel profiles, by its channel's identifier, which is also the identifier of the tier each used channel streams.
  readonly #profiles: ReadonlyMap<number, ChannelProfile>;

  // Whether the acknowledgment of recording is owed, from recording turning on while the served tier is not ready until it is ready or recording turns off again.
  #recordingAcknowledgmentOwed = false;

  // Every recorded tier as the acknowledgment of recording names it, rendered once since the tiers are fixed for the delegate's life.
  readonly #recordedFootage: string;

  // HomeKit's recording switch at the last operating-mode change, off until a change reads it on.
  #recordingAllowed = false;

  // Each recording in flight, by its stream.
  readonly #recordings = new Map<number, TierRecording>();

  // The tiers whose refused stream has been told at warn, each until a demand of the tier runs for PROTECT_TIER_REFUSAL_RESET_MS from its first write with no
  // refusal told, which holds a stream the stack refuses at every ask, whichever fragment of the ask it refuses, to one warning in that time at most.
  readonly #refusedTiers = new Set<number>();

  // The served tier, the one HomeKit plays first, and the demand of its stream that has delivered since it started, if one has, which readies the served
  // tier where it is buffered.
  readonly #servedTier: Nullable<CameraVideoTier>;
  #servedDemand: Nullable<TierDemand> = null;

  // Whether the served tier is on demand, which it is exactly where the camera buffers no recorded tier: HAP-NodeJS then starts its stream only for a recording or a
  // view, and the served tier reads ready from the source rather than from its stream.
  readonly #servedOnDemand: boolean;
  #shutDown = false;
  readonly #snapshot: ProtectSnapshot;

  // The cause of the snapshot refusal last told for each reason a request gives, until a snapshot of that reason reaches the snapshot function. The stack refuses one
  // kind of snapshot while the other passes where the Home app turns one kind off, and a pass of one kind leaves the other's refusal told.
  readonly #snapshotRefusals = new Map<CameraSnapshotRefusal["reason"], CameraSnapshotRefusal["cause"]>();

  // The source state last stated to the stack.
  #sourceState: Nullable<CameraSourceState> = null;

  // Each running tier's livestream, which a shutdown releases without waiting on the stack to end its demand.
  readonly #subscriptions = new Set<LivestreamSubscription>();

  // Each talker's own controller, which the talker's end and a shutdown each abort, a shutdown without waiting on the stack to end the talker.
  readonly #talkbacks = new Set<AbortController>();

  // The camera's tiers a viewer is offered, in the stack's rank order, which a view from away is sent, the line telling of it lists, and whose first a snapshot's
  // livestream asks for. A tier HomeKit records alone reaches no viewer.
  readonly #viewedTiers: readonly CameraVideoTier[];

  // The telemetry a recording a hub closed with the reason TIMEOUT kept for its timed-out line, from the end until that line takes it or the next recording starts.
  // The stack raises the timed-out problem beside the end and delivers it on a later microtask, naming the served tier and not the hub's stream.
  #timedOutTelemetry: Nullable<string> = null;

  /* Build the delegate and the camera's controller on the stack. The problems and recorder subscriptions come first, and a problem the controller's construction or
   * configuration raises reaches the camera's log. Each is released when the constructor throws, which the camera answers by deriving again on the single-tier camera
   * stack. The source is stated last, before the controller is configured, which the stack takes.
   */
  constructor(protectCamera: ProtectCameraHost, derived: AdvertisedStreams) {

    this.#hap = protectCamera.api.hap;
    this.#host = protectCamera;
    this.log = protectCamera.log;
    this.#problems = this.#hap.onCameraProblem(protectCamera.accessory.UUID, (problem) => this.#writeProblem(problem));

    const recorderListener = (message: unknown): void => this.#recorderPublished(message);

    diagnosticsChannel.subscribe(TIER_RECORDER_CHANNEL, recorderListener);
    this.#recorder = { [Symbol.dispose]: (): void => void diagnosticsChannel.unsubscribe(TIER_RECORDER_CHANNEL, recorderListener) };

    try {

      const isPackage = isPackageCameraContext(protectCamera.accessory.context);
      // A package camera reads its parent's channels from the record the two share, and buffers its channel where its parent buffers one it records.
      const { sensor, servedTierId } = describeTierSensor({ channels: derived.profiles.map((profile) => profile.channel), hap: this.#hap,
        parentChannels: isPackage ? protectCamera.ufp.channels : null, selection: protectCamera.hints.tierSelection,
        uuid: this.#hap.uuid.generate(isPackage ? packageCameraId(protectCamera.mac) : protectCamera.mac) });

      // The tiers HAP-NodeJS records, each whose use is 'both' or 'record', one of each quality, in the sensor's order.
      const recordedTiers = sensor.tiers.filter(({ use }) => use !== "view");

      /* A camera records every tier its sensor states the use 'both' or 'record' for: each tier marked to record on demand has its stream started at a hub's recording
       * open, and every other is buffered, each recording reaching back the prebuffer HAP-NodeJS defaults to, which the camera states wherever it buffers any recorded
       * tier. The camera's HKSV recording switch, a package camera's its doorbell's, decides whether one is recorded at all: each recording is answered with the
       * camera's signal for that switch, read at each open, which declines a recording while the switch is off and ends the one in flight as it turns off. A sensor
       * that holds no tier is refused by HAP-NodeJS before it reads the recording option.
       */
      const buffers = recordedTiers.some(({ recordOnDemand }) => recordOnDemand !== true);
      const recording: CameraBufferRecordingOptions = { ...(buffers ? { prebuffer: PROTECT_HKSV_PREBUFFER } : {}), sensorUUID: sensor.uuid,
        shouldRecord: (): AbortSignal => protectCamera.hksvRecordingSignal };

      this.#lesserRecordedTiers = new Set(recordedTiers.map(({ id }) => id).filter((id) => id !== servedTierId));
      this.#profiles = new Map(derived.profiles.map((profile) => [ profile.channel.id, profile ]));

      /* The acknowledgment of recording lists the recorded tiers in the order HAP-NodeJS writes a clip's video tracks: the served tier's first, then every other in
       * the sensor's order. Each is told by its channel's size, name and bitrate, led by the film frames where the tier is buffered rather than recorded on demand.
       */
      this.#recordedFootage = recordedTiers.toSorted((a, b) => Number(b.id === servedTierId) - Number(a.id === servedTierId)).flatMap(({ id, recordOnDemand }) => {

        const marker = (recordOnDemand === true) ? "" : (TIMESHIFT_MARKER + " ");
        const profile = this.#profiles.get(id);

        return profile ? [marker + formatResolution(profile.resolution) + " (" + profile.channel.name + ", " + formatBps(profile.channel.bitrate) + ")"] : [];
      }).join(", ");
      this.#servedTier = recordedTiers.find((tier) => tier.id === servedTierId) ?? null;
      this.#servedOnDemand = this.#servedTier?.recordOnDemand === true;
      this.#snapshot = new ProtectSnapshot(protectCamera);
      this.#viewedTiers = sensor.tiers.filter(({ use }) => use !== "record");

      // The snapshot pipeline's FFmpeg options. Crop reads off for a camera on the stack, and none is configured here.
      this.ffmpegOptions = new FfmpegOptions({

        clock: protectCamera.platform.clock,
        codecSupport: protectCamera.platform.codecSupport,
        debug: protectCamera.platform.config.debugAll,
        hardwareDecoding: protectCamera.hints.hardwareDecoding,
        hardwareTranscoding: protectCamera.hints.hardwareTranscoding,
        log: this.log,
        name: (): string => protectCamera.accessoryName
      });

      // The talkback start stands from the hint as the delegate is built, ahead of the controller, which reads it as it is configured to stand the camera's Speaker.
      if(protectCamera.hints.twoWayAudio) {

        this.talkbackStarted = (talker: Talker): TalkbackSink | undefined => this.#talkbackStarted(talker);
      }

      this.controller = new this.#hap.CameraController({

        cameraCapabilities: {

          recording,
          snapshot: async (request: CameraSnapshotRequest): Promise<Buffer> => this.#snapshotFor(request),
          streaming: { delegate: this },
          videoSensors: [sensor]
        },

        // The motion and occupancy sensors the accessory stands. The stack holds their StatusActive and needs the motion sensor, since a hub starts its recordings at
        // motion.
        sensors: {

          motion: protectCamera.accessory.getService(this.#hap.Service.MotionSensor),
          occupancy: protectCamera.accessory.getService(this.#hap.Service.OccupancySensor)
        }
      });
    } catch(error) {

      this.#problems[Symbol.dispose]();
      this.#recorder[Symbol.dispose]();

      throw error;
    }

    this.controller.on("live-view-ended", (view: CameraLiveView) => this.#liveViewEnded(view));
    this.controller.on("live-view-started", (view: CameraLiveView) => this.#liveViewStarted(view));
    this.controller.on("operating-mode-change", (change: OperatingModeChange) => this.#operatingModeChanged(change));
    this.controller.on("recording-ended", (end: CameraRecordingEnd) => this.#recordingEnded(end));
    this.controller.on("recording-started", (start: CameraRecordingStart) => this.#recordingStarted(start));
    this.controller.on("snapshot-refused", (refusal: CameraSnapshotRefusal) => this.#snapshotRefused(refusal));

    this.noteSourceChanged();
  }

  // HomeKit's snapshot entry point and the MQTT snapshot set's, answered and published by the camera's snapshot acquisition.
  public handleSnapshotRequest(request?: SnapshotRequest, callback?: SnapshotRequestCallback): void {

    this.#snapshot.handleRequest(request, callback);
  }

  // Whether HomeKit has recording switched on for the camera: the switches the stack reads, which also follow HomeKit switching the camera off.
  public get isRecordingEnabled(): boolean {

    return this.controller.recordingAllowed;
  }

  // Whether a recording is in flight, which a scheduled controller reboot waits on.
  public get isRecordingTransmitting(): boolean {

    return this.#recordings.size > 0;
  }

  /* The newest keyframe the stack holds for the camera, for a snapshot. One older than the age the standing buffer calls stale is declined as stale, and a snapshot
   * takes another source rather than a frozen image. The keyframe's frame rate is that of the channel matching its size, the tier it came from, and the served tier's
   * where no channel matches.
   */
  public latestKeyframe(): SnapshotSource {

    const keyframe: CameraKeyframe | undefined = this.controller.latestKeyframe();

    if(!keyframe) {

      return { kind: "empty" };
    }

    if(keyframe.age > PROTECT_KEYFRAME_STALE_AGE) {

      return { kind: "stale" };
    }

    const channel = [...this.#profiles.values()].find((profile) => (profile.channel.width === keyframe.width) && (profile.channel.height === keyframe.height))?.channel;

    return { data: keyframe.movie, fps: channel?.fps ?? this.#servedTier?.frameRate ?? 0, kind: "fresh" };
  }

  /* The livestream a snapshot opens when the stack holds no fresh keyframe: the best tier a viewer is offered, a tier HomeKit records alone passed over, which makes
   * this livestream open the picture a viewer of that tier is shown. The newest keyframe a snapshot reads first can come from any running tier, a tier recorded alone
   * among them. The livestream is asked as that tier's stream asks for it, which lets a snapshot share the session of that tier while it runs and lets that tier's
   * own stream share the session a snapshot opened. The request declares no urgency, because the pool recovers a stalled session at the most urgent of its
   * subscribers, and a snapshot must leave the tier's recovery to the tier's own stream.
   */
  public snapshotLivestream(): Nullable<SnapshotLivestream> {

    const best = this.#viewedTiers[0];
    const channelProfile = best ? this.#profiles.get(best.id) : undefined;

    return channelProfile ? { channelProfile, options: { audio: this.#requestedAudio, discardOnDispose: true } } : null;
  }

  /* Restate the camera's source to the stack, from what the camera and its controller read at the call. The source reads the camera's state, its adoption by this
   * controller, its codec and the controller's connection, and the camera calls this at an edge of each: its state edge, the membership reconcile's note, its codec's
   * change and each change of the controller's connection. Every read is one that does not throw for a camera whose record has gone, since a note can arrive inside the
   * controller's connection loop or its membership reconcile. A source that turns away with recording on, for the camera's connection or the controller, pauses the
   * camera's event footage for that cause, which closes as the served tier is next ready. A camera away for its adoption alone pauses none, since the pause speaks
   * of a camera that is offline or a controller out of reach. A pause the controller's absence opened becomes the camera's once the controller is back and the camera
   * still reads offline, because the controller's return does not cover it. The pause latches whether the controller expects the disruption as it opens and again as
   * it becomes the camera's, and one inside an expected disruption, a reboot's settling tail among them, is told at debug. A codec that leaves HEVC is told once, by
   * the parent camera, which speaks for the physical camera.
   *
   * On a camera whose served tier is on demand the source turning available readies the served tier, which resumes paused footage and writes an owed
   * acknowledgment. The edge is read against the state stated before this note, and it is written only once the stack has taken the statement, because a statement
   * the stack refused leaves the camera as it stood there.
   */
  public noteSourceChanged(): void {

    const codec = this.#host.videoCodec;
    const controllerAvailable = this.#host.nvr.isAvailable;
    const previousState = this.#sourceState;
    const state = tierSourceState({ codec, connectionHealthy: this.#host.nvr.client.connection.isHealthy, controllerAvailable,
      recordAvailable: this.#host.recordAvailable, shutDown: this.#shutDown });

    if(this.#codecWasHevc && (codec !== null) && (codec !== "h265") && !isPackageCameraContext(this.#host.accessory.context)) {

      this.log.warn(TIER_LINES.codecLeft + " " + TIER_LINES.codecUnavailable, this.#host.videoCodecName);
    }

    if(codec !== null) {

      this.#codecWasHevc = codec === "h265";
    }

    if((state === "away") && (this.#sourceState !== "away") && !this.#shutDown && (codec === "h265") && (!controllerAvailable || !this.#host.isOnline) &&
      (this.#deferral === null) && this.isRecordingEnabled) {

      this.#deferral = readRecordingPause(this.#host);
      writeRecordingPause({ edge: "paused", log: this.log, pause: this.#deferral });
    }

    if((this.#deferral?.cause === "controller") && (recordingPauseCause(this.#host) === "camera") && !this.#shutDown) {

      this.#deferral = readRecordingPause(this.#host);
      writeRecordingPause({ edge: "paused", log: this.log, pause: this.#deferral });
    }

    this.#sourceState = state;

    // The stack does its own work inside this call, ending views and recordings among it, and a note can arrive inside the controller's connection loop or its
    // membership reconcile, where a throw would end that loop for every device. A fault is said once at error and the note returns, which also lets a shutdown go on
    // to release what the delegate holds.
    try {

      this.controller.updateSourceState(state);
    } catch(error) {

      this.log.error(TIER_LINES.sourceUpdateFailed, formatErrorMessage(error));

      return;
    }

    if(this.#servedOnDemand && (state === "available") && (previousState !== "available")) {

      this.#recordingBecameReady();
    }
  }

  // Take the camera out of service on the stack and let go of what the delegate holds. Safe to call more than once: a repeat finds the delegate shut down already.
  public shutdown(): void {

    if(this.#shutDown) {

      return;
    }

    this.#shutDown = true;
    this.noteSourceChanged();

    // The note can end a recording and raise a problem inside the stack, which is why each subscription is released after it.
    this.#problems[Symbol.dispose]();
    this.#recorder[Symbol.dispose]();

    for(const subscription of this.#subscriptions) {

      void subscription[Symbol.asyncDispose]();
    }

    this.#subscriptions.clear();

    for(const talkback of this.#talkbacks) {

      talkback.abort();
    }

    this.#talkbacks.clear();
  }

  /* A talker started on the camera: its talkback runs under a controller of its own, which the talker's end aborts and drops, through a session of its own. No talker
   * waits on another, and two talking at once may garble, which the delegate leaves to them. A talker the stack starts after the shutdown is declined.
   */
  #talkbackStarted(talker: Talker): TalkbackSink | undefined {

    if(this.#shutDown) {

      return undefined;
    }

    const controller = new AbortController();

    this.#talkbacks.add(controller);

    talker.defer(() => {

      controller.abort();
      this.#talkbacks.delete(controller);
    });

    return startTalkback({ controller, host: this.#host });
  }

  /* Start a tier's stream as the stack asks for it: the livestream of the tier's channel, written to the stack segment by segment as it arrives. A tier whose stream
   * the stack marks as carrying sound, each tier a viewer is offered and the served tier, asks Protect for Opus where the camera has sound, which Protect transcodes
   * from a third-party camera's own sound, and a lesser tier HomeKit records alone asks for no Opus, since the stack reads no sound from its stream and Protect
   * would transcode sound nothing hears. That tier's stream carries the camera's own audio, if any, which the stack ignores. The subscription is registered on the
   * stream, which the stack releases where the demand ends, and the start returns at once while the stack waits on its first keyframe. A livestream that ends in an
   * error fails the tier with its reason, which the stack asks for again, and a give-up of the recovery policy heals the camera as the standing buffer would. A tier
   * with no channel behind it is said at error here, since the stack's own telling of the failed stream is written at debug.
   */
  public tierDemandStarted(stream: TierStream): void {

    const profile = this.#profiles.get(stream.tier.id);

    if(!profile) {

      this.log.error(TIER_LINES.noChannel);
      stream.fail(TIER_LINES.noChannel);

      return;
    }

    const demand: TierDemand = { ended: false, refused: false };
    const tierId = stream.tier.id;
    const subscription = stream.use(this.#host.livestream(profile, { audio: stream.tier.sound ? this.#requestedAudio : undefined, discardOnDispose: true,
      urgency: (): number => this.#urgency(tierId) }));

    this.#demands.set(tierId, demand);
    this.#subscriptions.add(subscription);

    stream.defer(() => {

      demand.ended = true;
      this.#subscriptions.delete(subscription);

      if(this.#demands.get(tierId) === demand) {

        this.#demands.delete(tierId);
      }

      if(this.#servedDemand === demand) {

        this.#servedDemand = null;
      }
    });

    void this.#feed({ demand, served: tierId === this.#servedTier?.id, stream, subscription });
  }

  // Write a tier's livestream to its stream until the demand ends or the livestream does.
  async #feed({ demand, served, stream, subscription }: TierFeed): Promise<void> {

    let delivered = false;
    let firstWriteAt: Nullable<number> = null;

    try {

      for await(const segment of subscription) {

        // A segment can still drain after the stack released the demand, and the stream ignores it, leaving nothing more to write or tell.
        if(demand.ended) {

          continue;
        }

        firstWriteAt ??= this.#host.platform.clock.monotonic();

        if(segment.type === "init") {

          stream.write(segment.data);

          continue;
        }

        // A reconnect opens a new run of times, which the stack hears before the first fragment of it.
        if(segment.discontinuity) {

          stream.discontinuity();
        }

        stream.write(segment.data);

        /* A demand that has run for PROTECT_TIER_REFUSAL_RESET_MS from its first write with no refusal told proves the stack takes the tier's stream, which ends a
         * refusal told for the tier. A segment the stack took proves less: the stack refuses a stream inside the write that carries what it cannot read, at any
         * fragment of an ask, and tells of it on a later microtask, after this check has read the demand unrefused, which is why the proof is the time a demand ran.
         * The time is read on the monotonic clock, which a change of the time of day does not move.
         */
        if(!demand.refused && ((this.#host.platform.clock.monotonic() - firstWriteAt) >= PROTECT_TIER_REFUSAL_RESET_MS)) {

          this.#refusedTiers.delete(stream.tier.id);
        }

        if(!delivered) {

          delivered = true;

          if(served) {

            this.#servedStreamDelivered(demand);
          }
        }
      }
    } catch(error) {

      if(demand.ended) {

        return;
      }

      logLivestreamIterationError({ error, log: this.log, subject: "the livestream" });
      stream.fail(formatErrorMessage(error));
      selfHealLivestream({ error, host: this.#host, log: this.log });
    }
  }

  /* The served tier's stream delivered its first segment, its demand noted as the one that delivered. That delivery readies the served tier where it is buffered, and
   * readies nothing where it is on demand, whose stream runs only for a recording or a view and whose source readies it instead. Every other recorded tier's delivery
   * readies nothing, since HAP-NodeJS decides whether a recording is ready from the served tier alone.
   */
  #servedStreamDelivered(demand: TierDemand): void {

    this.#servedDemand = demand;

    if(!this.#servedOnDemand) {

      this.#recordingBecameReady();
    }
  }

  /* Whether the served tier is ready to record from, which recording turning on is acknowledged against. A buffered served tier is kept running, and it is ready once
   * its stream has delivered since its demand started. A served tier on demand has its stream started only for a recording or a view, and it is ready while the source
   * last stated reads available.
   */
  get #recordingReady(): boolean {

    return this.#servedOnDemand ? (this.#sourceState === "available") : (this.#servedDemand !== null);
  }

  // The served tier became ready: it resumes paused event footage, and it writes the acknowledgment recording turning on owes.
  #recordingBecameReady(): void {

    if(this.#deferral !== null) {

      writeRecordingPause({ edge: "resumed", log: this.log, pause: this.#deferral });
      this.#deferral = null;
    }

    if(this.#recordingAcknowledgmentOwed && this.isRecordingEnabled) {

      this.#acknowledgeRecording();
    }
  }

  // Acknowledge recording, naming the codec and every recorded tier.
  #acknowledgeRecording(): void {

    this.#recordingAcknowledgmentOwed = false;
    this.log.info(TIER_LINES.recordingAcknowledged, this.#host.videoCodecName, this.#recordedFootage);
  }

  /* Read HomeKit's recording switch again at an operating-mode change, hand HomeKit's writes of the status light and night vision to the camera, and have the camera
   * put its own status light and night vision back after a reset or a restore. The camera's set handler refuses a write while the camera is unavailable, and one it
   * lets through is stored by the stack and told here through the change, which the camera commands, putting its own state back where the controller refuses the
   * command or where the status light option is off and the write commands nothing, while a reset and a restore are put back through putOperatingModeBack. The
   * recording switch is read alike at every change, whatever its reason, a reset's and a restore's among them, and ahead of anything that reads the reason. A change
   * that turns recording off writes the line the single-tier camera stack's recording delegate writes and clears Motion Detected, as it does, and one that turns it
   * on acknowledges it at once where the served tier is ready, and owes it otherwise.
   */
  #operatingModeChanged(change: OperatingModeChange): void {

    const allowed = this.controller.recordingAllowed;
    const previous = this.#recordingAllowed;

    this.#recordingAllowed = allowed;

    if(allowed && !previous) {

      if(this.#recordingReady) {

        this.#acknowledgeRecording();
      } else {

        this.#recordingAcknowledgmentOwed = true;
      }
    }

    // Recording turning off also ends paused event footage without its resume line, as the single-tier camera stack's supervisor resets its episode on the same edge:
    // nothing waits to record.
    if(!allowed && previous) {

      this.#deferral = null;
      this.#recordingAcknowledgmentOwed = false;
      this.log.info(DELEGATE_LINES.recordingDisabled);
      this.#host.accessory.getService(this.#hap.Service.MotionSensor)?.updateCharacteristic(this.#hap.Characteristic.MotionDetected, false);
    }

    // The status light and night vision are the camera's own settings, and every other field is the stack's alone.
    if((change.field !== "nightVision") && (change.field !== "operatingModeIndicator")) {

      return;
    }

    switch(change.reason) {

      case "write":

        void this.#host.applyOperatingModeWrite(change.field, change.value);

        break;

      /* A reset or a restore leaves the setting at a value HAP-NodeJS holds, its default or the one it saved, where the camera's own light and night vision are the
       * truth the setting reads, so the camera puts its own back, inside the stack's telling of the change, where its write stands. While the delegate stands, a reset
       * comes from the last pairing of the accessory or of its bridge being removed, or from a saved state HAP-NodeJS cannot read as the controller is configured. A
       * restore puts the saved state back as the controller is configured, or at the bridge's publish where that comes later, landing over the first values the camera
       * wrote. A reset heard after the shutdown, as a controller's removal raises one, puts nothing back on an accessory on its way out.
       */
      case "reset":
      case "restore":

        if(!this.#shutDown) {

          this.#host.putOperatingModeBack(change.field);
        }

        break;

      // A change of reason update is a value written onto the setting rather than by HomeKit, the camera's own push among them, and moves nothing.
      default:

        break;
    }
  }

  // A recording started: the status light lights as the first recording in flight begins, where the plugin's recording indicator is on. Telemetry a timed-out
  // recording kept for a line that never took it is dropped, which keeps it from closing a line of this recording.
  #recordingStarted(start: CameraRecordingStart): void {

    if((this.#recordings.size === 0) && this.#host.hints.hksvRecordingIndicator && !this.#host.statusLed) {

      void this.#host.setStatusLed(true);
    }

    this.#recordings.set(start.streamId, { startedAt: this.#host.platform.clock.now() });
    this.#timedOutTelemetry = null;
  }

  /* A recording ended: the status light darkens as the last recording in flight ends. A recording HomeKit finished with is told by the recorder's own event, which states
   * its length and arrives just ahead of this one, and writes no line here, nor does one ended with the outcome aborted, which the camera's HKSV recording switch ends as
   * it turns off and whose own line tells it, nor one a hub closed with the reason TIMEOUT, which the timed-out problem the stack raises beside this event tells on a
   * later microtask, closing its line on the telemetry this end keeps. One that ended any other way is told at its outcome's level, HomeKit no longer allowing the camera
   * to record at info, the camera going silent at warn and footage the stack could not finish at error, while the source reads available and the controller is running,
   * since a recording an outage or a shutdown ended is the outage's to tell. A recording the stack cancelled while HomeKit's switches still allow the camera to record is
   * told nowhere either: the Home app did not stop it, the camera left service, as it does when Homebridge disconnects its accessories ahead of telling a plugin of its
   * shutdown, and the line that names the Home app would blame the wrong cause. An outcome a later HAP-NodeJS adds is told at error, with the reason the single-tier
   * camera stack gives for an end it does not recognize.
   */
  #recordingEnded(end: CameraRecordingEnd): void {

    const recording = this.#recordings.get(end.streamId);

    this.#recordings.delete(end.streamId);

    if((this.#recordings.size === 0) && this.#host.hints.hksvRecordingIndicator && this.#host.statusLed) {

      void this.#host.setStatusLed(false);
    }

    if((end.outcome === "ended") || (end.outcome === "aborted")) {

      return;
    }

    if(end.reason === HDSProtocolSpecificErrorReason.TIMEOUT) {

      this.#timedOutTelemetry = this.#telemetryTail({ end, recording });

      return;
    }

    if((this.#sourceState !== "available") || (this.#host.nvr.phase !== "running") || ((end.outcome === "cancelled") && this.controller.recordingAllowed)) {

      return;
    }

    const telemetry = this.#telemetryTail({ end, recording });

    switch(end.outcome) {

      case "cancelled":

        this.log.info(DELEGATE_LINES.recordingNotAllowed, telemetry);

        break;

      case "failed":

        this.log.error(TIER_LINES.endedFailed, telemetry);

        break;

      case "gap":

        this.log.warn(DELEGATE_LINES.recordingEndedEarly, TIER_LINES.endedGap, telemetry);

        break;

      default:

        exhaustiveGuard(end.outcome);
        this.log.error(DELEGATE_LINES.recordingEndedEarly, DELEGATE_LINES.recordingEndedUnrecognized, telemetry);

        break;
    }
  }

  // The telemetry an HKSV ended line closes on under the HKSV telemetry option, from a recording's end and its start: the hub's stream, the recording's length to
  // the end and the media segments it sent. With the option off, the line closes on nothing.
  #telemetryTail({ end, recording }: { end: CameraRecordingEnd; recording: TierRecording | undefined }): string {

    if(!this.#host.hasFeature("Debug.Video.HKSV.Telemetry")) {

      return "";
    }

    const elapsed = recording ? (this.#host.platform.clock.now() - recording.startedAt) : 0;

    return " (stream: " + end.streamId.toString() + ", duration: " + (elapsed / 1000).toFixed(3) + "s, segments: " + end.segments.toString() + ")";
  }

  /* A message on HAP-NodeJS's recorder channel: the end of a recording of this camera that HomeKit finished with is told under the HKSV log option, while the camera's
   * recording switch, a package camera's its doorbell's, is on, with the length the recorder states. Every camera on the stack shares the channel, and the reader
   * answers a length for this camera's event alone. HAP-NodeJS calls a subscriber inside its own work, where a throw is an uncaught exception that ends the bridge,
   * which is why the whole read runs inside one try and a fault, from any message a publisher puts on the channel, is written at debug. The listener calls nothing of
   * the controller, as HAP-NodeJS asks of a subscriber.
   */
  #recorderPublished(message: unknown): void {

    try {

      const seconds = recordingEndedSeconds({ accessoryUUID: this.#host.accessory.UUID, message });

      if((seconds === undefined) || !this.#host.hints.logHksv || this.#host.hksvRecordingSignal.aborted) {

        return;
      }

      const { time, unit } = recordingLength(seconds);

      this.log.info(DELEGATE_LINES.recordingTransmitted, time, unit);
    } catch(error) {

      this.log.debug("Unable to read a message from HAP-NodeJS's recorder: %s.", formatErrorMessage(error));
    }
  }

  // A live view started: tell it as the single-tier camera stack's delegate tells a session's start, and light the package camera's flashlight where it is dark.
  #liveViewStarted(view: CameraLiveView): void {

    if(!this.#hasAudio) {

      this.log.info(DELEGATE_LINES.audioDisabled);
    }

    if(view.where === "home") {

      const profile = this.#profiles.get(view.tierId);

      this.#homeViews.set(view.tierId, (this.#homeViews.get(view.tierId) ?? 0) + 1);
      this.log.info(TIER_LINES.streamingHome, profile?.name ?? "", this.#host.videoCodecName, formatBps(profile?.channel.bitrate ?? 0));
    } else {

      // A view from away is sent every tier a viewer is offered and chooses among them on the viewer's side, which the stack never hears of...the line names each tier
      // the view is sent.
      const sent = this.#viewedTiers.map((tier) => {

        const profile = this.#profiles.get(tier.id);

        return (profile?.name ?? "") + ", " + formatBps(profile?.channel.bitrate ?? 0);
      }).join("; ");

      this.#awayViews++;
      this.log.info(TIER_LINES.streamingAway, this.#host.videoCodecName, sent);
    }

    if(lightPackageFlashlight(this.#host)) {

      this.#flashlitViews.add(view.sessionIdentifier);
    }
  }

  // A live view ended: tell it, and darken the package camera's flashlight where this view lit it.
  #liveViewEnded(view: CameraLiveView): void {

    if(view.where === "home") {

      const views = (this.#homeViews.get(view.tierId) ?? 1) - 1;

      if(views > 0) {

        this.#homeViews.set(view.tierId, views);
      } else {

        this.#homeViews.delete(view.tierId);
      }
    } else {

      this.#awayViews = Math.max(this.#awayViews - 1, 0);
    }

    this.log.info(DELEGATE_LINES.streamingStopped);

    if(this.#flashlitViews.delete(view.sessionIdentifier)) {

      this.#host.driveFlashlight(false);
    }
  }

  // Whether the camera has sound for the tier streams that carry it: the camera has a microphone and audio is on for it, and a third-party camera has Protect sending
  // its audio as well. Without it, a tier's stream carries no Opus track, which the stack reads as a tier without sound.
  get #hasAudio(): boolean {

    const { featureFlags, isThirdPartyCamera, thirdPartyCameraInfo } = this.#host.ufp;

    return featureFlags.hasMic && this.#host.hasFeature("Audio") && (!isThirdPartyCamera || (thirdPartyCameraInfo.enableRtspAudio !== false));
  }

  // The audio codec the livestream of a tier whose stream carries sound asks Protect for, which a snapshot's livestream asks alike, sharing a viewed tier's pooled
  // session, every viewed tier carrying sound: Opus wherever the camera has sound, which Protect transcodes from a third-party camera's own sound.
  get #requestedAudio(): LivestreamAudioCodec | undefined {

    return this.#hasAudio ? "opus" : undefined;
  }

  /* A tier's livestream urgency: the active tolerance while a view or a recording uses the tier, a view from away using every running tier a viewer is offered and a
   * recording the served tier, and the idle one otherwise. A tier HomeKit records alone is sent no view, and every other recorded tier stays idle through a
   * recording, which eases off a strained controller rather than reconnecting that tier at once: HAP-NodeJS decides a recording from the served tier alone and
   * HomeKit plays the served tier first, while a stall of any other recorded tier degrades that tier's own track of the clip alone.
   */
  #urgency(tierId: number): number {

    const awayViewed = (this.#awayViews > 0) && this.#viewedTiers.some(({ id }) => id === tierId);
    const inUse = awayViewed || this.#homeViews.has(tierId) || ((tierId === this.#servedTier?.id) && (this.#recordings.size > 0));

    return inUse ? PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS : PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS;
  }

  /* The snapshot function the stack calls, through the camera's snapshot acquisition, which publishes what it takes to MQTT. A request that reaches it ends the
   * refusal told for its reason, and the next refusal of that reason is told again. With no source to answer, it rejects with the error the problems subscriber writes
   * at debug, since the acquisition has said what a user needs already.
   */
  async #snapshotFor(request: CameraSnapshotRequest): Promise<Buffer> {

    this.#snapshotRefusals.delete(request.reason);

    const image = await this.#snapshot.acquireAndPublish({ height: request.height, reason: request.reason, width: request.width });

    if(!image) {

      throw new TierSnapshotUnavailableError();
    }

    return image;
  }

  /* A snapshot the stack refused before calling the snapshot function, told by its cause once for the request's reason and again only when that cause changes,
   * whatever level it was written at. An invalid size is a fault and warns. Every other cause follows the user's own Home app settings or a camera already told as
   * unavailable and is told at info, the camera's unavailability at debug while the controller is out of reach or expects a disruption, since the controller tells
   * those once for every camera. A cause this build does not know is written nowhere, since a refusal carries no sentence of HAP-NodeJS's to fall back on.
   */
  #snapshotRefused(refusal: CameraSnapshotRefusal): void {

    if(this.#snapshotRefusals.get(refusal.reason) === refusal.cause) {

      return;
    }

    this.#snapshotRefusals.set(refusal.reason, refusal.cause);

    switch(refusal.cause) {

      case "not-allowed":

        this.log.info(TIER_LINES.snapshotRefused, TIER_LINES.snapshotNotAllowed);

        break;

      case "out-of-service":

        if((recordingPauseCause(this.#host) === "controller") || this.#host.nvr.isDisruptionExpected) {

          this.log.debug(TIER_LINES.snapshotRefused, TIER_LINES.snapshotOutOfService);

          break;
        }

        this.log.info(TIER_LINES.snapshotRefused, TIER_LINES.snapshotOutOfService);

        break;

      case "size-refused":

        this.log.warn(TIER_LINES.snapshotRefused, TIER_LINES.snapshotSizeRefused);

        break;

      case "switched-off":

        this.log.info(TIER_LINES.snapshotRefused, TIER_LINES.snapshotSwitchedOff);

        break;

      default:

        exhaustiveGuard(refusal.cause);

        break;
    }
  }

  /* Write a problem the stack raised for the camera to the camera's log, by its kind. HAP-NodeJS promises a problem's kind and its fields and never its sentence's
   * wording, which is a developer's account naming tiers and sensors. Each kind a user should read is therefore told in HBUP's own sentence, with HAP-NodeJS's
   * sentence after it at debug for diagnosis: most kinds at the problem's level, and a failed stream and a recording problem by their cause, at the level the owner's
   * wording gives each cause. A tier's outage is written at debug alone, because HBUP's livestream lines and the HKSV ended-early line already tell it, as is a
   * snapshot that had no source, for the reason the snapshot function gives, and a trimmed buffer or a stream fault of a recorded tier other than the served one,
   * which degrades that tier's own track of each clip alone. A segment past the cap is told at its level whatever its tier, since Apple's service refuses a segment
   * that large and the refusal ends the whole clip, the served tier's track with it. HAP-NodeJS only ever adds kinds and causes, which is why a kind this build
   * does not know, and a recording problem's cause it does not know, is written in HAP-NodeJS's own sentence at its level.
   */
  #writeProblem(problem: CameraProblem): void {

    const { level, sentence } = problem;

    switch(problem.kind) {

      case "tier-failed":
      case "tier-resumed":
      case "tier-stalled":

        this.log.debug("%s", sentence);

        break;

      case "buffer-trimmed":

        this.#writeFootageProblem(problem, TIER_LINES.problemBufferTrimmed);

        break;

      case "library-failure":

        this.#writeTranslatedProblem(problem, withError(TIER_LINES.problemLibraryFailure, problem.error));

        break;

      case "plugin-failure":

        if(problem.error instanceof TierSnapshotUnavailableError) {

          this.log.debug("%s", sentence);

          break;
        }

        this.#writeTranslatedProblem(problem, withError(TIER_LINES.problemPluginFailure, problem.error));

        break;

      case "recording-declined":

        this.#writeRecordingDeclined(problem);

        break;

      case "recording-timed-out":

        this.#writeRecordingTimedOut(problem);

        break;

      case "segment-over-cap":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemSegmentOverCap);

        break;

      case "storage-failed":

        this.#writeTranslatedProblem(problem, withError(TIER_LINES.problemStorageFailed, problem.error));

        break;

      case "store-full":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemStoreFull);

        break;

      case "stream-failed":

        this.#writeStreamFailed(problem);

        break;

      case "stream-fault":

        this.#writeFootageProblem(problem, TIER_LINES.problemStreamFault);

        break;

      case "upload-failed":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemUploadFailed);

        break;

      case "upload-refused":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemUploadRefused);

        break;

      case "value-refused":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemValueRefused);

        break;

      case "view-failed":

        this.#writeTranslatedProblem(problem, TIER_LINES.problemViewFailed);

        break;

      default:

        this.#writeAtProblemLevel(level, sentence);

        break;
    }
  }

  /* A problem of a tier's own footage that names its tier: its buffer trimmed or a fault in its stream. On a recorded tier other than the served one it is written
   * at debug alone, in HAP-NodeJS's sentence: HAP-NodeJS uploads that tier as a video track of each clip after the served tier's and decides readiness and declines
   * from the served tier alone, HomeKit plays the served tier first, and the problem degrades that tier's own track alone. On any other tier it is written in HBUP's
   * words at its level. A segment past the cap, a refused stream, a failure of the plugin's code or HAP-NodeJS's, and a failed view are told at their own level on
   * every tier: Apple's service refuses a segment past the cap, which ends the whole clip, a refusal ends a view whose stopped line cannot tell its cause, a code
   * fault would leave the tier silently unrecorded, and a failed view's stopped line cannot tell it failed, while a view from away that never started writes no line
   * at all.
   */
  #writeFootageProblem(problem: Extract<CameraProblem, { tierId: number }>, line: string): void {

    if(this.#lesserRecordedTiers.has(problem.tierId)) {

      this.log.debug("%s", problem.sentence);

      return;
    }

    this.#writeTranslatedProblem(problem, line);
  }

  // A recording the stack declined, its buffer not ready to serve it, told at warn by why the footage could not be provided, with no telemetry to close on.
  #writeRecordingDeclined(problem: Extract<CameraProblem, { kind: "recording-declined" }>): void {

    switch(problem.cause) {

      case "buffer-filling":

        this.#writeProblemAt(problem, "warn", TIER_LINES.problemFootageUnavailable, TIER_LINES.footageNotReady, "");

        break;

      case "undecodable-keyframe":

        this.#writeProblemAt(problem, "warn", TIER_LINES.problemFootageUnavailable, TIER_LINES.footageUndecodable, "");

        break;

      default:

        exhaustiveGuard(problem.cause);
        this.#writeAtProblemLevel(problem.level, problem.sentence);

        break;
    }
  }

  /* A recording a hub closed as it stopped waiting, told at warn by what the recording had not sent, and one that had sent a media segment, which names no cause, at
   * info in the line the single-tier camera stack writes for a recording HomeKit timed out. Each line closes on the telemetry the recording's end kept in the camera's
   * one slot for it, which the problem takes and which is empty with the telemetry option off, and a problem with no end before it finds none and closes on nothing.
   * Every line here is written at debug while the source reads away or the controller is not running, as the ended-early lines are silent then, since the outage is
   * what a user needs to read.
   */
  #writeRecordingTimedOut(problem: Extract<CameraProblem, { kind: "recording-timed-out" }>): void {

    const quiet = (this.#sourceState !== "available") || (this.#host.nvr.phase !== "running");
    const telemetry = this.#timedOutTelemetry ?? "";

    this.#timedOutTelemetry = null;

    switch(problem.cause) {

      case "no-keyframe":

        this.#writeProblemAt(problem, quiet ? "debug" : "warn", TIER_LINES.problemFootageUnavailable, TIER_LINES.footageUndecodableInTime, telemetry);

        break;

      case "no-picture":

        this.#writeProblemAt(problem, quiet ? "debug" : "warn", TIER_LINES.problemFootageUnavailable, TIER_LINES.footageNoVideoInTime, telemetry);

        break;

      case "no-segment":

        this.#writeProblemAt(problem, quiet ? "debug" : "warn", TIER_LINES.problemFootageUnavailable, TIER_LINES.footageNotReadyInTime, telemetry);

        break;

      case undefined:

        this.#writeProblemAt(problem, quiet ? "debug" : "info", DELEGATE_LINES.recordingEndedEarly, DELEGATE_LINES.recordingTimedOut, telemetry);

        break;

      default:

        exhaustiveGuard(problem.cause);

        if(quiet) {

          this.log.debug("%s", problem.sentence + telemetry);

          break;
        }

        this.#writeAtProblemLevel(problem.level, problem.sentence + telemetry);

        break;
    }
  }

  /* A failed stream is written at debug alone, because HBUP's livestream lines, the HKSV ended-early line and each viewer's stopped line already tell it, except a
   * stream the stack refused, whose cause none of those lines can see. A refusal warns once for its tier, and the tier's next refusal is written at debug until a
   * demand of the tier has run for PROTECT_TIER_REFUSAL_RESET_MS from its first write with no refusal told. A stream the stack refuses sooner than that in every ask
   * therefore warns once, whichever fragment of the ask the refusal lands on.
   */
  #writeStreamFailed(problem: Extract<CameraProblem, { kind: "stream-failed" }>): void {

    if(problem.cause !== "refused") {

      this.log.debug("%s", problem.sentence);

      return;
    }

    const demand = this.#demands.get(problem.tierId);

    if(demand) {

      demand.refused = true;
    }

    if(this.#refusedTiers.has(problem.tierId)) {

      this.log.debug("%s", problem.sentence);

      return;
    }

    this.#refusedTiers.add(problem.tierId);
    this.#writeProblemAt(problem, "warn", TIER_LINES.problemStreamRefused);
  }

  // Write a problem in HBUP's sentence at the level the owner's wording gives its cause, and HAP-NodeJS's own sentence after it at debug.
  #writeProblemAt(problem: CameraProblem, level: "debug" | "info" | "warn", message: string, ...parameters: string[]): void {

    this.log[level](message, ...parameters);
    this.log.debug("%s", problem.sentence);
  }

  // Write a problem in HBUP's sentence at the problem's level, and HAP-NodeJS's own sentence after it at debug.
  #writeTranslatedProblem(problem: CameraProblem, line: string): void {

    this.#writeAtProblemLevel(problem.level, line);
    this.log.debug("%s", problem.sentence);
  }

  // Write a line at a problem's level. The line goes in as a parameter, since an error's message can carry a percent sign the logger would read as a directive.
  #writeAtProblemLevel(level: CameraProblem["level"], line: string): void {

    if(level === "error") {

      this.log.error("%s", line);

      return;
    }

    this.log.warn("%s", line);
  }
}
