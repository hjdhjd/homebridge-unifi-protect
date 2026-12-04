/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * snapshot.ts: UniFi Protect HomeKit snapshot class.
 */
import type { Clock, FfmpegEnding, FfmpegEndingVerdict, FfmpegOptions, HomebridgePluginLogging, Nullable } from "homebridge-plugin-utils";
import type { SnapshotRequest, SnapshotRequestCallback } from "homebridge";
import { composeSignals, formatErrorMessage, guardedDispatch, mqttTopic, runWithAbort, startsWithKeyframe } from "homebridge-plugin-utils";
import type { ProtectCameraHost } from "./camera-host.ts";
import type { SnapshotLivestream } from "./stream-delegate.ts";
import type { SnapshotOptions } from "unifi-protect";
import { isPackageCameraContext } from "../types.ts";
import { mqttTopics } from "../mqtt.ts";

// Maximum age of a snapshot in seconds.
const PROTECT_SNAPSHOT_CACHE_MAXAGE = 90;

// Timeout for snapshot acquisition, in milliseconds. HomeKit enforces a 5000ms hard limit on snapshot requests. We budget 10ms of overhead for the response to
// reach HomeKit after our code produces the snapshot.
const PROTECT_SNAPSHOT_TIMEOUT = 4990;

// How long, in milliseconds from the start of an acquisition, a livestream snapshot attempt runs alone before the controller-API attempt is started beside it. A
// livestream that starts cold opens on a keyframe and answers well inside this window, so the controller sees no API request on the healthy path. One that joins a
// stream already running waits for a fragment of it that starts with a keyframe, which can take a keyframe interval or longer, and the API attempt then still has
// the rest of the budget to answer in.
const PROTECT_SNAPSHOT_HEDGE_DELAY = 2500;

// The time, in milliseconds, always held back from the end of the acquisition budget for ending the losing livestream attempt, whether it started its stream cold or
// joined one already running: one still reading releases its subscription as its abort lands, and one already decoding its keyframe has its FFmpeg killed and
// reaped. The hedge's cleanup waits for that attempt to settle before the image it settled on leaves, so a cutoff on the budget's end itself would let that teardown
// run past HomeKit's limit and lose an image already in hand.
const PROTECT_SNAPSHOT_REAPING_RESERVE = 250;

// How long, in milliseconds, a controller-API image in hand waits for a still-running livestream attempt's higher-quality image. The wait is short so snapshots stay
// responsive, yet long enough for a nearly finished livestream attempt to still answer, and the cutoff ends it sooner when the cutoff comes first.
const PROTECT_SNAPSHOT_HELD_IMAGE_WAIT = 1000;

// The time, in milliseconds, held back from the end of the acquisition budget for the crop pass a controller-API image needs, held back only when cropping is enabled
// and on top of the reaping reserve, so the crop still finishes inside HomeKit's limit. With cropping off the image needs no crop pass, so only the reaping reserve is
// held back.
const PROTECT_SNAPSHOT_CROP_ALLOWANCE = 1000;

// The tag for each source a snapshot can be answered from. The hedge reports its winner under the same tags, and the debug line names each source by its label.
type SnapshotSourceTag = "api" | "cache" | "keyframe" | "livestream";

// The tags of the sources the hedge races, drawn from the tags above, so the hedge's attempts and its winner carry the tag every other answer does.
type HedgedSourceTag = Extract<SnapshotSourceTag, "api" | "livestream">;

// The label of each source the snapshot path names itself. The newest keyframe is named by the delegate that holds it, which knows what it comes from.
const SNAPSHOT_SOURCE_LABELS: Readonly<Record<Exclude<SnapshotSourceTag, "keyframe">, string>> = {

  api: "Protect controller",
  cache: "cached snapshot",
  livestream: "livestream"
};

// The newest keyframe's image, with the label of what the keyframe came from. The label is the delegate's that held the keyframe, read as it hands the keyframe over,
// since a rebuild can leave the camera on another delegate, or none, by the time FFmpeg has made the keyframe an image.
interface KeyframeAnswer {

  image: Buffer;
  readonly label: string;
  readonly source: "keyframe";
}

// The image of any other source, tagged with that source, which the snapshot path names itself.
interface SourceAnswer {

  image: Buffer;
  readonly source: Exclude<SnapshotSourceTag, "keyframe">;
}

// A snapshot image and the source that answered with it.
type SnapshotAnswer = KeyframeAnswer | SourceAnswer;

