/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * nvr-livestream-narration.ts: The controller's livestream narration, as a companion between the library's livestream channels and the logs the user reads.
 *
 * The unifi-protect library publishes each livestream's recovery episode and each fallback of a livestream's route on process-global diagnostics channels, and says
 * nothing to the user about them. This module owns how those are told. The design follows these principles:
 *
 *   1. One telling per event. A camera holding several streams open is one camera, interrupted at its first stream and recovered at its last. Cameras interrupted
 *      together are one event across the controller, told once under the controller with each camera's line at debug, and a camera interrupted alone is told under
 *      its own name. Only the controller sees every camera, which is why the narration lives at the root rather than in each camera.
 *
 *   2. Decisions in pure policies, acts here. The episode ledger and the grouping rules live in nvr-policy.ts ({@link createLivestreamEpisodeLatch},
 *      {@link createLivestreamGroupPolicy}) and answer what to say and which timer to arm. This companion writes the lines and runs the grouping's timers in a
 *      `TimerRegistry` bound to the controller's lifetime, so a shutdown drains every timer and no line is said for a group a teardown interrupted.
 *
 *   3. Facts in. The companion holds no controller reference. A camera's log arrives through a lookup that answers for this controller's cameras alone, whether a
 *      disruption is expected arrives as a supplier read at the moment it is asked, and the root tells it of a reboot it observed and of a camera it removed.
 *
 * The companion is constructed once per controller and never rebuilt. Its channel subscriptions are process-global and detach on the controller's lifetime signal.
 */
import type { Clock, HomebridgePluginLogging, Nullable } from "homebridge-plugin-utils";
import type { LivestreamCameraEnd, LivestreamNarrationEffect } from "./nvr-policy.ts";
import type { LivestreamRecoveryRecoveredPayload, LivestreamRecoveryStartedPayload, LivestreamRouteFallbackPayload, LivestreamSessionClosedPayload } from "unifi-protect";
import { TimerRegistry, formatSeconds } from "homebridge-plugin-utils";
import { createLivestreamEpisodeLatch, createLivestreamGroupPolicy } from "./nvr-policy.ts";
import { exhaustiveGuard } from "../types.ts";
import { channels as protectChannels } from "unifi-protect";

/**
 * Construction options for {@link LivestreamNarrator}.
 */
export interface LivestreamNarratorOptions {

  // The log of one of this controller's cameras by its device id, or null for a camera this controller does not hold. The channels are process-global, so this lookup
  // is what scopes every line to this controller's own cameras. A package camera's stream carries its parent camera's id, so it is told under the parent, which is
  // correct, since there is no separate package-camera device to name.
  cameraLog: (cameraId: string) => Nullable<HomebridgePluginLogging>;
  // The time source the grouping's timers are armed on.
  clock: Clock;
  // Whether a disruption happening right now is one the controller expects, read at each interruption and at each fallback of a route.
  isDisruptionExpected: () => boolean;
  // The controller's log, which tells what happened across the controller.
  log: HomebridgePluginLogging;
  // The controller's lifetime signal. The channel subscriptions detach and the timers drain on its abort.
  signal: AbortSignal;
}

// The line a camera's interruption is told in, at whatever level the policy decides.
const INTERRUPTED_LINE = "The livestream was interrupted and is recovering.";

/**
 * The livestream narration for one controller: each livestream episode and each fallback of a livestream's route, told once.
 */
export class LivestreamNarrator {

  readonly #cameraLog: (cameraId: string) => Nullable<HomebridgePluginLogging>;

  // The ledger of the streams each camera's episode holds open.
  readonly #episodes = createLivestreamEpisodeLatch();

  // How each camera's episode is told, alone or in a group.
  readonly #groups = createLivestreamGroupPolicy();

  readonly #isDisruptionExpected: () => boolean;

  readonly #log: HomebridgePluginLogging;

  // The livestream fallback lines this controller has said. A direct route that stays out of reach is said once, and not again by every stream at every fallback.
  // Cleared when the controller is seen to reboot: its streams start from scratch then, and what stood in the way before the reboot may not after it.
  readonly #routeFallbacksSaid = new Set<string>();

  readonly #signal: AbortSignal;

  // The grouping's window and straggler timers, keyed by the timer and its group, bound to the controller's lifetime.
  readonly #timers: TimerRegistry;

  // Whether the channels are already attached. The guard behind wire being safe to call more than once: a second subscription would tell every episode twice.
  #wired = false;

  public constructor(options: LivestreamNarratorOptions) {

    this.#cameraLog = options.cameraLog;
    this.#isDisruptionExpected = options.isDisruptionExpected;
    this.#log = options.log;
    this.#signal = options.signal;
    this.#timers = new TimerRegistry({ clock: options.clock, signal: options.signal });
  }

