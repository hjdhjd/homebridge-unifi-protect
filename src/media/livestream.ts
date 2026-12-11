/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * livestream.ts: the HomeKit-side livestream surface for UniFi Protect.
 *
 * This module is the thin plugin-owned boundary onto the unifi-protect library's pooled livestream. The library owns the livestream protocol entirely - the websocket,
 * decode, pooling, recovery, the fMP4 Segment shape, and the subscription lifecycle state. The plugin owns only the HomeKit projection: the minimal subscription surface
 * its FFmpeg consumers (the live streaming delegate, the HKSV timeshift buffer and a snapshot's short livestream) actually depend on, and the RTSP-debug variant of
 * that same surface.
 *
 * This module holds:
 *
 *   - LivestreamSubscription: the plugin-owned interface (dependency inversion). The unifi-protect library's pooled subscription class and the RTSP-debug adapter
 *     below are interchangeable implementations behind it. The camera interface (ProtectCamera.livestream) returns this type.
 *   - RtspLivestreamSubscription: the RTSP-debug adapter, a pure-FFmpeg plugin concern that produces the same Segment stream behind the same interface.
 *   - logLivestreamIterationError: the shared classification and logging for errors thrown from a livestream subscription iterator, used by every consumer that owns
 *     its stream. A snapshot that joins a stream for a moment leaves the telling to that stream's owner.
 *   - selfHealLivestream: the shared rule that reboots a camera whose livestream the recovery policy gave up on, used by every consumer that owns a stream it holds
 *     open.
 */
import type { FMp4AudioTarget, FfmpegOptions, HomebridgePluginLogging, LivestreamProcess, LivestreamProcessFactory } from "homebridge-plugin-utils";
import type { LivestreamInit, LivestreamSubscriptionState, Segment } from "unifi-protect";
import { ProtectClient, ProtectCodecChangeError, ProtectConfigurationError, ProtectLivestreamAudioError, ProtectLivestreamRouteError,
  ProtectLivestreamUnavailableError } from "unifi-protect";
import { formatErrorMessage, splitMoofMdat } from "homebridge-plugin-utils";
import { LIVE_SELF_HEAL_THRESHOLD } from "./livestream-recovery-policy.ts";
import type { ProtectCameraHost } from "./camera-host.ts";

// Process-local monotonic counter used to mint stable RTSP-debug subscription ids. A counter is sufficient here (no cross-process uniqueness needed) and keeps
// ids cheap, comparable, and greppable in logs.
let rtspSubscriptionCounter = 0;

/**
 * The minimal livestream-subscription surface the plugin's FFmpeg consumers depend on. The plugin OWNS this abstraction (dependency inversion): the unifi-protect
 * library's pooled LivestreamSubscription class and the RTSP-debug adapter below are interchangeable implementations behind it. It is a deliberate subset of the
 * library's richer class (interface segregation) - the plugin needs the segment stream, the cached init with the description read from its bytes (the tracks the
 * timeshift buffer reads its audio format from), the coarse lifecycle state (the timeshift's `isRestarting` reads it), the in-flight recovery re-decision (the
 * timeshift's transmit-start escalation calls it), disposal, identity, and the establishment latch, and nothing more (no stats/codec). The coupling is a feature: a
 * unifi-protect library change that breaks this surface fails to compile at ProtectCamera.livestream()'s return.
 */
export interface LivestreamSubscription extends AsyncIterable<Segment>, AsyncDisposable {

  readonly id: string;
  readonly initSegment: LivestreamInit | null;
  readonly state: LivestreamSubscriptionState;
  reassess(): void;
  whenEstablished(): Promise<boolean>;
}

// The fully-resolved options the RTSP-debug adapter needs. Every value but the process factory is derived from camera facts at the camera interface, so the adapter never
// re-narrows or uses non-null assertions; the process factory is the platform's, which the camera passes through. The audio target is the format the camera
// advertises when its stream is not read, and is the adapter's sole audio-encode input - it carries no HKSV recording configuration.
interface RtspLivestreamSubscriptionOptions {

  audio: FMp4AudioTarget;
  enableAudio: boolean;
  ffmpegOptions: FfmpegOptions;
  processFactory: LivestreamProcessFactory;
  segmentLength?: number;
  signal?: AbortSignal;
  url: string;
  videoCodec: string;
}

/**
 * The RTSP-debug adapter (Debug.Video.Timeshift.UseRtsp). It implements the plugin's LivestreamSubscription interface over a single livestream process that repackages
 * the camera's RTSP stream (its video copied untouched, its audio re-encoded) into the same fMP4 Segment stream the unifi-protect library's pool produces, feeding the
 * standing timeshift buffer from RTSP rather than the native livestream API. The adapter builds that process through the factory it is handed, which in production is
 * the platform's and builds homebridge-plugin-utils' FFmpeg livestream process, so a test drives the adapter over a process double with no FFmpeg behind it. This is a
 * pure-FFmpeg plugin concern, so it stays the plugin behind the interface, and it is the mechanical seed of a future first-class RTSP-fed-buffer option.
 *
 * There is deliberately NO recovery loop here: a failed RTSP feed simply ends. The lifecycle state is correspondingly simple - "connecting" before the init
 * segment resolves, "live" after, "closed" once its owner ends it by disposal or by aborting its signal, as the pooled subscription does - and it never reports
 * "recovering" (so a consumer's `isRestarting` is always false on this debug path, consistent with there being no recovery here). The underlying process consumes
 * its abort signal itself at the spawn level, so disposing the adapter (or aborting the signal) tears the process down; the adapter adds no separate signal listener.
 */
export class RtspLivestreamSubscription implements LivestreamSubscription {

  public readonly id: string;
  readonly #initPromise: Promise<LivestreamInit>;
  #initSegment: LivestreamInit | null;
  #disposed: boolean;
  readonly #proc: LivestreamProcess;
  readonly #signal?: AbortSignal;
  #state: "connecting" | "live";
  readonly #videoCodec: string;

  public constructor(options: RtspLivestreamSubscriptionOptions) {

    this.id = "rtsp-livestream-" + (++rtspSubscriptionCounter).toString();
    this.#disposed = false;
    this.#initSegment = null;
    this.#signal = options.signal;
    this.#state = "connecting";
    this.#videoCodec = options.videoCodec;

    this.#proc = options.processFactory.create(options.ffmpegOptions, {

      audio: options.audio,
      livestream: { codec: options.videoCodec, enableAudio: options.enableAudio, url: options.url },
      segmentLength: options.segmentLength,
      signal: options.signal
    });

    /* Drive initSegment and whenEstablished from the process's init segment. We cache the resolved init and flip to "live" on success. We attach a no-op catch so a
     * construct-then-dispose-without-iterating sequence cannot float an unhandled rejection; the genuine consumers read the resolved value through whenEstablished() and
     * the iterator, both of which observe the original promise's outcome.
     *
     * The init is described from its own bytes here, once, for the cached init and the yielded one alike. Every init the library's pool delivers arrives already
     * described, and this is the one init the library does not describe for us, because our own muxer produced it rather than the controller; the library's
     * describeInitSegment static exists for exactly that, so the adapter's init reports its tracks the way the controller's does.
     */
    this.#initPromise = this.#proc.getInitSegment().then((data) => ({ codec: this.#videoCodec, data: data, description: ProtectClient.describeInitSegment(data) }));
    this.#initPromise.then((init): void => {

      if(this.#disposed) {

        return;
      }

      this.#initSegment = init;
      this.#state = "live";
    }, (): void => { /* No-op: the rejection is observed through whenEstablished() and the iterator. */ });
  }

  // Whether this adapter's owner has ended it, by disposing it or by aborting its signal. The iterator reads it to tell its owner's teardown from a genuine failure,
  // and the state reads it to report "closed", so the iterator and the state answer from this one definition.
  get #isEndedByOwner(): boolean {

    return this.#disposed || (this.#signal?.aborted ?? false);
  }

  // Synchronous peek at the cached fMP4 initialization segment, or null until the process's init segment resolves.
  public get initSegment(): LivestreamInit | null {

    return this.#initSegment;
  }

  // The coarse lifecycle state. "connecting" before the init resolves, "live" after, and "closed" once the owner has ended the adapter, by disposal or by aborting its
  // signal. Never "recovering" - the debug path has no recovery.
  public get state(): LivestreamSubscriptionState {

    return this.#isEndedByOwner ? "closed" : this.#state;
  }

  // Re-decide an in-flight recovery. A no-op here because the debug path has no recovery loop to re-consult: a failed RTSP feed simply ends rather than
  // entering a deferred-stall state that an urgency escalation could shorten. The unifi-protect library's subscription implements this against its recovery FSM.
  public reassess(): void { /* No-op: the RTSP-debug path has no recovery loop to re-decide. */ }

  // Resolves true once the init segment resolves (the establishment boundary), false if it rejects. This is INIT-keyed, whereas the unifi-protect library's
  // whenEstablished is MEDIA-keyed (resolves on first media); both satisfy the consumer's only post-establish need (a populated initSegment), and the debug path has
  // no media-keyed liveness gate.
  public async whenEstablished(): Promise<boolean> {

    try {

      await this.#initPromise;

      return true;
    } catch {

      return false;
    }
  }

  // The subscription is its own async iterable, yielding the init Segment first (matching the unifi-protect library's pool, which delivers init before media) then
  // the media stream.
  public [Symbol.asyncIterator](): AsyncIterator<Segment> {

    return this.#iterate();
  }

  // Yield the init Segment, then wrap each fMP4 fragment the process produces into a media Segment. Calling both getInitSegment() and segments() on the process is
  // the intended two-views-on-one-drain pattern and does not double-consume. An owner that ends the adapter while the init segment is still pending ends the
  // iteration by a normal return, the way the process's segments end on an abort after init, so a consumer narrates nothing for its own teardown.
  async *#iterate(): AsyncGenerator<Segment> {

    // The described init; this also drives initSegment / whenEstablished via the cached promise above. The process rejects its init promise when it is torn down
    // before its first segment. When our owner ended us, by abort or by disposal, that rejection is the owner's own teardown and ends the iteration cleanly; any other
    // rejection is a genuine FFmpeg failure before its first segment, rethrown so the consumer narrates it.
    let init: LivestreamInit;

    try {

      init = await this.#initPromise;
    } catch(error) {

      if(this.#isEndedByOwner) {

        return;
      }

      throw error;
    }

    yield { ...init, type: "init" };

    for await(const fragment of this.#proc.segments({ signal: this.#signal })) {

      const split = splitMoofMdat(fragment);

      // splitMoofMdat returns null only on a malformed fragment, which well-formed FFmpeg fMP4 does not produce; degrade safely (consumers read only .data) by
      // treating the whole fragment as the mdat with an empty moof view rather than dropping the segment.
      const moof = split?.moof ?? fragment.subarray(0, 0);
      const mdat = split?.mdat ?? fragment;

      yield { data: fragment, mdat: mdat, moof: moof, type: "media" };
    }
  }

  // Dispose the underlying process. Safe to call more than once - subsequent disposes after the first are no-ops.
  public async [Symbol.asyncDispose](): Promise<void> {

    if(this.#disposed) {

      return;
    }

    this.#disposed = true;

    await this.#proc[Symbol.asyncDispose]();
  }
}