// A source's image as an answer tagged with that source, or null when the source had no image to give.
function answerFrom(source: SourceAnswer["source"], image: Nullable<Buffer>): Nullable<SourceAnswer> {

  return image ? { image, source } : null;
}

/**
 * The quiet answer to a failed FFmpeg process, handed as onFailed to a one-shot pipeline whose non-zero exit is routine rather than exceptional: it logs one debug
 * line in place of HBPU's error report of the command and its stderr, which would otherwise fill the log on every routine failure. A snapshot source is such a
 * pipeline: the keyframe and livestream sources are tried in turn, so a miss simply falls through to the next source. The timeshift supervisor's hardware decoder
 * check is too: it reads only whether FFmpeg reports the decoder's refusal, which HBPU records whatever the exit. The separate crop pipeline keeps HBPU's report,
 * since a crop failure is genuinely noteworthy.
 *
 * @param log - The logger the debug line is written to, the camera's own.
 *
 * @returns The onFailed callback, answering "handled" so HBPU logs nothing more for the failure.
 */
export function quietOnFailed(log: HomebridgePluginLogging): (ending: FfmpegEnding) => FfmpegEndingVerdict {

  return (): FfmpegEndingVerdict => {

    log.debug("An FFmpeg pipeline whose failure is routine exited without completing, and its caller carries on without its output.");

    return "handled";
  };
}

// Camera snapshot class for Protect.
export class ProtectSnapshot {

  private _cachedSnapshot: Nullable<{ image: Buffer; time: number }>;
  private _snapshotInFlight: Nullable<Promise<Nullable<Buffer>>>;
  // The platform's clock, which stamps each cached snapshot and ages it against the cache's maximum age.
  private readonly clock: Clock;
  public readonly log: HomebridgePluginLogging;
  public readonly protectCamera: ProtectCameraHost;

  // Create an instance of the Protect snapshot handler.
  constructor(protectCamera: ProtectCameraHost) {

    this.clock = protectCamera.platform.clock;
    this.log = protectCamera.log;
    this.protectCamera = protectCamera;
    this._cachedSnapshot = null;
    this._snapshotInFlight = null;
  }

  // Return a snapshot for use by HomeKit. Concurrent requests for the same camera are coalesced into a single acquisition to avoid duplicate FFmpeg pipelines and
  // livestreams.
  public async getSnapshot(request?: SnapshotRequest): Promise<Nullable<Buffer>> {

    // If we aren't connected, we're done. Reachability is the single honest fact here: it composes the controller's connection health with this camera's online state, so
    // a pre-bootstrap or throttled controller already reads as unreachable (its connection is not healthy).
    if(!this.protectCamera.isReachable) {

      return null;
    }

    // If there's already a snapshot acquisition in flight for this camera, share its result rather than spawning a duplicate pipeline. This commonly occurs with
    // multi-hub setups or when HomeKit and MQTT request snapshots simultaneously.
    if(this._snapshotInFlight) {

      return this._snapshotInFlight;
    }

    // Create the acquisition promise and store it for coalescing. The finally block clears the reference once the promise settles, so subsequent requests after this
    // one completes will trigger a fresh acquisition.
    this._snapshotInFlight = this.acquireSnapshot(request);

    try {

      return await this._snapshotInFlight;
    } finally {

      this._snapshotInFlight = null;
    }
  }

