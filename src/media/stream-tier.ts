/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier.ts: the streaming delegate of a camera on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * HAP-NodeJS's multi-tier camera stack owns every live view and every HomeKit Secure Video recording of a camera that stands on it: it asks for each tier's stream as
 * a viewer or a recording first needs it, paces that stream to every consumer, keeps the camera buffer recordings are cut from, and builds each recording itself. What
 * it asks of the plugin is the stream, written as the camera sends it, and this delegate writes each tier's livestream from unifi-protect straight into the stack, with
 * no FFmpeg between them. FFmpeg serves snapshots alone, through the same snapshot acquisition every camera uses.
 *
 * The stack tells of each view, recording and switch change through its controller's events rather than calling a handler of the plugin's. The delegate reads those
 * events to write the lines the single-tier camera stack's delegate writes, drive the recording status light and the package camera's flashlight, and hand HomeKit's
 * status light and night vision writes to the camera. The line telling of a recording HomeKit finished with is written from the event HAP-NodeJS's recorder
 * publishes on its diagnostics channel as the recording ends, which states the recording's length. The delegate states the camera's source to the stack at every edge
 * the camera hands it, and the stack takes the camera out of service, and every stream and recording with it, while that source is away.
 *
 * Talkback goes to the camera through unifi-protect's own Opus talkback, with no FFmpeg either: each talker the stack starts is handed a sink of its own, behind which
 * a talkback session of its own runs until the talker's end (stream-tier-talkback.ts). The stack stands the camera's Speaker exactly where the delegate carries
 * talkbackStarted, and a delegate built for a camera without a speaker, or with two-way audio off, carries none.
 */
import type { CameraController, HAP, SnapshotRequest, SnapshotRequestCallback } from "homebridge";
import type { CameraKeyframe, CameraLiveView, CameraProblem, CameraRecordingEnd, CameraRecordingOutcome, CameraRecordingStart, CameraSnapshotRequest,
  CameraSourceState, CameraVideoTier, MultiTierStreamingDelegate, OperatingModeChange, TalkbackSink, Talker, TierStream } from "@homebridge/hap-nodejs";
import type { ControllerIdentity, StreamingDelegate } from "./stream-delegate.ts";
import { DELEGATE_LINES, lightPackageFlashlight, recordingLength } from "./stream-delegate.ts";
import { FfmpegOptions, formatBps, formatErrorMessage } from "homebridge-plugin-utils";
import type { HomebridgePluginLogging, Nullable } from "homebridge-plugin-utils";
import { PROTECT_HKSV_PREBUFFER, PROTECT_KEYFRAME_STALE_AGE, PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS, PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS } from "../settings.ts";
import { TIER_RECORDER_CHANNEL, describeTierSensor, recordingEndedSeconds, tierSourceState } from "./stream-tier-policy.ts";
import { isPackageCameraContext, packageCameraId } from "../types.ts";
import { logLivestreamIterationError, selfHealLivestream } from "./livestream.ts";
import type { AdvertisedStreams } from "../devices/cameras/camera.ts";
import type { ChannelProfile } from "./resolution.ts";
import type { LivestreamSubscription } from "./livestream.ts";
import type { ProtectCameraHost } from "./camera-host.ts";
import { ProtectSnapshot } from "./snapshot.ts";
import type { SnapshotSource } from "./timeshift.ts";
import diagnosticsChannel from "node:diagnostics_channel";
import { formatResolution } from "./resolution.ts";
import { startTalkback } from "./stream-tier-talkback.ts";

/* The sentences only this delegate writes, each the owner's wording. The codec sentences are written together as one warning, and the reasons close the line a
 * recording that ended early writes for the outcomes the stack names `gap` and `failed`.
 */
export const TIER_LINES = {

  // The camera's codec left HEVC, which takes it out of service until the codec returns or HBUP restarts.
  codecLeft: "The camera's video codec is now %s, which the modern iOS 27 HomeKit camera support cannot stream.",
  codecUnavailable: "The camera is unavailable in HomeKit until its codec returns to HEVC or HBUP restarts.",

  // The reasons a recording ended before HomeKit finished with it.
  endedFailed: "the recording could not be completed.",
  endedGap: "the camera stopped sending video.",

  // The stack threw as the camera's source was stated to it, naming the error.
  sourceUpdateFailed: "Unable to update the camera's state in HomeKit: %s.",

  // A live view starting from away, naming the codec label and every tier the view is sent, each by its channel's name and bitrate.
  streamingAway: "Streaming remotely [%s]: %s.",

  // A live view starting at home, naming the tier's channel, the codec label and the channel's bitrate.
  streamingHome: "Streaming %s [%s], %s."
} as const;