/**
 * What a livestream iterator's error is told of: the livestream a view or a recording reads, or the timeshift buffer the camera keeps.
 */
export type LivestreamSubject = "the livestream" | "the timeshift buffer";

/**
 * Shared classification and logging for errors thrown from a livestream subscription iterator. Used by every consumer that owns its stream so the handling lives in
 * one place, each sentence telling what happened to the subject and, in a sentence of its own, why. The typed iterator errors from the unifi-protect library carry a
 * known meaning we phrase for the user rather than surfacing as an unexpected failure: a codec change is a benign, self-correcting restart, an exhausted recovery
 * episode is the give-up the pool throws after repeated reconnect failures, and the terminals of a stream that asks for Opus - no direct address to reach the stream
 * by, audio in a codec other than the one asked for, a socket with no way to ask for Opus - are each a configuration the controller answers the same way every time.
 * Everything else is genuinely unexpected and logged with the error for diagnosis.
 *
 * @param options.error   - The error thrown from the iterator.
 * @param options.log     - The logger to write to.
 * @param options.subject - What stopped or restarts, as the sentence names it.
 */
export function logLivestreamIterationError(options: { error: unknown; log: HomebridgePluginLogging; subject: LivestreamSubject }): void {

  const { error, log, subject } = options;
  const opening = subject.charAt(0).toUpperCase() + subject.slice(1);

  // A codec change is the controller renegotiating the stream format mid-flight. The pool tears the session down and re-establishes it on the new codec, so this
  // is an expected, self-correcting restart rather than a failure.
  if(error instanceof ProtectCodecChangeError) {

    log.info("The camera's video format changed. Restarting " + subject + ".");

    return;
  }

  // The recovery episode exhausted its reconnect attempts and the policy gave up. We have already done what we can (the consumer's self-heal reboots a wedged
  // camera), so we tell the user the stream could not be recovered rather than dumping an unexpected error.
  if(error instanceof ProtectLivestreamUnavailableError) {

    log.warn(opening + " could not be recovered after repeated attempts.");

    return;
  }

  // A stream that asks for Opus is read from the controller's own media server and needs the direct address the controller offers for it. A controller that offers
  // none, or one that cannot be used, answers every retry the same way, and we say what is missing rather than report an unexpected failure.
  if(error instanceof ProtectLivestreamRouteError) {

    log.error(opening + " stopped. The Protect controller offered no usable direct address for this camera's livestream with its audio.");

    return;
  }

  // The controller kept sending the stream's audio in a codec other than the one we asked for, and the stream ended rather than carry audio it was not asked for.
  if(error instanceof ProtectLivestreamAudioError) {

    log.error(opening + " stopped. The Protect controller sent this camera's audio in a format other than the one requested.");

    return;
  }

  // The livestream connection had no way to ask the controller for the audio codec, which no retry changes.
  if(error instanceof ProtectConfigurationError) {

    log.error(opening + " stopped. The livestream connection could not request this camera's audio format: %s.", formatErrorMessage(error));

    return;
  }

  log.error(opening + " stopped unexpectedly: %s.", formatErrorMessage(error));
}