  // Acquire a snapshot from each source in priority order, hedging a slow livestream attempt with the Protect API, applying crop if needed, and falling back to the
  // cache on timeout.
  private async acquireSnapshot(request?: SnapshotRequest): Promise<Nullable<Buffer>> {

    // See if we have an image cached that we can use, if needed.
    const cachedSnapshot = this.cachedSnapshot;

    // The FFmpeg options a controller image's crop pass runs over, read from the delegate before the acquisition first waits on anything. A rebuild can leave the camera
    // on another delegate, or none, by the time the controller answers, and a crop pass that read the delegate then would be skipped, with the image served and cached
    // uncropped.
    const cropOptions = this.protectCamera.stream?.ffmpegOptions;

    // We request the snapshot to prioritize performance and quality of the image. The reason for this is that the Protect API constrains the quality level of snapshot
    // images and doesn't always produce them reliably. Fortunately, we have a few options. We retrieve snapshots by trying to use the following sources, in order:
    //
    // - Newest keyframe    the delegate holds one from the stream it runs, which spares querying the Protect controller and gives us the highest quality image.
    // - Livestream         opens a short livestream through the Protect controller's livestream API, the one the delegate names, and releases it once it delivers a
    //                      keyframe, which gives us a high quality image from the camera's own stream.
    // - Protect API        requests a snapshot from the Protect controller. This is an error-prone task for the Protect controller and produces lower quality images.
    //                      It starts the moment the livestream declines, or beside a still-running livestream attempt once the hedge delay has passed since the
    //                      acquisition began. While the livestream and the API run together, the first image wins, except that an API image waits briefly for the
    //                      livestream's, never past the grace cutoff near the deadline.
    // - Cached snapshot    returns the last snapshot we have taken, assuming it isn't too old.
    //
    // The exception to this is package cameras - we try the Protect API before the livestream there because the lower frame rate of the camera causes a lengthier
    // response time.
    //
    // We run the whole acquisition under an abort signal so the timeout below actually cancels in-flight work - the controller snapshot request and every FFmpeg pipeline
    // receive the same signal and tear down the moment the deadline lapses, rather than leaking until they complete on their own.
    //
    // The image travels with the tag of the source that answered, which decides whether it still needs the crop pass, and the debug line below names that source, a
    // keyframe's by the label its answer carries.
    const answer = await runWithAbort(async (signal): Promise<Nullable<SnapshotAnswer>> => {

      // The budget's start, which the hedge delay and the grace cutoff are measured from, so the time the keyframe source spends counts against each.
      const startedAt = this.clock.now();

      let snapAttempt: Nullable<SnapshotAnswer> = await this.snapFromKeyframe(request, signal);

      // No snapshot yet, let's try again.
      if(!snapAttempt) {

        // We treat package cameras uniquely - the Protect API is tried before the livestream because the lower frame rate of package cameras causes a lengthier
        // livestream response.
        if(isPackageCameraContext(this.protectCamera.accessory.context)) {

          snapAttempt = answerFrom("api", await this.snapFromController({ height: request?.height, packageCamera: true, signal, width: request?.width }));
          snapAttempt ??= answerFrom("livestream", await this.snapFromLivestream(request, signal));
        } else {

          snapAttempt = await hedgeSnapshotAttempts({

            api: (attemptSignal) => this.snapFromController({ height: request?.height, signal: attemptSignal, width: request?.width }),
            clock: this.clock,
            cutoffAt: snapshotCutoff({ cropping: this.protectCamera.hints.crop, startedAt }),
            livestream: (attemptSignal) => this.snapFromLivestream(request, attemptSignal),
            signal,
            startedAt
          });
        }
      }

      if(!snapAttempt) {

        return null;
      }

      // Snapshots from the Protect API need a standalone crop pass since they bypass the FFmpeg pipeline, where crop is applied as part of the filter chain.
      if((snapAttempt.source === "api") && this.protectCamera.hints.crop && cropOptions) {

        snapAttempt.image = await this.cropSnapshot(snapAttempt.image, cropOptions, signal) ?? snapAttempt.image;
      }

      // Cache the image before returning it.
      this._cachedSnapshot = { image: snapAttempt.image, time: this.clock.now() };

      return snapAttempt;
    }, { clock: this.clock, timeout: PROTECT_SNAPSHOT_TIMEOUT });

    // Occasional snapshot failures will happen. The controller isn't always able to generate them if one is already inflight or if it's too soon after the last one.
    if(!answer) {

      if(cachedSnapshot) {

        this.log.warn("Unable to retrieve a snapshot: using the most recent cached snapshot instead.");
        this.logAnswer(request, SNAPSHOT_SOURCE_LABELS.cache);

        return cachedSnapshot;
      }

      this.log.error("Unable to retrieve a snapshot.");

      return null;
    }

    this.logAnswer(request, (answer.source === "keyframe") ? answer.label : SNAPSHOT_SOURCE_LABELS[answer.source]);

    return answer.image;
  }

  // Note at debug the size a snapshot request asked for, or that it named none, and the label of the source that answered it.
  private logAnswer(request: SnapshotRequest | undefined, label: string): void {

    this.log.debug("Snapshot request for %s answered from the %s.", request ? request.width.toString() + "x" + request.height.toString() : "any size", label);
  }

  /* HomeKit's snapshot entry point, and the MQTT snapshot set's. HomeKit invokes a delegate's handler without awaiting the returned value, so the async work is routed
   * through guardedDispatch: a fault never floats as an unhandled rejection, and when HomeKit supplied a callback it is answered exactly once (a fault before the
   * answer is delivered to HomeKit through the callback itself). The callback is optional here - an internal MQTT-only snapshot omits it - so we take the callback
   * overload when it is present and the callback-less overload when it is not.
   */
  public handleRequest(request?: SnapshotRequest, callback?: SnapshotRequestCallback): void {

    if(callback) {

      guardedDispatch({ callback, handler: (answer) => this.answerRequest(request, answer), label: "snapshot request", log: this.log });

      return;
    }

    guardedDispatch({ handler: () => this.answerRequest(request), label: "snapshot request", log: this.log });
  }