// The reason the ended-early line names for each outcome other than a recording HomeKit finished with. A recording HomeKit stopped allowing takes the sentence the
// single-tier camera stack's delegate writes for it.
const ENDED_EARLY_REASONS: Readonly<Record<Exclude<CameraRecordingOutcome, "ended">, string>> = {

  cancelled: DELEGATE_LINES.recordingNotAllowed,
  failed: TIER_LINES.endedFailed,
  gap: TIER_LINES.endedGap
};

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

// One tier's demand, from the stack's start to the release of what the start registered, which marks it ended.
interface TierDemand {

  ended: boolean;
}

// What one tier's feed writes: the demand it serves, whether its tier is the recorded one, the stream it writes to and the livestream it reads.
interface TierFeed {

  demand: TierDemand;
  recorded: boolean;
  stream: TierStream;
  subscription: LivestreamSubscription;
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

  // The views at home on each tier and the views from away, which every running tier serves. Together with the recordings, they set each tier's urgency.
  #awayViews = 0;

  // Whether the camera's record named HEVC at the last note, which lets the codec leaving HEVC be told once, at its edge.
  #codecWasHevc = true;

  // The deferral episode the recording deferral line opened, and the level it was written at, which its close is written at too.
  #deferral: "expected" | "none" | "organic" = "none";

  // The tiers whose stream the delegate failed after telling the failure in its own words, each until the stack's warning of that same failure arrives or the tier is
  // next asked for. That warning repeats what the camera's log already says, and it is written at debug. A tier is marked only after logLivestreamIterationError has
  // told its failure, which that function does at info or above for every failure...a failure it told at debug would leave nothing in the log once the warning went
  // there too.
  readonly #failedTiers = new Set<number>();

  // The views a live view lit the package camera's flashlight for, by their session: the view that lit it is the one that darkens it.
  readonly #flashlitViews = new Set<string>();
  readonly #hap: HAP;
  readonly #homeViews = new Map<number, number>();
  readonly #host: ProtectCameraHost;

  // The subscription to the camera's problems on the stack's channel, which the stack prints itself where nothing subscribes.
  readonly #problems: Disposable;

  // The subscription to HAP-NodeJS's recorder channel, which every camera on the stack shares, for the event that tells of a recording HomeKit finished with.
  readonly #recorder: Disposable;

  // Each of the camera's channel profiles, by its channel's identifier, which is also the identifier of the tier each offered channel streams.
  readonly #profiles: ReadonlyMap<number, ChannelProfile>;

  // Whether the acknowledgment of recording is owed, from recording turning on until the recorded tier's stream delivers or recording turns off again.
  #recordingAcknowledgmentOwed = false;

  // HomeKit's recording switch at the last operating-mode change, off until a change reads it on.
  #recordingAllowed = false;

  // The recorded tier, and the demand of its stream that has delivered since it started, if one has.
  readonly #recordedTier: Nullable<CameraVideoTier>;
  #recordedDemand: Nullable<TierDemand> = null;

  // Each recording in flight, by its stream, with the moment it started and the tier it records.
  readonly #recordings = new Map<number, { startedAt: number; tierId: number }>();
  #shutDown = false;
  readonly #snapshot: ProtectSnapshot;

  // The source state last stated to the stack.
  #sourceState: Nullable<CameraSourceState> = null;

  // Each running tier's livestream, which a shutdown releases without waiting on the stack to end its demand.
  readonly #subscriptions = new Set<LivestreamSubscription>();

  // Each talker's own controller, which the talker's end and a shutdown each abort, a shutdown without waiting on the stack to end the talker.
  readonly #talkbacks = new Set<AbortController>();