  /**
   * Forget a camera the controller removed: the streams its episode held open, and its place in every group, which a group it empties leaves with its timers.
   *
   * @param cameraId - The removed camera's device id.
   */
  public forgetCamera(cameraId: string): void {

    this.#episodes.forgetCamera(cameraId);
    this.#act(this.#groups.forgetCamera(cameraId));
  }

  /**
   * Note that the controller rebooted. The interruptions gathered so far are the reboot's, so the gathering window closes at once and its group is told, while every
   * group goes on waiting for its recovery. What kept livestreams off the direct route before the reboot may not after it, which frees each fallback line to be said
   * again.
   */
  public noteControllerRebooted(): void {

    this.#routeFallbacksSaid.clear();
    this.#act(this.#groups.rebooted());
  }

  /**
   * Attach the narration to the unifi-protect library's process-global livestream channels. This is a separate act from construction because the root wires only past
   * its credential guard, which keeps a misconfigured controller from ever subscribing.
   *
   * `recovery:started` (a stream was disrupted and its episode begins) records the stream and opens its camera's episode at the camera's first stream, latching
   * whether the disruption was expected, `recovery:recovered` (it resumed) and `session:closed` (the stream ended, the policy having given up on it or its owner having
   * let it go) each close the stream, and the camera's episode ends with its last stream. A give-up's own line belongs to the consumer that held the stream, and its
   * retry to the availability edge and the demand kicks. `route:fallback` is published each time a livestream could not be read directly from the controller and is
   * read through UniFi OS instead, and the library says nothing to the user about it: what stands in the way of the direct route stands in the way of every camera on
   * the controller, so the controller says it once rather than each stream at every fallback. A fallback made while a stream is recovering waits on that stream,
   * because a line said then would report a route the stream is not on yet, and may never be on. The health symptoms these same episodes feed go through the health
   * bridge's own subscriptions.
   *
   * Every handler drops a camera this controller does not hold, since the channels carry every controller's in the process. Safe to call more than once: a repeat call
   * is a no-op.
   */
  public wire(): void {

    if(this.#wired) {

      return;
    }

    this.#wired = true;

    // A livestream was disrupted. Whether the disruption is expected is read here and latched for the camera's episode, because the recovery edge cannot read it: the
    // controller has returned by then. The root's own expectation decision answers it, which keeps this episode's level and the recording deferral's in agreement.
    // The stream is recorded only behind the ownership guard, since a foreign controller's stream recorded here could never be reclaimed by this controller's removals.
    const onRecoveryStarted = (message: unknown): void => {

      const payload = message as LivestreamRecoveryStartedPayload;

      if(!this.#cameraLog(payload.cameraId)) {

        return;
      }

      const quiet = this.#isDisruptionExpected();

      if(this.#episodes.record(payload.key, payload.cameraId, quiet)) {

        this.#act(this.#groups.interrupted(payload.cameraId, quiet));
      }
    };

    // The disrupted livestream recovered, which ends its camera's episode where it was the camera's last open stream.
    const onRecoveryRecovered = (message: unknown): void => {

      const payload = message as LivestreamRecoveryRecoveredPayload;

      if(!this.#cameraLog(payload.cameraId)) {

        return;
      }

      this.#end(this.#episodes.consume(payload.key, { cameraId: payload.cameraId, downtimeMs: payload.downtimeMs }));
    };

    // The stream ended without recovering, which drops any line it held, and ends its camera's episode where it was the camera's last open stream. A foreign
    // controller's stream was never recorded, which makes the read a no-op for it.
    const onSessionClosed = (message: unknown): void => {

      const payload = message as LivestreamSessionClosedPayload;

      this.#end(this.#episodes.consume(payload.key, { cameraId: payload.cameraId }));
    };

    // A livestream fell back from its direct route. A stream that falls back stays on the route through UniFi OS until it next reconnects, and nothing later reports
    // it, which makes this line the only record of the route it is on: every fallback of a stream that is running is said at info or above. A controller that offered
    // no direct address and a direct connection that could not be opened are the controller's to say, once for each distinct line. A direct connection that opened
    // and carried no video is that one camera's, said under the camera each time.
    const onRouteFallback = (message: unknown): void => {

      const payload = message as LivestreamRouteFallbackPayload;
      const cameraLog = this.#cameraLog(payload.cameraId);

      if(!cameraLog) {

        return;
      }

      const port = (payload.port === null) ? "" : " (TCP " + payload.port.toString() + ")";
      let say: () => void;

      switch(payload.reason) {

        case "noDirectAddress": {

          say = (): void => this.#sayOnce("info", "The Protect controller did not offer a direct livestream connection. Reading livestreams through UniFi OS instead.");

          break;
        }

        case "noMedia": {

          say = (): void => cameraLog.info("The direct livestream connection carried no video. Reading this camera's livestream through UniFi OS until it next " +
            "reconnects.");

          break;
        }

        // The direct connection never opened. While a disruption is expected, a restarting controller whose media server is not answering yet is the likely
        // reason, and advice to check the port would be a false alarm, which is why that fallback is said as the restart's. At any other time the port may be open
        // and the media server not answering, which is why the line asks the user to check it rather than calling it closed.
        case "unreachable": {

          if(this.#isDisruptionExpected()) {

            say = (): void => this.#sayOnce("info", "The Protect controller's livestream port" + port + " was not answering while the controller restarted. " +
              "Reading livestreams through UniFi OS until they next reconnect.");

            break;
          }

          say = (): void => this.#sayOnce("warn", "Unable to reach the Protect controller's livestream port" + port + ". Reading livestreams through UniFi OS " +
            "instead. Check that Homebridge can reach that port on the controller.");

          break;
        }
      }