/**
 * Reboot a wedged camera to recover its livestream, the consumer half of the recovery policy's self-heal. The recovery policy gives up - and the iterator throws
 * ProtectLivestreamUnavailableError carrying the attempt count - only after LIVE_SELF_HEAL_THRESHOLD consecutive failed reconnects on a reachable controller (a
 * drowning controller waits indefinitely without ever giving up, so this is never reached for an overloaded controller). When that give-up arrives, self-healing is
 * enabled, the camera is reachable, and we are not tearing the controller down ourselves, we reboot the camera to reset its livestream endpoint. A third-party
 * camera is never rebooted...the controller has no way to restart one and refuses the request. The consumer re-establishes its stream once the camera comes back
 * online, so there is nothing to resubscribe here. The reboot is naturally rate-limited: each successful re-establish resets the pool's attempt counter to zero, so a
 * flapping camera cannot reboot in a tight loop. Every consumer that owns a stream it holds open reads this one rule, and a camera heals the same way whichever of
 * its streams gave up.
 *
 * @param options       - Self-heal inputs.
 * @param options.error - The error the livestream iterator ended with.
 * @param options.host  - The camera whose livestream ended.
 * @param options.log   - The logger to write to.
 */
export function selfHealLivestream(options: { error: unknown; host: Pick<ProtectCameraHost, "hasFeature" | "isReachable" | "nvr" | "reboot" | "ufp">;
  log: HomebridgePluginLogging; }): void {

  const { error, host, log } = options;

  if(!(error instanceof ProtectLivestreamUnavailableError) || (error.attempts < LIVE_SELF_HEAL_THRESHOLD)) {

    return;
  }

  if(!host.hasFeature("Device.SelfHealing") || host.ufp.isThirdPartyCamera || !host.isReachable || (host.nvr.phase === "shuttingDown")) {

    return;
  }

  log.warn("Rebooting the camera to recover its livestream after %s failed reconnection attempts.", error.attempts.toString());

  host.reboot().catch((rebootError: unknown) => log.error("The camera could not be rebooted during livestream self-healing: %s.", formatErrorMessage(rebootError)));
}