  // Acquire a snapshot and publish it to MQTT, for a caller that answers HomeKit itself with what this returns. It answers null when no source has an image to give.
  public async acquireAndPublish(request?: SnapshotRequest): Promise<Nullable<Buffer>> {

    const snapshot = await this.getSnapshot(request);

    if(snapshot) {

      this.publish(snapshot);
    }

    return snapshot;
  }

  // Acquire a snapshot, answer the supplied callback (when HomeKit provided one) with the image or a retrieval failure, then publish the snapshot to MQTT.
  private async answerRequest(request?: SnapshotRequest, answer?: SnapshotRequestCallback): Promise<void> {

    const snapshot = await this.getSnapshot(request);

    // No snapshot was returned - we're done here.
    if(!snapshot) {

      answer?.(new Error(this.protectCamera.accessoryName + ": Unable to retrieve a snapshot"));

      return;
    }

    // Return the image to HomeKit.
    answer?.(undefined, snapshot);

    this.publish(snapshot);
  }

  // Publish a snapshot as a data URL to MQTT, if configured. Every snapshot we take is published, whether HomeKit or MQTT asked for it.
  private publish(snapshot: Buffer): void {

    this.protectCamera.nvr.mqtt?.publishGuarded(mqttTopic(this.protectCamera.mac, mqttTopics.snapshot.topic), "data:image/jpeg;base64," + snapshot.toString("base64"));
  }

  // Snapshots using the delegate's newest keyframe as the source, answered with the label of what the keyframe came from.
  private async snapFromKeyframe(request: SnapshotRequest | undefined, signal: AbortSignal): Promise<Nullable<KeyframeAnswer>> {

    const stream = this.protectCamera.stream;

    // If we aren't generating high resolution snapshots, we're done.
    if(!stream || !this.protectCamera.hints.highResSnapshots) {

      return null;
    }

    // Ask the delegate for its newest keyframe, a freshness-aware answer, then serve ONLY fresh content. A stale or empty answer declines here so acquisition falls
    // through to the livestream and API sources and caches nothing from it - a stalled stream must never serve, and then cache, a frozen image. There is no reconcile
    // kick on a decline: the supervisor's identity-keyed already-running check makes a same-lens kick a no-op, and recovering a stalled subscription is the pool's
    // media watchdog's job. The label of what the keyframe came from is read from the same delegate in the same turn, and it travels with the answer past the FFmpeg run.
    const source = stream.latestKeyframe();
    const label = stream.keyframeSource;

    if(source.kind !== "fresh") {

      // A stale keyframe is worth a debug line, naming what it comes from; an empty answer declines silently, since there is no staleness to claim.
      if(source.kind === "stale") {

        this.log.debug("The " + label + " is stale; using another snapshot source for this request.");
      }

      return null;
    }

    const image = await this.snapFromFfmpeg({ data: source.data, fps: source.fps, request, signal });

    return image ? { image, label, source: "keyframe" } : null;
  }

  /* Snapshots using a short livestream as the source: the one the delegate names for a snapshot, opened for this attempt alone and released once it delivers a
   * fragment that starts with a keyframe, before FFmpeg turns that fragment into an image. The attempt's signal is the livestream's own, so its abort releases the
   * subscription wherever the read stands - establishing, waiting between fragments or reading - and wakes a read waiting on a stream that never delivers. A stream
   * that joins one already running reads past the fragments ahead of its next keyframe, and one that reaches none before the attempt ends leaves the controller's
   * snapshot to answer. The attempt answers null on every failure, a stream that ends in an error included, with at most one debug line: a stream it joined is
   * recovered, healed and narrated by that stream's owner, never by a snapshot that held it for a moment.
   */
  private async snapFromLivestream(request: SnapshotRequest | undefined, signal: AbortSignal): Promise<Nullable<Buffer>> {

    const stream = this.protectCamera.stream;

    // If we aren't generating high resolution snapshots, we're done.
    if(!stream || !this.protectCamera.hints.highResSnapshots) {

      return null;
    }

    // A stale keyframe means the camera's stream is running but has stopped delivering, and a snapshot's livestream would join that same stalled session. Declining
    // here leaves the controller's snapshot to answer at once, rather than after the hedge delay.
    if(stream.latestKeyframe().kind === "stale") {

      return null;
    }

    const livestream = stream.snapshotLivestream();

    if(!livestream) {

      return null;
    }

    try {

      const data = await this.readKeyframe(livestream, signal);

      return data ? await this.snapFromFfmpeg({ data, fps: livestream.channelProfile.channel.fps, request, signal }) : null;
    } catch(error) {

      this.log.debug("Unable to take a snapshot from the livestream: %s.", formatErrorMessage(error));

      return null;
    }
  }