  // The camera's tiers in the stack's rank order, which the line a view from away writes lists.
  readonly #tiers: readonly CameraVideoTier[];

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
      const sensor = describeTierSensor({ channels: derived.profiles.map((profile) => profile.channel), hap: this.#hap, isPackage,
        selection: protectCamera.hints.tierSelection, uuid: this.#hap.uuid.generate(isPackage ? packageCameraId(protectCamera.mac) : protectCamera.mac) });

      this.#profiles = new Map(derived.profiles.map((profile) => [ profile.channel.id, profile ]));
      this.#recordedTier = sensor.tiers.find((tier) => tier.recorded) ?? null;
      this.#snapshot = new ProtectSnapshot(protectCamera);
      this.#tiers = sensor.tiers;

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

          // A recording reaches back the prebuffer HAP-NodeJS defaults to, and HomeKit's recording switch for the camera decides whether one is recorded at all.
          recording: { prebuffer: PROTECT_HKSV_PREBUFFER, shouldRecord: (): boolean => !protectCamera.accessory.context.hksvRecordingDisabled },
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
   * takes another source rather than a frozen image. The keyframe's frame rate is that of the channel matching its size, the tier it came from.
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

    return { data: keyframe.movie, fps: channel?.fps ?? this.#recordedTier?.frameRate ?? 0, kind: "fresh" };
  }

  /* Restate the camera's source to the stack, from what the camera and its controller read at the call. The source reads the camera's state, its adoption by this
   * controller, its codec and the controller's connection, and the camera calls this at an edge of each: its state edge, the membership reconcile's note, its codec's
   * change and each change of the controller's connection. Every read is one that does not throw for a camera whose record has gone, since a note can arrive inside the
   * controller's connection loop or its membership reconcile. A source that turns away with recording on, for the camera's connection or the controller, opens the
   * recording deferral, which the recorded tier's stream closes as it next delivers. A camera away for its adoption alone opens none, since the deferral's line speaks
   * of a camera that is offline. A codec that leaves HEVC is told once, by the parent camera, which speaks for the physical camera.
   */
  public noteSourceChanged(): void {

    const codec = this.#host.videoCodec;
    const controllerAvailable = this.#host.nvr.isAvailable;
    const state = tierSourceState({ codec, connectionHealthy: this.#host.nvr.client.connection.isHealthy, controllerAvailable,
      recordAvailable: this.#host.recordAvailable, shutDown: this.#shutDown });

    if(this.#codecWasHevc && (codec !== null) && (codec !== "h265") && !isPackageCameraContext(this.#host.accessory.context)) {

      this.log.warn(TIER_LINES.codecLeft + " " + TIER_LINES.codecUnavailable, this.#host.videoCodecName);
    }

    if(codec !== null) {

      this.#codecWasHevc = codec === "h265";
    }

    if((state === "away") && (this.#sourceState !== "away") && !this.#shutDown && (codec === "h265") && (!controllerAvailable || !this.#host.isOnline) &&
      (this.#deferral === "none") && this.isRecordingEnabled) {

      this.#deferral = this.#host.nvr.isDisruptionExpected ? "expected" : "organic";
      this.#writeAtDeferralLevel(DELEGATE_LINES.recordingDeferred);
    }

    this.#sourceState = state;

    // The stack does its own work inside this call, ending views and recordings among it, and a note can arrive inside the controller's connection loop or its
    // membership reconcile, where a throw would end that loop for every device. A fault is said once at error and the note returns, which also lets a shutdown go on
    // to release what the delegate holds.
    try {

      this.controller.updateSourceState(state);
    } catch(error) {

      this.log.error(TIER_LINES.sourceUpdateFailed, formatErrorMessage(error));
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

  /* Start a tier's stream as the stack asks for it: the livestream of the tier's channel, with Opus audio where the camera has a microphone and audio is on, written to
   * the stack segment by segment as it arrives. The subscription is registered on the stream, which the stack releases where the demand ends, and the start returns
   * at once while the stack waits on its first keyframe. A livestream that ends in an error fails the tier with its reason, which the stack asks for again, and a give-up
   * of the recovery policy heals the camera as the standing buffer would.
   */
  public tierDemandStarted(stream: TierStream): void {

    const profile = this.#profiles.get(stream.tier.id);

    if(!profile) {

      stream.fail("The camera has no channel for this tier.");

      return;
    }

    const demand: TierDemand = { ended: false };
    const tierId = stream.tier.id;

    // A warning that never came for this tier's last failure is owed no longer, and the next one for the tier is the stack's own to tell.
    this.#failedTiers.delete(tierId);

    const subscription = stream.use(this.#host.livestream(profile, { audio: this.#hasAudio ? "opus" : undefined, discardOnDispose: true,
      urgency: (): number => this.#urgency(tierId) }));

    this.#subscriptions.add(subscription);

    stream.defer(() => {

      demand.ended = true;
      this.#subscriptions.delete(subscription);

      if(this.#recordedDemand === demand) {

        this.#recordedDemand = null;
      }
    });

    void this.#feed({ demand, recorded: stream.tier.recorded, stream, subscription });
  }

  // Write a tier's livestream to its stream until the demand ends or the livestream does.
  async #feed({ demand, recorded, stream, subscription }: TierFeed): Promise<void> {

    let delivered = false;

    try {

      for await(const segment of subscription) {

        // A segment can still drain after the stack released the demand, and the stream ignores it, leaving nothing more to write or tell.
        if(demand.ended) {

          continue;
        }

        if(segment.type === "init") {

          stream.write(segment.data);

          continue;
        }

        // A reconnect opens a new run of times, which the stack hears before the first fragment of it.
        if(segment.discontinuity) {

          stream.discontinuity();
        }

        stream.write(segment.data);

        if(recorded && !delivered) {

          delivered = true;
          this.#recordedStreamDelivered(demand);
        }
      }
    } catch(error) {

      if(demand.ended) {

        return;
      }

      logLivestreamIterationError({ consumer: "Camera livestream", error, log: this.log });
      this.#failedTiers.add(stream.tier.id);
      stream.fail(formatErrorMessage(error));
      selfHealLivestream({ error, host: this.#host, log: this.log });
    }
  }

  // The recorded tier's stream delivered its first segment: it closes a recording deferral, and it writes the acknowledgment recording turning on owes.
  #recordedStreamDelivered(demand: TierDemand): void {

    this.#recordedDemand = demand;

    if(this.#deferral !== "none") {

      this.#writeAtDeferralLevel(DELEGATE_LINES.recordingResumed);
      this.#deferral = "none";
    }

    if(this.#recordingAcknowledgmentOwed && this.isRecordingEnabled) {

      this.#acknowledgeRecording();
    }
  }

  // Acknowledge recording, naming the recorded tier's channel, the codec, and the size and bitrate the stack records at. The stack encodes nothing, and no hardware
  // marker leads the line.
  #acknowledgeRecording(): void {

    this.#recordingAcknowledgmentOwed = false;

    if(!this.#recordedTier) {

      return;
    }

    this.log.info(DELEGATE_LINES.recordingAcknowledged, "", this.#profiles.get(this.#recordedTier.id)?.name ?? "", this.#host.videoCodecName,
      formatResolution([ this.#recordedTier.width, this.#recordedTier.height, this.#recordedTier.frameRate ]), formatBps(this.#recordedTier.bitrate * 1000));
  }

  /* Read HomeKit's recording switch again at an operating-mode change, hand HomeKit's writes of the status light and night vision to the camera, and have the camera
   * put its own status light and night vision back after a reset or a restore. The camera's set handler refuses a write while the camera is unavailable, and one it
   * lets through is stored by the stack and told here through the change, which the camera commands, putting its own state back where the controller refuses the
   * command, while a reset and a restore are put back through putOperatingModeBack. The recording switch is read alike at every change, whatever its reason, a
   * reset's and a restore's among them, and ahead of anything that reads the reason. A change that turns recording off writes the line the single-tier camera stack's
   * recording delegate writes and clears Motion Detected, as it does, and one that turns it on acknowledges it at once where the recorded tier's stream has already
   * delivered, and owes it otherwise.
   */
  #operatingModeChanged(change: OperatingModeChange): void {

    const allowed = this.controller.recordingAllowed;
    const previous = this.#recordingAllowed;

    this.#recordingAllowed = allowed;

    if(allowed && !previous) {

      if(this.#recordedDemand) {

        this.#acknowledgeRecording();
      } else {

        this.#recordingAcknowledgmentOwed = true;
      }
    }

    // Recording turning off also closes a deferral episode without its line, as the single-tier camera stack's supervisor resets its episode on the same edge: nothing
    // waits to record.
    if(!allowed && previous) {

      this.#deferral = "none";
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

  // A recording started: the status light lights as the first recording in flight begins, where the plugin's recording indicator is on.
  #recordingStarted(start: CameraRecordingStart): void {

    if((this.#recordings.size === 0) && this.#host.hints.hksvRecordingIndicator && !this.#host.statusLed) {

      void this.#host.setStatusLed(true);
    }

    this.#recordings.set(start.streamId, { startedAt: this.#host.platform.clock.now(), tierId: start.tierId });
  }

  /* A recording ended: the status light darkens as the last recording in flight ends. A recording HomeKit finished with is told by the recorder's own event, which
   * states its length and arrives just ahead of this one, and writes no line here. One that ended any other way is told as an error, with its reason, while the
   * source reads available and the controller is running, since a recording an outage or a shutdown ended is the outage's to tell. A recording the stack cancelled
   * while HomeKit's switches still allow the camera to record is told nowhere either: the Home app did not stop it, the camera left service, as it does when Homebridge
   * disconnects its accessories ahead of telling a plugin of its shutdown, and the line that names the Home app would blame the wrong cause.
   */
  #recordingEnded(end: CameraRecordingEnd): void {

    const recording = this.#recordings.get(end.streamId);

    this.#recordings.delete(end.streamId);

    if((this.#recordings.size === 0) && this.#host.hints.hksvRecordingIndicator && this.#host.statusLed) {

      void this.#host.setStatusLed(false);
    }

    if(end.outcome === "ended") {

      return;
    }

    if((this.#sourceState !== "available") || (this.#host.nvr.phase !== "running") || ((end.outcome === "cancelled") && this.controller.recordingAllowed)) {

      return;
    }

    const elapsed = recording ? (this.#host.platform.clock.now() - recording.startedAt) : 0;
    const telemetry = this.#host.hasFeature("Debug.Video.HKSV.Telemetry") ? " (stream: " + end.streamId.toString() + ", duration: " + (elapsed / 1000).toFixed(3) +
      "s, segments: " + end.segments.toString() + ")" : "";

    this.log.error(DELEGATE_LINES.recordingEndedEarly, ENDED_EARLY_REASONS[end.outcome], telemetry);
  }

  /* A message on HAP-NodeJS's recorder channel: the end of a recording of this camera that HomeKit finished with is told under the HKSV log option, while the camera's
   * recording switch is on, with the length the recorder states. Every camera on the stack shares the channel, and the reader answers a length for this camera's
   * event alone. HAP-NodeJS calls a subscriber inside its own work, where a throw is an uncaught exception that ends the bridge, which is why the whole read runs
   * inside one try and a fault, from any message a publisher puts on the channel, is written at debug. The listener calls nothing of the controller, as HAP-NodeJS
   * asks of a subscriber.
   */
  #recorderPublished(message: unknown): void {

    try {

      const seconds = recordingEndedSeconds({ accessoryUUID: this.#host.accessory.UUID, message });

      if((seconds === undefined) || !this.#host.hints.logHksv || this.#host.accessory.context.hksvRecordingDisabled) {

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

      // A view from away is sent every tier and chooses among them on the viewer's side, which the stack never hears of...the line names each tier the view is sent.
      const sent = this.#tiers.map((tier) => {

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

  // Whether the tier streams carry sound: the camera has a microphone and audio is on for it. Without it, a tier's stream carries no Opus track, which the stack reads as
  // a tier without sound.
  get #hasAudio(): boolean {

    return this.#host.ufp.featureFlags.hasMic && this.#host.hasFeature("Audio");
  }

  // A tier's livestream urgency: the active tolerance while a view or a recording uses the tier, a view from away using every running tier, and the idle one otherwise.
  #urgency(tierId: number): number {

    const inUse = (this.#awayViews > 0) || this.#homeViews.has(tierId) || [...this.#recordings.values()].some((recording) => recording.tierId === tierId);

    return inUse ? PROTECT_LIVESTREAM_ACTIVE_TOLERANCE_MS : PROTECT_LIVESTREAM_IDLE_TOLERANCE_MS;
  }

  // The snapshot function the stack calls, through the camera's snapshot acquisition, which publishes what it takes to MQTT. With no source to answer, it rejects with
  // the error the problems subscriber writes at debug, since the acquisition has said what a user needs already.
  async #snapshotFor(request: CameraSnapshotRequest): Promise<Buffer> {

    const image = await this.#snapshot.acquireAndPublish({ height: request.height, reason: request.reason, width: request.width });

    if(!image) {

      throw new TierSnapshotUnavailableError();
    }

    return image;
  }

  // Write a problem the stack raised for the camera to the camera's log at the problem's level. A snapshot that had no source is written at debug, for the reason the
  // snapshot function gives, as is the stack's warning of a stream the delegate failed itself, whose failure the camera's log already tells in the plugin's own words.
  #writeProblem(problem: CameraProblem): void {

    if((problem.kind === "plugin-failure") && (problem.error instanceof TierSnapshotUnavailableError)) {

      this.log.debug("%s", problem.sentence);

      return;
    }

    if((problem.kind === "stream-failed") && this.#failedTiers.delete(problem.tierId)) {

      this.log.debug("%s", problem.sentence);

      return;
    }

    if(problem.level === "error") {

      this.log.error("%s", problem.sentence);

      return;
    }

    this.log.warn("%s", problem.sentence);
  }

  // Write a line of the recording deferral at the level its episode opened at: debug for a disruption the controller expected, and warn otherwise.
  #writeAtDeferralLevel(line: string): void {

    if(this.#deferral === "expected") {

      this.log.debug(line);

      return;
    }

    this.log.warn(line);
  }
}