      // A stream that is recovering is on no route yet, which is why its episode holds the line: it is said once the stream's camera is told recovered, and dropped
      // when the stream ends instead. A stream with no recovery in progress is a new one, and its line is said at once.
      if(!this.#episodes.holdNarration(payload.key, say)) {

        say();
      }
    };

    protectChannels.livestreamRecoveryStarted.subscribe(onRecoveryStarted);
    protectChannels.livestreamRecoveryRecovered.subscribe(onRecoveryRecovered);
    protectChannels.livestreamSessionClosed.subscribe(onSessionClosed);
    protectChannels.livestreamRouteFallback.subscribe(onRouteFallback);

    // Detach every subscription on the controller's lifetime signal. The library's channels are global and outlive any single client, so an explicit unsubscribe at
    // teardown is what keeps these subscriptions leak-free.
    this.#signal.addEventListener("abort", () => {

      protectChannels.livestreamRecoveryStarted.unsubscribe(onRecoveryStarted);
      protectChannels.livestreamRecoveryRecovered.unsubscribe(onRecoveryRecovered);
      protectChannels.livestreamSessionClosed.unsubscribe(onSessionClosed);
      protectChannels.livestreamRouteFallback.unsubscribe(onRouteFallback);
    }, { once: true });
  }

  // Act on what the group policy decided, in order: each line under the log it belongs to, each recovery followed by the lines its streams held, and each timer armed
  // to hand its end back to the policy or cleared. A camera removed since the decision has no log to write to, and its lines are dropped.
  #act(effects: readonly LivestreamNarrationEffect[]): void {

    for(const effect of effects) {

      switch(effect.kind) {

        case "arm":

          this.#timers.setTimeout(effect.timer + ":" + effect.group.toString(), () => this.#act((effect.timer === "window") ?
            this.#groups.windowElapsed(effect.group) : this.#groups.stragglerElapsed(effect.group)), effect.delayMs);

          break;

        case "clear":

          this.#timers.clear(effect.timer + ":" + effect.group.toString());

          break;

        case "groupInterrupted":

          this.#log.warn("Livestreams on %s cameras were interrupted at once and are recovering.", effect.count.toString());

          break;

        case "groupRecovered":

          this.#log.info("Livestreams have recovered on %s camera%s.", effect.count.toString(), (effect.count === 1) ? "" : "s");

          break;

        case "interrupted":

          this.#cameraLog(effect.cameraId)?.[effect.level](INTERRUPTED_LINE);

          break;

        // Math.max keeps a sub-second recovery from reading as a nonsensical "0 s".
        case "recovered":

          this.#cameraLog(effect.cameraId)?.[effect.level]("The livestream has recovered after %s.", formatSeconds(Math.max(1, effect.downtimeMs / 1000)));

          for(const narration of effect.narrations) {

            narration();
          }

          break;

        default:

          exhaustiveGuard(effect);
      }
    }
  }

  // A camera's episode ended, where the ledger answered an end, which the group policy tells.
  #end(end: Nullable<LivestreamCameraEnd>): void {

    if(end) {

      this.#act(this.#groups.ended(end));
    }
  }

  // Say a controller-wide fallback line, once for each distinct line until the controller is next seen to reboot.
  #sayOnce(level: "info" | "warn", line: string): void {

    if(this.#routeFallbacksSaid.has(line)) {

      return;
    }

    this.#routeFallbacksSaid.add(line);
    this.#log[level](line);
  }
}