  // Read a snapshot's livestream until it delivers a fragment that starts with a keyframe, answering the stream's init and that fragment as one fMP4, or null when the
  // stream ends first. The subscription lives for this read alone, and leaving it by any path - the answer, the stream's end or a throw - releases it.
  private async readKeyframe(livestream: SnapshotLivestream, signal: AbortSignal): Promise<Nullable<Buffer>> {

    await using subscription = this.protectCamera.livestream(livestream.channelProfile, { ...livestream.options, signal });

    let init: Nullable<Buffer> = null;

    for await(const segment of subscription) {

      // A reconnect delivers a fresh init ahead of its media, and a fragment decodes only against the init its own run of the stream began with.
      if(segment.type === "init") {

        init = segment.data;

        continue;
      }

      if(init && startsWithKeyframe(segment.data)) {

        return Buffer.concat([ init, segment.data ]);
      }
    }

    return null;
  }

  // Snapshots using the Protect controller's snapshot command as the source. This is the unifi-protect library's camera projection snapshot, exposed through the
  // camera's narrow public interface. Unlike the FFmpeg-based sources, the controller command throws on failure rather than returning null - a non-2xx response, or a
  // ProtectUnsupportedError when a package snapshot is requested on a camera without a package sensor. We translate that throw into a null so the multi-source
  // acquisition falls through to the next source exactly as it always has, and so a snapshot failure never escapes acquireSnapshot.
  private async snapFromController(opts: SnapshotOptions): Promise<Nullable<Buffer>> {

    try {

      return await this.protectCamera.snapshotFromController(opts);
    } catch {

      return null;
    }
  }

  // Generate a snapshot using FFmpeg from a minimal fMP4, an init and a fragment that starts with a keyframe, which every FFmpeg source hands over: the newest
  // keyframe's, or the one a snapshot's livestream delivered.
  private async snapFromFfmpeg(options: { data: Buffer; fps: number; request?: SnapshotRequest; signal: AbortSignal }): Promise<Nullable<Buffer>> {

    const { data, fps, request, signal } = options;

    if(!this.protectCamera.stream) {

      return null;
    }

    // The JPEG encode runs on the CPU, so we describe a software-encoded pipeline and the decoder hands its frames over in system memory for the crop and scale filters.
    const decoderOptions = this.protectCamera.stream.ffmpegOptions.videoDecoder({ hardwareTranscoding: false, inputCodec: this.protectCamera.ufp.videoCodec });

    // Options we use to generate an image based on our MP4 input are:
    //
    // -hide_banner         Suppress printing the startup banner in FFmpeg.
    // -nostats             Suppress printing progress reports while encoding in FFmpeg.
    // -fflags flags        Set the format flags to generate a presentation timestamp if it's missing and discard any corrupt packets rather than exit.
    // -max_delay 500000    Set an upper limit on how much time FFmpeg can take in demuxing packets.
    // -flags low_delay     Tell FFmpeg to optimize for low delay / realtime decoding.
    // -skip_frame          Only decode and process I-frames to ensure we always get a complete image when taking a snapshot.
    // -r fps               Set the input frame rate for the video stream.
    // -probesize number    How many bytes should be analyzed for stream information, the whole input.
    // -f mp4               Specify that our input will be an MP4 file.
    // -i pipe:0            Read input from standard input.
    // -fps_mode vfr        Ensure we deal with any variable frame rates that might occur.
    // -frames:v 1          Extract a single video frame for the output.
    // -q:v 2               Set the quality output of the JPEG output.
    const commandLineOptions = [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt+genpts",
      ...decoderOptions,
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-skip_frame", "nointra",
      "-r", fps.toString(),
      "-probesize", data.length.toString(),
      "-f", "mp4",
      "-i", "pipe:0",
      "-fps_mode", "vfr",
      "-frames:v", "1",
      "-q:v", "2"
    ];

    // Crop the frame as configured and fit it inside the requested size, each when it applies. snapshotFilterArgs states why the crop leads and the fit rule.
    commandLineOptions.push(...snapshotFilterArgs({ cropping: this.protectCamera.hints.crop, ffmpegOptions: this.protectCamera.stream.ffmpegOptions, request }));

    // -f image2pipe        Specifies the output format to use a pipe, since we are outputting to stdout and want to consume the data directly.
    // -c:v mjpeg           Specify the MJPEG encoder to get a JPEG file.
    // pipe:1               Output the snapshot to standard output.
    commandLineOptions.push(

      "-f", "image2pipe",
      "-c:v", "mjpeg",
      "pipe:1"
    );

    // Enable verbose logging, if we're debugging.
    if(this.protectCamera.hasFeature("Debug.Video.Snapshot")) {

      commandLineOptions.unshift("-loglevel", "level+verbose");
    }

    // Run FFmpeg once through the platform's exec process factory. The composed signal ties this pipeline's lifetime to the acquisition deadline, so a timeout kills
    // the child rather than leaving it running. The fMP4 is fed as canned stdin.
    const ffmpeg = this.protectCamera.platform.execProcessFactory.create(this.protectCamera.stream.ffmpegOptions, { args: commandLineOptions,
      onFailed: quietOnFailed(this.log), signal, stdin: data });

    // Retrieve the snapshot. The result accessor rejects only when the child never spawned (e.g., a missing FFmpeg binary), which we treat as this source failing so the
    // acquisition falls through to the next source rather than letting the error escape.
    let ffmpegResult;

    try {

      ffmpegResult = await ffmpeg.result();
    } catch {

      return null;
    }

    // We're done. If we produced an empty image, we couldn't utilize the output.
    if(ffmpegResult.exitCode === 0) {

      return ffmpegResult.stdout.length ? ffmpegResult.stdout : null;
    }

    return null;
  }

