/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * stream-tier-talkback.ts: one talker's two-way audio on HAP-NodeJS's multi-tier camera stack, for UniFi Protect.
 *
 * HAP-NodeJS's multi-tier camera stack hands a camera's delegate each talker's talkback as RTP packets, written one at a time to a sink the delegate answers for the
 * talker. Each talker's voice goes to the camera through a unifi-protect talkback session of its own, opened in Opus, which unifi-protect sends straight to the
 * camera's own RTP listener with no FFmpeg between them. That session stamps its own RTP header on each packet and sends each one as its source yields it. The sink
 * takes the Opus payload out of each packet it is written and hands it to the session as it arrives, as the single-tier camera stack's FFmpeg passes return audio
 * on, and the camera smooths what it is sent.
 *
 * A talk opens its session as the talker starts and holds it until the talker's end, which aborts the signal the session is opened under. A packet that arrives
 * before the session opens is dropped, as the single-tier camera stack loses return audio until its return path stands, which adds no delay to the talk.
 */
import { AsyncQueue, formatErrorMessage } from "homebridge-plugin-utils";
import { DELEGATE_LINES, isCleanTalkbackStop } from "./stream-delegate.ts";
import type { Nullable } from "homebridge-plugin-utils";
import type { ProtectCameraHost } from "./camera-host.ts";
import type { TalkbackSession } from "unifi-protect";
import type { TalkbackSink } from "@homebridge/hap-nodejs";
import { readRtpPayload } from "./stream-rtp-payload.ts";

// What a talk on the multi-tier camera stack writes that the single-tier camera stack's two-way audio does not, at debug. A talk writes the sentences the two
// share from DELEGATE_LINES.
export const TALKBACK_LINES = {

  // A talker's talkback session to the camera opened. The shared closed line answers it as the session closes.
  opened: "Return audio channel opened."
} as const;

/* One talker's talk: the sink HAP-NodeJS writes the talker's packets to, the session the talker's voice reaches the camera through, and the queue that hands the
 * session each payload as it arrives. The talk's phase moves one way, opening until its session opens, open until the run ends, and ended from then on, a session
 * that cannot open taking it straight to ended, and its sink keeps a packet only while it is open.
 */
class TierTalk implements TalkbackSink {

  readonly #controller: AbortController;
  readonly #host: ProtectCameraHost;
  #phase: "ended" | "open" | "opening" = "opening";

  // The payloads the sink keeps for the session, in the order they were written. The queue takes no high-water mark: the session pulls each payload as it is pushed
  // and its RTP socket's send drains straight to the network, which leaves nothing to accumulate, and a mark would drop sound.
  readonly #queue = new AsyncQueue<Buffer>();

  constructor({ controller, host }: { controller: AbortController; host: ProtectCameraHost }) {

    this.#controller = controller;
    this.#host = host;
  }

  /* Take one of the talker's packets: its Opus payload is handed to the session as it arrives. A packet whose payload cannot be read, or that arrives while the talk
   * is not open, is dropped. Nothing here throws, since HAP-NodeJS reports a sink's throw as a failure of the plugin's.
   */
  public write(packet: Buffer): void {

    if(this.#phase !== "open") {

      return;
    }

    const read = readRtpPayload(packet);

    if(!read) {

      return;
    }

    this.#queue.push(read.payload);
  }

  /* Open the talker's session and send its audio through it as it arrives until the talk ends, writing the lines the single-tier camera stack's two-way audio
   * writes for its own session's open, fault and close, and the opened line for each session that opens. Nothing here rejects, since the delegate voids the run.
   *
   * The run's end aborts the talker's signal and closes the session, and each failure is read for a clean stop before that abort, which would read every failure as
   * one. The closed line waits on the source's end and the session's close, and marks a talk with nothing of it left standing.
   */
  public async run(): Promise<void> {

    const { signal } = this.#controller;
    const session = await this.#open(signal);

    if(!session) {

      return;
    }

    const source = this.#queue.drain(signal);
    let error: unknown = undefined;

    try {

      await session.send(source, { signal });
    } catch(failure) {

      error = failure;

      if(!isCleanTalkbackStop(failure, signal)) {

        this.#host.log.error(DELEGATE_LINES.talkbackFaulted, formatErrorMessage(failure));
      }
    }

    this.#end();
    await Promise.all([ source.return(undefined), session[Symbol.asyncDispose]() ]);
    this.#host.log.debug(DELEGATE_LINES.talkbackClosed, { error });
  }

  // End the talk: its phase, which drops every later packet, and its signal, which ends the session opened under it and the queue's read.
  #end(): void {

    this.#phase = "ended";
    this.#controller.abort();
  }

  /* Open the talker's session in Opus under the talker's signal. A session that cannot open is said once, at info where the talk was stopped before it opened, as
   * the talker's end and the delegate's shutdown each stop it, and at error with its reason otherwise, and ends the talk.
   */
  async #open(signal: AbortSignal): Promise<Nullable<TalkbackSession>> {

    let session: TalkbackSession;

    try {

      session = await this.#host.talkback({ audio: "opus", signal });
    } catch(error) {

      if(isCleanTalkbackStop(error, signal)) {

        this.#host.log.info(DELEGATE_LINES.talkbackStopped);
      } else {

        this.#host.log.error(DELEGATE_LINES.talkbackOpenFailed, formatErrorMessage(error));
      }

      this.#end();

      return null;
    }

    this.#phase = "open";
    this.#host.log.debug(TALKBACK_LINES.opened);

    return session;
  }
}

/**
 * Start one talker's two-way audio on the multi-tier camera stack: the talker's session is opened in Opus at once and run detached, and the talker's sink is
 * answered at once, handing the session each packet it is written as it arrives from the moment the session opens. The talk ends as the controller aborts, which
 * the talker's end and the delegate's shutdown each do, or as its session faults, and its end aborts the controller in turn.
 *
 * @param options            - The talk's inputs.
 * @param options.controller - The talker's own controller, whose signal the talk's session is opened and run under.
 * @param options.host       - The camera the talker talks to.
 *
 * @returns The sink HAP-NodeJS writes each of the talker's packets to.
 */
export function startTalkback({ controller, host }: { controller: AbortController; host: ProtectCameraHost }): TalkbackSink {

  const talk = new TierTalk({ controller, host });

  void talk.run();

  return talk;
}