  // Image snapshot crop handler for Protect API snapshots. The input is a JPEG image, so we use minimal FFmpeg options - the hardware video decoder flags and stream
  // analysis options used in snapFromFfmpeg are unnecessary here since FFmpeg natively decodes JPEG without hardware assistance. The FFmpeg options are the ones the
  // acquisition read as it began, and the crop reads no delegate itself, since the camera may be on another delegate, or none, by the time the image arrives.
  private async cropSnapshot(snapshot: Buffer, ffmpegOptions: FfmpegOptions, signal: AbortSignal): Promise<Nullable<Buffer>> {

    // Crop the snapshot using FFmpeg with the crop filter, run once through the platform's exec process factory. The JPEG to crop is fed as canned stdin, and the
    // composed signal ties this pipeline to the acquisition deadline. Options we use are:
    //
    // -hide_banner         Suppress printing the startup banner in FFmpeg.
    // -nostats             Suppress printing progress reports while encoding in FFmpeg.
    // -i pipe:0            Read input from standard input.
    // -filter:v            Pass the crop filter options to FFmpeg.
    // -f image2pipe        Specifies the output format to use a pipe, since we are outputting to stdout and want to consume the data directly.
    // -c:v mjpeg           Specify the MJPEG encoder to get a JPEG file.
    // pipe:1               Output the cropped snapshot to standard output.
    const ffmpeg = this.protectCamera.platform.execProcessFactory.create(ffmpegOptions, { args: [

      "-hide_banner",
      "-nostats",
      "-i", "pipe:0",
      "-filter:v", ffmpegOptions.cropFilter,
      "-f", "image2pipe",
      "-c:v", "mjpeg",
      "pipe:1"
    ], signal, stdin: snapshot });

    // Retrieve the cropped snapshot. The result accessor rejects only when the child never spawned, which we treat as a crop failure.
    let ffmpegResult;

    try {

      ffmpegResult = await ffmpeg.result();
    } catch {

      this.log.error("Unable to crop snapshot.");

      return null;
    }

    // Crop succeeded, we're done.
    if(ffmpegResult.exitCode === 0) {

      return ffmpegResult.stdout;
    }

    // Something went wrong.
    this.log.error("Unable to crop snapshot.");

    return null;
  }

  // Retrieve a cached snapshot, if available.
  private get cachedSnapshot(): Nullable<Buffer> {

    // If we have an image within the cache max-age (90 seconds, PROTECT_SNAPSHOT_CACHE_MAXAGE), we can use it. Otherwise, we're done.
    if(!this._cachedSnapshot || ((this.clock.now() - this._cachedSnapshot.time) > (PROTECT_SNAPSHOT_CACHE_MAXAGE * 1000))) {

      this._cachedSnapshot = null;

      return null;
    }

    return this._cachedSnapshot.image;
  }
}

/**
 * One snapshot source's attempt, run under the signal that ends it. It answers with an image, or with null when the source declines, fails, or its signal aborts.
 */
export type SnapshotAttempt = (signal: AbortSignal) => Promise<Nullable<Buffer>>;

/**
 * The image a hedged acquisition settled on and the source it came from. A controller-API image still needs its crop pass, which the livestream source applies in
 * its own FFmpeg pipeline.
 */
export interface HedgedSnapshot {

  image: Buffer;
  readonly source: HedgedSourceTag;
}

// An attempt's answer, tagged by the source that gave it, which is what the hedge races against the instants it arms on the clock.
interface AttemptAnswer {

  readonly image: Nullable<Buffer>;
  readonly kind: HedgedSourceTag;
}

/**
 * The clock time past which the hedge hands back a held controller-API image without waiting further for the livestream: the acquisition budget less the reaping
 * reserve, and less the crop allowance too when cropping is enabled, because a controller-API image then still has its crop pass to run. An image the hedge
 * settles on by this time leaves inside HomeKit's limit, with the losing attempt reaped and any crop pass run.
 *
 * @param options           - Cutoff inputs.
 * @param options.cropping  - Whether the camera's snapshots are cropped, so a controller-API image needs a crop pass after the hedge.
 * @param options.startedAt - The clock time the acquisition's budget started.
 *
 * @returns The cutoff, on the same clock as the budget's start.
 */
export function snapshotCutoff({ cropping, startedAt }: { cropping: boolean; startedAt: number }): number {

  return startedAt + PROTECT_SNAPSHOT_TIMEOUT - PROTECT_SNAPSHOT_REAPING_RESERVE - (cropping ? PROTECT_SNAPSHOT_CROP_ALLOWANCE : 0);
}

/**
 * The video filter arguments an FFmpeg snapshot runs with: the configured crop when cropping is on, then the fit to the requested size when the request names one,
 * joined into one -filter:v chain, or nothing when neither applies. The crop leads because its coordinates are relative to the frame's own width and height, so it
 * cuts the configured region from the full source frame, and the fit after it sizes that region by its own shape. The fit is the rule a transcoded live view or
 * recording scales by: the image keeps its aspect ratio, fits inside the requested width and height, and is never enlarged past its source, so a request of another
 * shape is answered with an image smaller than the request on one side. Pure over its options, so the chain a snapshot spawns with is testable without spawning one.
 *
 * @param options               - Filter inputs.
 * @param options.cropping      - Whether the camera's snapshots are cropped.
 * @param options.ffmpegOptions - The camera's FFmpeg options, which build the crop and fit filters.
 * @param options.request       - The size HomeKit requested, when it named one.
 *
 * @returns The -filter:v pair, or an empty list when no filter applies.
 */
export function snapshotFilterArgs({ cropping, ffmpegOptions, request }: { cropping: boolean; ffmpegOptions: Pick<FfmpegOptions, "cropFilter" | "fitFilter">;
  request?: SnapshotRequest; }): string[] {

  const filters = [ ...(cropping ? [ffmpegOptions.cropFilter] : []), ...(request ? [ffmpegOptions.fitFilter(request)] : []) ];

  return filters.length ? [ "-filter:v", filters.join(",") ] : [];
}

/**
 * Run a livestream snapshot attempt with a delayed controller-API attempt hedged beside it, and answer with the best image the acquisition budget allows.
 *
 * The livestream starts at once and runs alone until the hedge delay has passed, measured from the acquisition's start rather than from the livestream's, so the
 * time the keyframe source already spent counts. If the livestream is still running then, the controller-API attempt starts beside it, and the livestream declining
 * before that point starts the API attempt at once instead. The first image to arrive wins, with one preference for the livestream's higher-quality image: an API
 * image that arrives while the livestream is still running is held for at most the held-image wait, measured from the moment it arrived, and never past the cutoff
 * the caller computes with snapshotCutoff. The livestream answering with an image while the API image is held replaces it, and the livestream failing hands it
 * back at once.
 *
 * Each attempt runs under its own AbortController composed with the acquisition's signal, and every path out of this function aborts each attempt and waits for every
 * one it started to settle, so the loser never outlives the call. That is required, not incidental: runWithAbort releases the acquisition's deadline the moment its
 * function returns, so an attempt left running here would run on with nothing bounding it. The acquisition signal's own abort reaches each attempt through the
 * composition. The hedge's state - each attempt's controller, the timers, which source won - lives in this call and ends with it.
 *
 * @param options            - Hedge inputs.
 * @param options.api        - The controller-API attempt.
 * @param options.clock      - The clock the hedge point, the held-image wait and the cutoff are armed on.
 * @param options.cutoffAt   - The clock time past which a held controller-API image is handed back without waiting further for the livestream, as snapshotCutoff
 *                             computes it.
 * @param options.livestream - The livestream attempt.
 * @param options.signal     - The acquisition's signal, whose abort ends every attempt.
 * @param options.startedAt  - The clock time the acquisition's budget started, which the hedge delay is measured from.
 *
 * @returns The winning image and its source, or null when neither attempt produced one.
 */
export async function hedgeSnapshotAttempts(options: { api: SnapshotAttempt; clock: Clock; cutoffAt: number; livestream: SnapshotAttempt; signal: AbortSignal;
  startedAt: number; }): Promise<Nullable<HedgedSnapshot>> {

  const { api, clock, cutoffAt, livestream, signal, startedAt } = options;
  const apiController = new AbortController();
  const livestreamController = new AbortController();
  const timers: Disposable[] = [];

  // Answer when the clock reaches an instant. An instant already behind us answers on the clock's next turn.
  const reach = (instant: number): Promise<{ kind: "clock" }> => {

    const { promise, resolve } = Promise.withResolvers<{ kind: "clock" }>();

    timers.push(clock.schedule(() => resolve({ kind: "clock" }), Math.max(0, instant - clock.now())));

    return promise;
  };

  // An attempt's answer as the hedge's result: the image with its source, or nothing.
  const winner = (answer: AttemptAnswer): Nullable<HedgedSnapshot> => answer.image ? { image: answer.image, source: answer.kind } : null;

  // Every attempt this call starts, which the cleanup waits on before the call returns.
  const started: Promise<AttemptAnswer>[] = [];
  const livestreamAnswer = livestream(composeSignals(signal, livestreamController.signal)).then((image): AttemptAnswer => ({ image, kind: "livestream" }));

  started.push(livestreamAnswer);

  let apiAnswer: Nullable<Promise<AttemptAnswer>> = null;

  // Start the controller-API attempt the first time any path reaches for it, and hand every later caller that same attempt, so it can never start twice.
  const startApi = (): Promise<AttemptAnswer> => {

    if(!apiAnswer) {

      apiAnswer = api(composeSignals(signal, apiController.signal)).then((image): AttemptAnswer => ({ image, kind: "api" }));
      started.push(apiAnswer);
    }

    return apiAnswer;
  };

  try {

    // The livestream runs alone until the hedge point.
    const early = await Promise.race([ livestreamAnswer, reach(startedAt + PROTECT_SNAPSHOT_HEDGE_DELAY) ]);

    if(early.kind === "livestream") {

      // The livestream answered before the hedge point. Its image wins outright, and its decline starts the controller-API attempt at once, unless the acquisition
      // itself has already ended.
      if(early.image || signal.aborted) {

        return winner(early);
      }

      return winner(await startApi());
    }

    // The hedge point passed with the livestream still running, so the controller-API attempt starts beside it and the first answer decides what we wait for next.
    const first = await Promise.race([ livestreamAnswer, startApi() ]);

    // The livestream answered first: its image wins, and its failure leaves the controller-API attempt to answer.
    if(first.kind === "livestream") {

      return first.image ? winner(first) : winner(await startApi());
    }

    // The controller-API attempt answered first with nothing, so the livestream's answer is the only one left.
    if(!first.image) {

      return winner(await livestreamAnswer);
    }

    // The controller-API attempt has just answered first with an image. We hold it for the livestream's until the livestream finishes, the held-image wait has passed
    // since that answer, or the cutoff passes, whichever comes first.
    const late = await Promise.race([ livestreamAnswer, reach(Math.min(cutoffAt, clock.now() + PROTECT_SNAPSHOT_HELD_IMAGE_WAIT)) ]);

    return ((late.kind === "livestream") && late.image) ? winner(late) : winner(first);
  } finally {

    // Disarm whatever instant has not arrived, abort every attempt - a settled attempt ignores the abort - and wait for each attempt we started to settle.
    for(const timer of timers) {

      timer[Symbol.dispose]();
    }

    apiController.abort();
    livestreamController.abort();

    await Promise.allSettled(started);
  }
}
