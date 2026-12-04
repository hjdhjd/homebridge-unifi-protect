/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * snapshot.test.ts: Behavior coverage of ProtectSnapshot's multi-source acquisition: the timeshift-freshness branch (finding #5), the package-camera ordering, the cache
 * window, the hedge that runs a slow livestream attempt beside a delayed controller-API attempt, the video filter chain an FFmpeg snapshot runs, the quiet answer its
 * FFmpeg source hands a failed process, and the FFmpeg runs themselves: the command each FFmpeg source and the crop pass hand FFmpeg, and what a clean exit, a failed
 * exit and a spawn failure each answer. It reads the livestream source over the controllable livestream double: the keyframe it waits for, the release of its
 * subscription on every path, and each delegate's answer for the livestream a snapshot opens. It also reads the debug line that names an answer's source, a
 * keyframe's through a delegate rebuild among them, and HomeKit's snapshot entry point on a real delegate: its callback and the image it publishes over MQTT.
 *
 * The acquisition chain tries the timeshift buffer first, then a short livestream with the controller command hedged beside it once the livestream runs long, then the
 * cache. The hedge's timing and abort rules are driven directly through the exported hedgeSnapshotAttempts on the host's TestClock, with each attempt a controllable
 * double, so a row holds each attempt's answer and the instant it lands. The video filter chain is read the same way, through the exported snapshotFilterArgs over a
 * double of the camera's FFmpeg options whose crop and fit a row reads back, since the delegate stub the FFmpeg runs read carries a crop filter and no fit.
 *
 * Every FFmpeg run the acquisition makes, a source's and the crop pass's, goes through the platform's exec process factory, here HBPU's TestExecProcessFactory, so a
 * row reads a run's command and init from the recorded create call and drives its output and its exit with no FFmpeg anywhere. A run settles only on its lever and
 * the acquisition's deadline runs on the test clock, so such a row starts the acquisition without awaiting it, finds the run, pulls the lever, and only then reads
 * the answer, and every such row ends through the shared teardown. The rows ask for no size, since the stub renders no fit.
 *
 * The source-selection rows steer the timeshift buffer's snapshotSource to "stale" or "empty" so the buffer declines before its FFmpeg run, and wire the livestream and
 * controller sources to decline too (the delegate names no livestream, the controller command rejects), so the whole chain resolves without producing (or caching) any
 * image. The assertions that matter are that a STALE buffer declines and notes it at debug (so a stalled buffer never serves, and then caches, a frozen image) and
 * leaves the controller to answer without a livestream, which would join the stalled stream, and that an EMPTY buffer declines SILENTLY (no staleness to claim) and
 * moves on to the livestream source. The freshness DECISION itself -
 * whether the buffer reads fresh, stale, or empty - is covered directly over ProtectTimeshiftBuffer in timeshift.test.ts.
 */
import type { ControllableLivestreamDouble, TestCameraHost } from "./testing.helpers.ts";
import type { FfmpegOptions, Nullable } from "homebridge-plugin-utils";
import { HbpuAbortError, onAbort } from "homebridge-plugin-utils";
import type { HedgedSnapshot, SnapshotAttempt } from "./snapshot.ts";
import { ProtectSnapshot, hedgeSnapshotAttempts, quietOnFailed, snapshotCutoff, snapshotFilterArgs } from "./snapshot.ts";
import type { SnapshotLivestream, StreamingDelegate } from "./stream-delegate.ts";
import type { TestClock, TestLogEntry } from "homebridge-plugin-utils/testing";
import { TestExecProcessFactory, assertNoUnhandledRejections, capturingLog, expectAt, logCount, settle, settleUntil } from "homebridge-plugin-utils/testing";
import { TestStreamingDelegate, makeTimeshiftSupervisorDouble } from "../testing.helpers.ts";
import { after, describe, test } from "node:test";
import { endPendingProcesses, makeChannelProfile, makeControllableLivestreamDouble, makeKeyframeFragment, makeMediaSegment, makeNonKeyframeFragment,
  makeTestCameraHost } from "./testing.helpers.ts";
import type { ChannelProfile } from "./resolution.ts";
import { LIVE_SELF_HEAL_THRESHOLD } from "./livestream-recovery-policy.ts";
import { PROTECT_SEGMENT_RESOLUTION } from "../settings.ts";
import { ProtectLivestreamUnavailableError } from "unifi-protect";
import { ProtectStreamingDelegate } from "./stream.ts";
import type { Segment } from "unifi-protect";
import type { SnapshotRequestCallback } from "homebridge";
import type { SnapshotSource } from "./timeshift.ts";
import assert from "node:assert/strict";

// Every host this suite builds shares its makeTestNvr AbortController. Aborting them in teardown releases the harness signals.
const controllers: AbortController[] = [];

after(() => {

  for(const controller of controllers) {

    controller.abort();
  }
});

// Build a ProtectSnapshot over a camera host whose timeshift buffer's snapshotSource is steered to the given decline kind, and whose livestream and controller sources
// decline without spawning FFmpeg (the delegate stub names no livestream, the controller command rejects). The whole acquisition chain therefore runs spawn-free.
// The stub counts each ask for a snapshot's livestream, so a test can prove the chain moved past the declined buffer, and clock is the host's test clock, which
// stamps and ages the snapshot cache.
function buildSnapshot(kind: "empty" | "stale"):
{ clock: TestClock; host: TestCameraHost; logEntries: readonly TestLogEntry[]; snapshot: ProtectSnapshot; stream: TestStreamingDelegate } {

  const { clock, controller, host, logEntries } = makeTestCameraHost();

  controllers.push(controller);

  // The keyframe and livestream sources are gated behind high-resolution snapshots; enable it so the buffer source is actually consulted.
  host.hints.highResSnapshots = true;

  const stream = new TestStreamingDelegate();
  const supervisor = makeTimeshiftSupervisorDouble();

  supervisor.buffer.snapshotSource = (): SnapshotSource => ({ kind });
  stream.timeshift = supervisor as unknown as StreamingDelegate["timeshift"];
  host.stream = stream;

  // The controller source rejects too, so the whole chain resolves null without producing (or caching) any image.
  host.snapshotFromController = (): Promise<Buffer> => Promise.reject(new Error("controller declined"));

  return { clock, host, logEntries, snapshot: new ProtectSnapshot(host), stream };
}

describe("ProtectSnapshot timeshift freshness", () => {

  // #5: a stale buffer must NOT serve (and then cache) a frozen image. The buffer declines and notes the stale decline at debug. A stale keyframe means the stream is
  // running but has stopped delivering, and a snapshot's livestream would join that same stalled session, so the controller answers alone. With every source wired
  // to decline the acquisition resolves null, so nothing frozen is served or cached.
  test("a stale buffer declines, notes it at debug, caches nothing, and leaves the controller to answer without opening a livestream", async () => {

    const { host, logEntries, snapshot, stream } = buildSnapshot("stale");
    let controllerCalls = 0;

    host.snapshotFromController = (): Promise<Buffer> => {

      controllerCalls++;

      return Promise.reject(new Error("controller declined"));
    };

    const image = await snapshot.getSnapshot();

    await settle();

    assert.equal(image, null, "the stale buffer served nothing, and no source produced an image to cache");
    assert.ok(logCount(logEntries, "debug", "timeshift buffer is stale") >= 1, "the stale decline was noted at debug");
    assert.equal(stream.snapshotLivestreamCalls, 0, "no livestream was asked for, since it would join the stalled stream");
    assert.equal(controllerCalls, 1, "the chain moved past the stale buffer to the controller");
  });

  // #5: an empty buffer (no keyframe yet) declines SILENTLY - there is no staleness to claim - and the chain moves past it just the same.
  test("an empty buffer declines without staleness logging", async () => {

    const { logEntries, snapshot, stream } = buildSnapshot("empty");

    const image = await snapshot.getSnapshot();

    await settle();

    assert.equal(image, null, "the empty buffer served nothing, and no source produced an image to cache");
    assert.equal(logCount(logEntries, "debug", "timeshift buffer is stale"), 0, "an empty buffer declines silently - no staleness is claimed");
    assert.ok(stream.snapshotLivestreamCalls > 0, "the chain moved past the empty buffer and asked for the snapshot's livestream");
  });
});

describe("ProtectSnapshot package-camera source ordering", () => {

  // The package camera's uniquely-ordered acquisition: with no timeshift snapshot, the package tries the Protect API before the livestream - its low frame rate
  // makes a livestream response lengthy - so a succeeding controller snapshot must arrive carrying the packageCamera request flag with the livestream source
  // untouched. The row locks in the isPackageCameraContext branch's sense at this site: a flipped or absent predicate routes the package down the device ordering
  // and asks for the livestream first.
  test("a package-camera context tries the controller before the livestream and flags the package request", async () => {

    const { host, snapshot, stream } = buildSnapshot("empty");

    host.accessory.context.packageCamera = "AA:BB:CC:DD:EE:FF";

    const controllerCalls: { packageCamera?: boolean }[] = [];

    host.snapshotFromController = (options): Promise<Buffer> => {

      controllerCalls.push({ packageCamera: options?.packageCamera });

      return Promise.resolve(Buffer.from("package-snapshot"));
    };

    const image = await snapshot.getSnapshot();

    await settle();

    assert.ok(image, "the controller snapshot served the package camera");
    assert.equal(controllerCalls.length, 1, "the controller source was tried exactly once");
    assert.equal(controllerCalls[0]?.packageCamera, true, "the controller request carried the package flag");
    assert.equal(stream.snapshotLivestreamCalls, 0, "the package ordering left the livestream source untouched");
  });
});

describe("ProtectSnapshot cache window", () => {

  // The cache's maximum age, which snapshot.ts keeps module-private: a failed acquisition falls back to a cached image until it is this old on the platform's clock.
  const CACHE_WINDOW_MS = 90 * 1000;

  test("a failed acquisition serves the cached snapshot while it is inside the cache window, and nothing once the clock has moved past it", async () => {

    const { clock, host, logEntries, snapshot } = buildSnapshot("empty");

    // The controller source serves one image, which the chain caches stamped with the clock's instant, and declines every request after it.
    let controllerCalls = 0;

    host.snapshotFromController = (): Promise<Buffer> => {

      controllerCalls++;

      return (controllerCalls === 1) ? Promise.resolve(Buffer.from("cached-snapshot")) : Promise.reject(new Error("controller declined"));
    };

    const first = await snapshot.getSnapshot();

    assert.equal(first?.toString(), "cached-snapshot", "the controller source served the first snapshot, which the chain cached");

    // The window is bounded on both sides: an image exactly as old as the window still serves a failed acquisition, and one tick older does not.
    clock.advance(CACHE_WINDOW_MS);

    const cached = await snapshot.getSnapshot();

    assert.equal(cached?.toString(), "cached-snapshot", "a failed acquisition serves the cached snapshot while it is inside the cache window");
    assert.equal(logCount(logEntries, "warn", "using the most recent cached snapshot"), 1, "the cache fallback is reported");

    clock.advance(1);

    const expired = await snapshot.getSnapshot();

    assert.equal(expired, null, "a failed acquisition serves nothing once the cached snapshot has aged past the window");
    assert.equal(logCount(logEntries, "error", "Unable to retrieve a snapshot."), 1, "the failure with no usable cache is reported");
    assert.equal(controllerCalls, 3, "every acquisition reached the controller source before falling back");
  });
});

// The debug line an acquisition that returns an image leaves behind: the size the request asked for, or "any size" when it named none, and the source that answered,
// named by its label rather than the tag the acquisition and the hedge carry it under.
describe("ProtectSnapshot answer narration", () => {

  test("a package-camera request the controller answers notes its size and the controller at debug, once for a coalesced pair", async () => {

    const { host, logEntries, snapshot } = buildSnapshot("empty");

    host.accessory.context.packageCamera = "AA:BB:CC:DD:EE:FF";
    host.snapshotFromController = (): Promise<Buffer> => Promise.resolve(Buffer.from("package-snapshot"));

    // The second request arrives while the first acquisition is in flight, so it shares that acquisition and narrates nothing of its own.
    const [ image, coalesced ] = await Promise.all([ snapshot.getSnapshot({ height: 360, width: 640 }), snapshot.getSnapshot({ height: 360, width: 640 }) ]);

    await settle();

    assert.ok(image, "the controller snapshot served the package camera");
    assert.equal(coalesced, image, "the coalesced request shared the acquisition's image");
    assert.equal(logCount(logEntries, "debug", "Snapshot request for 640x360 answered from the Protect controller."), 1,
      "the answer names the requested size and the controller, once for the coalesced pair");
  });

  test("the cache fallback notes the cached snapshot as the source, after a hedged answer from the controller", async () => {

    const { host, logEntries, snapshot } = buildSnapshot("empty");

    let controllerCalls = 0;

    host.snapshotFromController = (): Promise<Buffer> => {

      controllerCalls++;

      return (controllerCalls === 1) ? Promise.resolve(Buffer.from("cached-snapshot")) : Promise.reject(new Error("controller declined"));
    };

    await snapshot.getSnapshot();

    const cached = await snapshot.getSnapshot();

    assert.equal(cached?.toString(), "cached-snapshot", "the failed acquisition served the cached snapshot");
    assert.equal(logCount(logEntries, "debug", "Snapshot request for any size answered from the Protect controller."), 1,
      "the hedge's controller answer is named by its label");
    assert.equal(logCount(logEntries, "debug", "Snapshot request for any size answered from the cached snapshot."), 1, "the cache fallback is named as the source");
  });

  test("an acquisition that returns no image notes no answer", async () => {

    const { logEntries, snapshot } = buildSnapshot("stale");

    const image = await snapshot.getSnapshot({ height: 360, width: 640 });

    await settle();

    assert.equal(image, null, "no source produced an image and nothing was cached");
    assert.equal(logCount(logEntries, "debug", "Snapshot request for"), 0, "an acquisition that returns nothing notes no answer");
  });
});

/* A controllable snapshot attempt for the hedge rows. Its one call records the clock time it started and the signal it runs under, and settles when the row answers
 * it, or with null a turn after its signal aborts, the way a real source's FFmpeg settles only once the kill has landed. That turn is what lets a row tell a hedge
 * that waits for its loser to settle from one that returns while the loser is still winding down.
 */
interface AttemptDouble {

  // Settle the attempt with an image, or with null for a decline.
  answer(image: Nullable<Buffer>): void;
  readonly attempt: SnapshotAttempt;
  readonly calls: { signal: AbortSignal; startedAt: number }[];
  readonly settled: boolean;
}

function makeAttemptDouble(clock: TestClock): AttemptDouble {

  const calls: { signal: AbortSignal; startedAt: number }[] = [];
  const { promise, resolve } = Promise.withResolvers<Nullable<Buffer>>();

  let settled = false;

  const finish = (image: Nullable<Buffer>): void => {

    if(settled) {

      return;
    }

    settled = true;
    resolve(image);
  };

  return {

    answer: finish,
    attempt: async (signal: AbortSignal): Promise<Nullable<Buffer>> => {

      calls.push({ signal, startedAt: clock.now() });
      onAbort(signal, () => setImmediate(() => finish(null)));

      return promise;
    },
    calls,
    get settled(): boolean {

      return settled;
    }
  };
}

/* The hedge's timing and abort rules, driven on the camera host's test clock. The livestream runs alone until the hedge point, measured from the acquisition's start; a
 * decline before then starts the controller-API attempt at once; past it, the API attempt runs beside the livestream and the first image wins, except that an API image
 * waits for the livestream's for at most the held-image wait, never past the grace cutoff. Every row also reads what the hedge left behind the moment it resolved,
 * because an attempt still running then would outlive the acquisition's deadline.
 */
describe("hedgeSnapshotAttempts - a slow livestream attempt hedged by a delayed controller-API attempt", () => {

  // The hedge's timing, which snapshot.ts keeps module-private, transcribed so a drift in any of it reddens a row: the controller-API attempt joins a still-running
  // livestream attempt this long after the acquisition began, a held API image waits for the livestream for at most the held-image wait, and the cutoff it never waits
  // past is the acquisition budget less the reaping reserve, and less the crop allowance too when cropping is on.
  const HEDGE_DELAY_MS = 2500;
  const BUDGET_MS = 4990;
  const REAPING_RESERVE_MS = 250;
  const CROP_ALLOWANCE_MS = 1000;
  const HELD_IMAGE_WAIT_MS = 1000;
  const CUTOFF_MS = BUDGET_MS - REAPING_RESERVE_MS;
  const CROPPED_CUTOFF_MS = CUTOFF_MS - CROP_ALLOWANCE_MS;

  const API_IMAGE = Buffer.from("api-image");
  const LIVESTREAM_IMAGE = Buffer.from("livestream-image");

  // What the hedge leaves behind on every path out of it: each attempt it started aborted and settled.
  const EVERY_ATTEMPT_ENDED = { apiAborted: true, apiSettled: true, livestreamAborted: true, livestreamSettled: true };

  // A hedge in flight: its attempt doubles, the acquisition's own controller (whose abort stands for the budget's deadline), the clock, the budget's start, the
  // hedge's result, and each attempt's state read the moment that result settled.
  interface HedgeRun {

    readonly acquisition: AbortController;
    readonly api: AttemptDouble;
    readonly atResolve: { apiAborted?: boolean; apiSettled?: boolean; livestreamAborted?: boolean; livestreamSettled?: boolean } | null;
    readonly clock: TestClock;
    readonly livestream: AttemptDouble;
    readonly result: Promise<Nullable<HedgedSnapshot>>;
    readonly startedAt: number;
  }

  // Start a hedge on a fresh camera host's clock. budgetSpentMs is the time the timeshift source already spent before the livestream starts, so the hedge begins that
  // long after the budget did. cropping is whether the camera's snapshots are cropped, by default on, and the hedge's cutoff is computed from it by the production
  // snapshotCutoff, as the acquisition computes it.
  function startHedge({ budgetSpentMs = 0, cropping = true }: { budgetSpentMs?: number; cropping?: boolean } = {}): HedgeRun {

    const { clock, controller } = makeTestCameraHost();

    controllers.push(controller);

    const startedAt = clock.now();
    const acquisition = new AbortController();
    const api = makeAttemptDouble(clock);
    const livestream = makeAttemptDouble(clock);

    let atResolve: HedgeRun["atResolve"] = null;

    clock.advance(budgetSpentMs);

    const result = hedgeSnapshotAttempts({ api: api.attempt, clock, cutoffAt: snapshotCutoff({ cropping, startedAt }), livestream: livestream.attempt,
      signal: acquisition.signal, startedAt }).finally(() => {

      atResolve = { apiAborted: api.calls[0]?.signal.aborted, apiSettled: api.settled, livestreamAborted: livestream.calls[0]?.signal.aborted,
        livestreamSettled: livestream.settled };
    });

    return {

      acquisition,
      api,
      get atResolve(): HedgeRun["atResolve"] {

        return atResolve;
      },
      clock,
      livestream,
      result,
      startedAt
    };
  }

  // Move the clock and let every continuation it released run.
  async function advance(run: HedgeRun, ms: number): Promise<void> {

    run.clock.advance(ms);
    await settle();
  }

  // The hedge's result once it has resolved without the clock moving further. A hedge still waiting on an attempt it should have ended fails the row here rather
  // than hanging it, because nothing in the row would ever release that wait.
  async function resolved(run: HedgeRun): Promise<Nullable<HedgedSnapshot>> {

    await settleUntil(() => run.atResolve !== null, { description: "the hedge to resolve" });

    return run.result;
  }

  test("the livestream answering before the hedge point wins, and the controller-API attempt never starts", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.livestream.answer(LIVESTREAM_IMAGE);

    assert.deepEqual(await resolved(run), { image: LIVESTREAM_IMAGE, source: "livestream" }, "the livestream's image wins");

    await advance(run, HEDGE_DELAY_MS);

    assert.equal(run.api.calls.length, 0, "the hedge point passing after the livestream answered starts no API attempt");
  });

  // A hedge point that fires after the livestream has already declined must not start a second API attempt beside the one the decline started.
  test("a livestream decline before the hedge point starts the API attempt at once, and the hedge point starts no second one", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.livestream.answer(null);
    await settle();

    assert.equal(run.api.calls.length, 1, "the decline started the API attempt");
    assert.equal(run.api.calls[0]?.startedAt, run.startedAt + 1000, "the API attempt started the moment the livestream declined");

    await advance(run, HEDGE_DELAY_MS);

    assert.equal(run.api.calls.length, 1, "exactly one API attempt, with the hedge point passed");

    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
  });

  /* A hedge that resolves before its hedge point disarms that instant on its way out, so no timer it armed outlives the call. Nothing else on this clock is armed
   * once its first advance has run the harness's own startup timer, so an instant the hedge left armed is the one thing the clock would still hold.
   */
  test("a livestream decline the API answers before the hedge point leaves nothing armed on the clock once the hedge resolves", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.livestream.answer(null);
    await advance(run, 500);
    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
    assert.ok(run.clock.now() < (run.startedAt + HEDGE_DELAY_MS), "the hedge resolved before its hedge point");
    assert.equal(run.clock.pending, 0, "the hedge point the hedge armed was disarmed as it resolved");
  });

  // The hedge point is measured from the acquisition's start. With the timeshift source taking a second, the livestream starts at one second and the API attempt
  // joins it at two and a half seconds, not three and a half.
  test("the hedge point is measured from the acquisition's start, not from the livestream's", async () => {

    const run = startHedge({ budgetSpentMs: 1000 });

    assert.equal(run.livestream.calls[0]?.startedAt, run.startedAt + 1000, "the livestream started once the timeshift source had spent its second");

    await advance(run, HEDGE_DELAY_MS - 1000 - 1);

    assert.equal(run.api.calls.length, 0, "no API attempt before the hedge point");

    await advance(run, 1);

    assert.equal(run.api.calls.length, 1, "the API attempt joined the livestream at the hedge point");
    assert.equal(run.api.calls[0]?.startedAt, run.startedAt + HEDGE_DELAY_MS, "the hedge point is the budget's start plus the hedge delay");

    run.livestream.answer(LIVESTREAM_IMAGE);

    assert.deepEqual(await resolved(run), { image: LIVESTREAM_IMAGE, source: "livestream" }, "the livestream's image wins once it arrives first");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended before the hedge resolved");
  });

  // The cutoff always holds back the reaping reserve, so the hedge's cleanup can kill and reap the losing livestream attempt inside the budget, and holds back the crop
  // allowance too only when cropping is on, the one case a controller-API image still has a crop pass to run after the hedge.
  test("the cutoff is the budget less the reaping reserve with cropping off, and less the crop allowance too with cropping on", () => {

    const startedAt = 1000;

    assert.equal(snapshotCutoff({ cropping: false, startedAt }), startedAt + CUTOFF_MS, "with cropping off the cutoff holds back the reaping reserve alone");
    assert.equal(snapshotCutoff({ cropping: true, startedAt }), startedAt + CROPPED_CUTOFF_MS, "with cropping on it holds back the crop allowance as well");
  });

  // With cropping off, an API image that answers late enough that its held-image wait would run past the cutoff wins at the cutoff, the budget less the reaping reserve,
  // rather than at the end of that wait or of the budget, and the hedge aborts the livestream's still-running attempt itself and waits for it to settle, so neither
  // per-attempt signal is left live when the hedge resolves.
  test("with cropping off, a late API image is held only until the cutoff, and the livestream's attempt is aborted and settled before the hedge resolves", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 1500);
    run.api.answer(API_IMAGE);

    // The hedge arms its cutoff as it reads the API's answer, so the answer settles before the clock moves. A cutoff armed after the clock had already jumped toward
    // it would fire on whichever advance came next, and the row could not tell one cutoff from another.
    await settle();
    await advance(run, CUTOFF_MS - HEDGE_DELAY_MS - 1500 - 1);

    assert.equal(run.atResolve, null, "the API image is held while the livestream runs on");
    assert.equal(run.livestream.calls[0]?.signal.aborted, false, "the livestream's attempt is still running just before the cutoff");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins at the cutoff");
    assert.equal(run.clock.now(), run.startedAt + CUTOFF_MS, "the hedge resolved at the cutoff, the budget less the reaping reserve");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended before the hedge resolved");
  });

  // With cropping on, an API image that answers late enough that its held-image wait would run past the cutoff, which holds back the crop allowance as well, is handed
  // back at the cutoff, the hedge aborting the livestream's still-running attempt and waiting for it to settle. A hold ordered after the cutoff would hand it back later.
  test("with cropping on, an API image whose wait would run past the cutoff is handed back at the cutoff, and the livestream's attempt is aborted and " +
    "settled", async () => {

    const run = startHedge({ cropping: true });

    await advance(run, HEDGE_DELAY_MS + 1100);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, CROPPED_CUTOFF_MS - HEDGE_DELAY_MS - 1100 - 1);

    assert.equal(run.atResolve, null, "the API image is held while the livestream runs on");
    assert.equal(run.livestream.calls[0]?.signal.aborted, false, "the livestream's attempt is still running just before the cutoff");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins at the cutoff");
    assert.equal(run.clock.now(), run.startedAt + CROPPED_CUTOFF_MS, "the hedge resolved at the cutoff, the budget less the reaping reserve and the crop allowance");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended before the hedge resolved");
  });

  // With cropping off, an API image that answers well before the cutoff is held for the livestream for the held-image wait alone and handed back when it ends, so a
  // controller image already in hand never waits out the rest of the budget.
  test("an API image in hand is held for the livestream for at most the held-image wait, and the livestream's attempt is aborted and settled before the hedge " +
    "resolves", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, HELD_IMAGE_WAIT_MS - 1);

    assert.equal(run.atResolve, null, "the API image is held while the livestream runs on");
    assert.equal(run.livestream.calls[0]?.signal.aborted, false, "the livestream's attempt is still running just before the held-image wait ends");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins when the held-image wait ends");
    assert.equal(run.clock.now(), run.startedAt + HEDGE_DELAY_MS + 500 + HELD_IMAGE_WAIT_MS, "the hedge resolved one held-image wait after the API answered");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended before the hedge resolved");
  });

  // The livestream's image arriving in the last instant of the held-image wait still replaces the held API image.
  test("the livestream's image replaces a held API image when the livestream answers inside the held-image wait", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, HELD_IMAGE_WAIT_MS - 1);
    run.livestream.answer(LIVESTREAM_IMAGE);

    assert.deepEqual(await resolved(run), { image: LIVESTREAM_IMAGE, source: "livestream" },
      "the livestream's image is preferred while it arrives inside the held-image wait");
    assert.equal(run.clock.pending, 0, "the held-image wait the hedge armed was disarmed as it resolved");
  });

  test("the livestream failing while an API image is held hands the API image back at once", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await advance(run, 500);
    run.livestream.answer(null);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins once the livestream fails");
    assert.ok(run.clock.now() < (run.startedAt + CROPPED_CUTOFF_MS), "the API image was handed back without waiting for the cutoff");
  });

  // The other loser: the livestream's image arriving first after the hedge point aborts the API attempt, and the hedge waits for it to settle before resolving.
  test("the livestream answering first after the hedge point wins, and the API attempt is aborted and settled before the hedge resolves", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.livestream.answer(LIVESTREAM_IMAGE);

    assert.deepEqual(await resolved(run), { image: LIVESTREAM_IMAGE, source: "livestream" }, "the livestream's image wins");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended before the hedge resolved");
  });

  test("the livestream declining after the hedge point leaves the API attempt to answer", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.livestream.answer(null);
    await advance(run, 1000);

    assert.equal(run.atResolve, null, "the hedge waits for the API attempt");

    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
  });

  test("the API attempt answering first with nothing leaves the livestream's answer", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(null);
    await advance(run, 1000);
    run.livestream.answer(LIVESTREAM_IMAGE);

    assert.deepEqual(await resolved(run), { image: LIVESTREAM_IMAGE, source: "livestream" }, "the livestream's image wins");
  });

  // No attempt outlives the acquisition: the acquisition's own abort, the budget's deadline or a caller's signal, ends every attempt and the hedge answers nothing.
  test("the acquisition's abort ends every attempt, and the hedge answers nothing", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.acquisition.abort();

    assert.equal(await resolved(run), null, "the hedge answers nothing once the acquisition has ended");
    assert.deepEqual(run.atResolve, EVERY_ATTEMPT_ENDED, "every attempt ended with the acquisition");
  });
});

/* The video filter chain an FFmpeg snapshot runs, read over a double whose crop is a sentinel and whose fit writes the width and height it was handed, so each row
 * reads the chain's order and the size the fit received. The fit's own filter text is HBPU's, and HBPU's suite holds it.
 */
describe("snapshotFilterArgs - the configured crop, then the fit inside the requested size, as one -filter:v", () => {

  const ffmpegOptions: Pick<FfmpegOptions, "cropFilter" | "fitFilter"> = {

    cropFilter: "crop=test",
    fitFilter: ({ height, width }): string => "fit=" + width.toString() + "x" + height.toString()
  };

  const request = { height: 1280, width: 960 };

  test("cropping on with a request crops first and then fits the cropped frame inside the request", () => {

    assert.deepEqual(snapshotFilterArgs({ cropping: true, ffmpegOptions, request }), [ "-filter:v", "crop=test,fit=960x1280" ], "the crop leads and the fit follows it");
  });

  test("cropping off with a request fits the frame inside the request alone", () => {

    assert.deepEqual(snapshotFilterArgs({ cropping: false, ffmpegOptions, request }), [ "-filter:v", "fit=960x1280" ], "the fit alone, at the requested size");
  });

  test("cropping on without a request crops alone", () => {

    assert.deepEqual(snapshotFilterArgs({ cropping: true, ffmpegOptions }), [ "-filter:v", "crop=test" ], "the crop alone, with no fit");
  });

  test("cropping off without a request runs no filter", () => {

    assert.deepEqual(snapshotFilterArgs({ cropping: false, ffmpegOptions }), [], "no filter arguments at all");
  });
});

/* The quiet answer a snapshot's FFmpeg source and the hardware decoder check hand their process, read with no process behind it: a routine failure is the one debug
 * sentence, and HBPU is told it was handled so it adds no report of its own.
 */
describe("quietOnFailed - the quiet answer to a failed one-shot FFmpeg pipeline", () => {

  test("a failed pipeline is answered with the one debug sentence and no report", () => {

    const sentence = "An FFmpeg pipeline whose failure is routine exited without completing, and its caller carries on without its output.";
    const log = capturingLog();
    const verdict = quietOnFailed(log)({ reason: new HbpuAbortError("failed", { cause: { exitCode: 1, exitSignal: null } }),
      stderrLog: ["An invented stderr line."] });

    assert.equal(verdict, "handled", "HBPU logs no report of its own");
    assert.deepEqual(log.entries, [{ level: "debug", message: sentence, params: [] }], "the one debug sentence is the whole of what the answer writes");
  });
});

// The sentence the quiet answer logs at debug and the line a failed crop logs at error, transcribed so a sentence that drifts in its one home reddens a row.
const QUIET_SENTENCE = "An FFmpeg pipeline whose failure is routine exited without completing, and its caller carries on without its output.";
const CROP_FAILED_LINE = "Unable to crop snapshot.";

// The bytes a fresh buffer hands a snapshot and the frame rate it reports for them, and the image each source and the crop pass answer with, all invented.
const FRESH_BYTES = Buffer.from("invented keyframe bytes from the buffer");
const FRESH_FPS = 15;
const FFMPEG_IMAGE = Buffer.from("an invented image from FFmpeg");
const CONTROLLER_IMAGE = Buffer.from("an invented image from the controller");
const CROPPED_IMAGE = Buffer.from("an invented cropped image");

// The options the delegate stub names for a snapshot's livestream, the ones the single-tier camera stack's delegate asks the buffer's channel with.
const SNAPSHOT_LIVESTREAM_OPTIONS: SnapshotLivestream["options"] = { discardOnDispose: true, segmentLength: PROTECT_SEGMENT_RESOLUTION };

// The init a snapshot's livestream delivers ahead of its media, invented: bytes no decoder reads here, described as a stream with no tracks.
const LIVESTREAM_INIT = Buffer.from("an invented livestream init");

// The init segment of a snapshot's livestream, in the shape unifi-protect's pool delivers it.
function livestreamInit(): Segment {

  return { codec: "h264", data: LIVESTREAM_INIT, description: { tracks: [] }, type: "init" };
}

// A snapshot whose FFmpeg runs go through the row's own exec process factory, and the handles a row reads: the host's clock, which the acquisition's hedge and
// deadline run on, the factory, the host, the delegate stub whose FFmpeg options every run is built over, the captured log and the snapshot under test.
interface FfmpegSnapshotRig {

  clock: TestClock;
  exec: TestExecProcessFactory;
  host: TestCameraHost;
  logEntries: readonly TestLogEntry[];
  snapshot: ProtectSnapshot;
  stream: TestStreamingDelegate;
}

// An acquisition the row started without awaiting it: its answer, and whether that answer has settled.
interface Acquisition {

  readonly result: Promise<Nullable<Buffer>>;
  readonly settled: boolean;
}

/* Build a ProtectSnapshot whose FFmpeg runs go through the row's own exec process factory. The buffer answers a fresh source when the row asks for one and nothing
 * otherwise, the delegate stub names a snapshot's livestream over the host's first channel only when the row hands a livestream double, which the host then hands
 * out for it, and the controller answers its invented image. Cropping is on only when the row asks for it, and a feature option answers only when the row names it.
 */
function arrangeFfmpegSnapshot(options: { crop?: boolean; features?: string[]; fresh?: boolean; livestream?: ControllableLivestreamDouble } = {}): FfmpegSnapshotRig {

  const exec = new TestExecProcessFactory();
  const { clock, controller, host, logEntries } = makeTestCameraHost({ execProcessFactory: exec });
  const features = options.features ?? [];
  const stream = new TestStreamingDelegate();
  const supervisor = makeTimeshiftSupervisorDouble();

  controllers.push(controller);

  host.hints.crop = options.crop ?? false;
  host.hints.highResSnapshots = true;
  host.hasFeature = (option: string): boolean => features.includes(option);
  host.snapshotFromController = (): Promise<Buffer> => Promise.resolve(CONTROLLER_IMAGE);
  supervisor.buffer.snapshotSource = (): SnapshotSource => (options.fresh ? { data: FRESH_BYTES, fps: FRESH_FPS, kind: "fresh" } : { kind: "empty" });
  stream.timeshift = supervisor as unknown as StreamingDelegate["timeshift"];
  host.stream = stream;

  if(options.livestream) {

    host.livestreamSubscriptions.push(options.livestream);
    stream.snapshotLivestreamAnswer = { channelProfile: makeChannelProfile(host), options: SNAPSHOT_LIVESTREAM_OPTIONS };
  }

  return { clock, exec, host, logEntries, snapshot: new ProtectSnapshot(host), stream };
}

// Start an acquisition for a request that names no size, without awaiting it, so a row can pull the lever of the run it waits on before it reads the answer.
function acquire(rig: FfmpegSnapshotRig): Acquisition {

  let settled = false;

  const result = rig.snapshot.getSnapshot();

  void result.then(() => { settled = true; }, () => { settled = true; });

  return {

    result,
    get settled(): boolean {

      return settled;
    }
  };
}

// The run the acquisition made at the given place among its runs, once it has made it, so an acquisition that never reaches the run fails the row here.
async function runAt(rig: FfmpegSnapshotRig, index: number, description: string): Promise<TestExecProcessFactory["createCalls"][number]> {

  await settleUntil(() => rig.exec.createCalls.length > index, { description: description + " to start" });

  return expectAt(rig.exec.createCalls, index, description);
}

// The acquisition's answer once it has settled, without the clock moving. An acquisition still waiting on a run the row has not ended fails the row here rather than at
// the suite's timeout.
async function answered(acquisition: Acquisition): Promise<Nullable<Buffer>> {

  await settleUntil(() => acquisition.settled, { description: "the snapshot acquisition to answer" });

  return acquisition.result;
}

// The exact command a snapshot's FFmpeg source hands FFmpeg for a request that names no size, from the shared head to the JPEG on standard output, with the decoder
// flags and the source's own input in their places.
function snapshotArgs(input: string[], decoder: string[] = []): string[] {

  return [ "-hide_banner", "-nostats", "-fflags", "+discardcorrupt+genpts", ...decoder, "-max_delay", "500000", "-flags", "low_delay", "-skip_frame", "nointra",
    ...input, "-fps_mode", "vfr", "-frames:v", "1", "-q:v", "2", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1" ];
}

// The input a fresh buffer's run reads: its own frame rate and probe size, from the bytes on standard input.
const FRESH_INPUT = [ "-r", FRESH_FPS.toString(), "-probesize", FRESH_BYTES.length.toString(), "-f", "mp4", "-i", "pipe:0" ];

describe("ProtectSnapshot's FFmpeg runs - the command, the input and what each ending answers", () => {

  test("a fresh buffer runs one FFmpeg over the delegate's options with its exact command and the buffer's bytes as input, and a clean exit's output is the snapshot",
    async () => {

      const rig = arrangeFfmpegSnapshot({ fresh: true });
      const decoder = [ "-hwaccel", "invented" ];

      rig.stream.videoDecoderArgs = decoder;

      const acquisition = acquire(rig);
      const run = await runAt(rig, 0, "the buffer's FFmpeg run");

      assert.equal(run.options, rig.stream.ffmpegOptions, "the run is built over the delegate's FFmpeg options");
      assert.deepEqual(run.init.args, snapshotArgs(FRESH_INPUT, decoder), "the exact command, the decoder's flags and the buffer's input in their places");
      assert.equal(run.init.stdin, FRESH_BYTES, "the buffer's bytes are the run's input");
      assert.equal(run.init.signal?.aborted, false, "the run carries a signal, standing while the acquisition runs");

      run.process.writeStdout(FFMPEG_IMAGE);
      run.process.exit({ exitCode: 0, exitSignal: null });

      assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the run's output is the snapshot");
      assert.equal(rig.exec.createCalls.length, 1, "the snapshot took one FFmpeg run");

      await endPendingProcesses([rig.exec]);
    });

  test("a failed exit of the buffer's run logs the quiet sentence once and the acquisition moves on to the next source", async () => {

    const rig = arrangeFfmpegSnapshot({ fresh: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the buffer's FFmpeg run");

    // The run writes an image before it fails, so the row tells a failed run, whose output is never served, from a clean run that wrote nothing.
    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 1, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the acquisition moved on to the controller's image");
    assert.equal(logCount(rig.logEntries, "debug", QUIET_SENTENCE), 1, "the failed run is answered with the quiet sentence, once");

    await endPendingProcesses([rig.exec]);
  });

  test("a buffer's run that fails to spawn logs the quiet sentence once, the acquisition moves on, and no rejection escapes", async () => {

    const rig = arrangeFfmpegSnapshot({ fresh: true });

    const image = await assertNoUnhandledRejections(async () => {

      const acquisition = acquire(rig);
      const run = await runAt(rig, 0, "the buffer's FFmpeg run");

      run.process.failSpawn(new Error("An invented spawn failure."));

      return answered(acquisition);
    });

    assert.ok(image?.equals(CONTROLLER_IMAGE), "the acquisition moved on to the controller's image");
    assert.equal(logCount(rig.logEntries, "debug", QUIET_SENTENCE), 1, "the spawn failure is answered with the quiet sentence, once");

    await endPendingProcesses([rig.exec]);
  });

  test("a controller image on a cropping camera is cropped by one FFmpeg run with its exact command and no ending callback, and its output is the snapshot",
    async () => {

      const rig = arrangeFfmpegSnapshot({ crop: true });
      const acquisition = acquire(rig);
      const run = await runAt(rig, 0, "the crop's FFmpeg run");

      assert.equal(run.options, rig.stream.ffmpegOptions, "the crop is built over the delegate's FFmpeg options");
      assert.deepEqual(run.init.args, [ "-hide_banner", "-nostats", "-i", "pipe:0", "-filter:v", "crop=320:240:16:8", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1" ],
        "the exact command, with the camera's crop filter");
      assert.equal(run.init.stdin, CONTROLLER_IMAGE, "the controller's image is the crop's input");
      assert.deepEqual(Object.keys(run.init).toSorted(), [ "args", "signal", "stdin" ], "the crop hands no ending callback, so its failure keeps HBPU's report");

      run.process.writeStdout(CROPPED_IMAGE);
      run.process.exit({ exitCode: 0, exitSignal: null });

      assert.ok((await answered(acquisition))?.equals(CROPPED_IMAGE), "the cropped image is the snapshot");
      assert.equal(rig.exec.createCalls.length, 1, "the crop is the one FFmpeg run, since neither FFmpeg source had a source to read");

      await endPendingProcesses([rig.exec]);
    });

  // The crop is built over the FFmpeg options the acquisition read as it began...a camera between one delegate and the next still crops the controller's image.
  test("a controller image on a cropping camera is still cropped when the camera's delegate is gone by the time the controller answers", async () => {

    const rig = arrangeFfmpegSnapshot({ crop: true });

    // The controller answers only once the camera has let its delegate go, which is where a rebuild leaves a camera for a time.
    rig.host.snapshotFromController = (): Promise<Buffer> => {

      rig.host.stream = undefined;

      return Promise.resolve(CONTROLLER_IMAGE);
    };

    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the crop's FFmpeg run");

    assert.equal(run.options, rig.stream.ffmpegOptions, "the crop is built over the FFmpeg options of the delegate the acquisition began on");
    assert.deepEqual(run.init.args, [ "-hide_banner", "-nostats", "-i", "pipe:0", "-filter:v", "crop=320:240:16:8", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1" ],
      "the exact command, with that delegate's crop filter");

    run.process.writeStdout(CROPPED_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(CROPPED_IMAGE), "the cropped image is the snapshot");

    await endPendingProcesses([rig.exec]);
  });

  test("a crop that fails logs the crop's error once, answers the uncropped image, and never logs the quiet sentence", async () => {

    const rig = arrangeFfmpegSnapshot({ crop: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the crop's FFmpeg run");

    run.process.exit({ exitCode: 1, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the uncropped image is the snapshot");
    assert.equal(logCount(rig.logEntries, "error", CROP_FAILED_LINE), 1, "the crop's failure is logged at error, once");
    assert.equal(logCount(rig.logEntries, "debug", QUIET_SENTENCE), 0, "the crop is never answered with the quiet sentence");

    await endPendingProcesses([rig.exec]);
  });

  test("a crop that fails to spawn logs the crop's error once and answers the uncropped image", async () => {

    const rig = arrangeFfmpegSnapshot({ crop: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the crop's FFmpeg run");

    run.process.failSpawn(new Error("An invented spawn failure."));

    assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the uncropped image is the snapshot");
    assert.equal(logCount(rig.logEntries, "error", CROP_FAILED_LINE), 1, "the crop's failure is logged at error, once");

    await endPendingProcesses([rig.exec]);
  });

  /* With no fresh buffer, the livestream source opens the livestream the delegate names, under its attempt's signal and with no option of its own added, reads past a
   * fragment that holds no keyframe, and releases the stream at the first fragment that starts with one, before its FFmpeg run is built. The run reads the init and
   * that fragment from its standard input, as the buffer's run reads the buffer's bytes.
   */
  test("with no fresh buffer, the livestream source waits past a fragment with no keyframe, releases its stream at the first keyframe and decodes the init and that " +
    "fragment", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const keyframe = makeKeyframeFragment();
    const acquisition = acquire(rig);

    await settleUntil(() => rig.host.livestreamCalls.length > 0, { description: "the snapshot's livestream to open" });

    const call = expectAt(rig.host.livestreamCalls, 0, "the snapshot's livestream call");
    const { signal, ...requested } = call.opts ?? {};

    assert.equal(call.channelProfile, rig.stream.snapshotLivestreamAnswer?.channelProfile, "the stream is the channel the delegate named");
    assert.deepEqual(requested, SNAPSHOT_LIVESTREAM_OPTIONS, "asked with the options the delegate named, and nothing added but the signal");
    assert.equal(signal?.aborted, false, "under a signal that stands while the attempt runs");

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeNonKeyframeFragment()));
    await settle();

    assert.equal(rig.exec.createCalls.length, 0, "a fragment with no keyframe builds no run");
    assert.equal(livestream.disposed, false, "and keeps the stream");

    livestream.push(makeMediaSegment(keyframe));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");
    const input = Buffer.concat([ LIVESTREAM_INIT, keyframe.data ]);

    assert.equal(livestream.disposed, true, "the stream was released before its run was built");
    assert.deepEqual(run.init.args, snapshotArgs([ "-r", makeChannelProfile(rig.host).channel.fps.toString(), "-probesize", input.length.toString(), "-f", "mp4", "-i",
      "pipe:0" ]), "the exact command, the channel's frame rate and the input's size in their places");
    assert.ok(run.init.stdin?.equals(input), "the init and the keyframe's fragment are the run's input");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the run's output is the snapshot");

    await endPendingProcesses([rig.exec]);
  });

  // A reconnect delivers a fresh init ahead of its media, and the fragment the livestream source settles on decodes against the init its own run began with.
  test("a livestream that reconnects before its keyframe decodes that keyframe against the fresh init", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const keyframe = makeKeyframeFragment();
    const reconnected = Buffer.from("an invented init after a reconnect");
    const acquisition = acquire(rig);

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeNonKeyframeFragment()));
    livestream.push({ codec: "h264", data: reconnected, description: { tracks: [] }, type: "init" });
    livestream.push(makeMediaSegment(keyframe, { discontinuity: true }));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");

    assert.ok(run.init.stdin?.equals(Buffer.concat([ reconnected, keyframe.data ])), "the fresh init and the keyframe's fragment are the run's input");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the run's output is the snapshot");

    await endPendingProcesses([rig.exec]);
  });

  test("under Debug.Video.Snapshot a snapshot's command opens with -loglevel level+verbose", async () => {

    const rig = arrangeFfmpegSnapshot({ features: ["Debug.Video.Snapshot"], fresh: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the buffer's FFmpeg run");

    assert.deepEqual(run.init.args, [ "-loglevel", "level+verbose", ...snapshotArgs(FRESH_INPUT) ], "the exact command, opening with the verbose log level");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });
    await answered(acquisition);

    await endPendingProcesses([rig.exec]);
  });

  test("a clean exit with no output answers no image from the buffer, and the acquisition moves on to the next source", async () => {

    const rig = arrangeFfmpegSnapshot({ fresh: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the buffer's FFmpeg run");

    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the empty output is no image, so the acquisition moved on to the controller's image");

    await endPendingProcesses([rig.exec]);
  });
});

// The debug line an answer leaves names its source by the label the answer carries: a keyframe's as the delegate that held it named it, read before the FFmpeg run
// turns it into an image, so a camera that stands on no delegate by the time FFmpeg answers still has its keyframe's source named, and every other source by its own.
describe("ProtectSnapshot's answer label for a keyframe and for the livestream", () => {

  test("a fresh keyframe's answer names its delegate's keyframe source, and still names it when the camera has lost its delegate by the time FFmpeg answers",
    async () => {

      const steady = arrangeFfmpegSnapshot({ fresh: true });
      const steadyAcquisition = acquire(steady);
      const steadyRun = await runAt(steady, 0, "the keyframe's FFmpeg run");

      steadyRun.process.writeStdout(FFMPEG_IMAGE);
      steadyRun.process.exit({ exitCode: 0, exitSignal: null });

      assert.ok((await answered(steadyAcquisition))?.equals(FFMPEG_IMAGE), "the keyframe answers the request");
      assert.equal(logCount(steady.logEntries, "debug", "Snapshot request for any size answered from the timeshift buffer."), 1,
        "the answer names the delegate's keyframe source");

      const rebuilt = arrangeFfmpegSnapshot({ fresh: true });
      const rebuiltAcquisition = acquire(rebuilt);
      const rebuiltRun = await runAt(rebuilt, 0, "the keyframe's FFmpeg run");

      // A rebuild of the camera's delegate lands while FFmpeg runs, leaving the camera on no delegate when the image comes back.
      rebuilt.host.stream = undefined;
      rebuiltRun.process.writeStdout(FFMPEG_IMAGE);
      rebuiltRun.process.exit({ exitCode: 0, exitSignal: null });

      assert.ok((await answered(rebuiltAcquisition))?.equals(FFMPEG_IMAGE), "the keyframe answers the request through the rebuild");
      assert.equal(logCount(rebuilt.logEntries, "debug", "Snapshot request for any size answered from the timeshift buffer."), 1,
        "and the answer still names the keyframe's source");

      await endPendingProcesses([ steady.exec, rebuilt.exec ]);
    });

  test("a livestream answer names the livestream", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const acquisition = acquire(rig);

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeKeyframeFragment()));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the livestream answers the request");
    assert.equal(logCount(rig.logEntries, "debug", "Snapshot request for any size answered from the livestream."), 1, "and the answer names the livestream");

    await endPendingProcesses([rig.exec]);
  });
});

/* The livestream source's stream ends with its attempt on every path: at the hedge's loss whether it was still establishing or already reading, at the acquisition's
 * deadline, as the stream ends, and as the stream fails. A failed stream answers nothing and leaves its recovery, its healing and its telling to the stream's owner,
 * and the acquisition then answers from the controller, as it does whenever the livestream declines. The source answers only where high-resolution snapshots are on,
 * a burst of requests shares one stream, a package camera asks the controller first, and a livestream image is cropped inside its own FFmpeg run.
 */
describe("ProtectSnapshot's livestream source - its stream released on every path, and the acquisition around it", () => {

  // The hedge's delay, the held-image wait and the acquisition's budget, which snapshot.ts keeps module-private, transcribed as the hedge rows transcribe them.
  const HEDGE_DELAY_MS = 2500;
  const HELD_IMAGE_WAIT_MS = 1000;
  const BUDGET_MS = 4990;

  const lossCases: { delivered: Segment[]; label: string }[] = [

    { delivered: [], label: "a stream that never delivers" },
    { delivered: [ livestreamInit(), makeMediaSegment(makeNonKeyframeFragment()) ], label: "a stream reading fragments with no keyframe" }
  ];

  for(const { delivered, label } of lossCases) {

    test(label + " is released when the controller's image wins the hedge, and builds no FFmpeg run", async () => {

      const livestream = makeControllableLivestreamDouble();
      const rig = arrangeFfmpegSnapshot({ livestream });
      const acquisition = acquire(rig);

      for(const segment of delivered) {

        livestream.push(segment);
      }

      await settleUntil(() => rig.host.livestreamCalls.length > 0, { description: "the snapshot's livestream to open" });
      rig.clock.advance(HEDGE_DELAY_MS);
      await settle();

      assert.equal(livestream.disposed, false, "the stream runs on beside the controller's image while the held-image wait lasts");

      rig.clock.advance(HELD_IMAGE_WAIT_MS);

      assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the controller's image answers");
      assert.equal(livestream.disposed, true, "the losing stream was released");
      assert.equal(rig.exec.createCalls.length, 0, "and no FFmpeg run was built");

      await endPendingProcesses([rig.exec]);
    });
  }

  test("a stream reading fragments with no keyframe is released as the acquisition's deadline lapses, and the acquisition answers nothing", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });

    rig.host.snapshotFromController = (): Promise<Buffer> => Promise.reject(new Error("An invented controller refusal."));

    const acquisition = acquire(rig);

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeNonKeyframeFragment()));
    await settleUntil(() => rig.host.livestreamCalls.length > 0, { description: "the snapshot's livestream to open" });
    rig.clock.advance(HEDGE_DELAY_MS);
    await settle();

    assert.equal(livestream.disposed, false, "the stream runs on once the controller has declined, the one answer left");

    rig.clock.advance(BUDGET_MS - HEDGE_DELAY_MS);

    assert.equal(await answered(acquisition), null, "the acquisition answers nothing");
    assert.equal(livestream.disposed, true, "the deadline's abort released the stream");
    assert.equal(logCount(rig.logEntries, "error", "Unable to retrieve a snapshot."), 1, "and the failure is told once");

    await endPendingProcesses([rig.exec]);
  });

  test("a stream that ends without a keyframe is released and declines at once, and the controller answers without waiting for the hedge point", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const acquisition = acquire(rig);

    livestream.push(livestreamInit());
    livestream.end();

    assert.ok((await answered(acquisition))?.equals(CONTROLLER_IMAGE), "the controller's image answers with the clock short of the hedge point");
    assert.equal(livestream.disposed, true, "the ended stream was released");

    await endPendingProcesses([rig.exec]);
  });

  test("a stream that fails answers nothing with one debug line and nothing louder, heals nothing, and the controller answers", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ features: ["Device.SelfHealing"], livestream });

    const image = await assertNoUnhandledRejections(async () => {

      const acquisition = acquire(rig);

      livestream.push(livestreamInit());
      livestream.throwError(new ProtectLivestreamUnavailableError("The invented livestream gave up.", { attempts: LIVE_SELF_HEAL_THRESHOLD, phase: "recovering" }));

      return answered(acquisition);
    });

    assert.ok(image?.equals(CONTROLLER_IMAGE), "the controller's image answers, and the failure never rejects the acquisition");
    assert.equal(logCount(rig.logEntries, "debug", "Unable to take a snapshot from the livestream"), 1, "the failure is one debug line");
    assert.deepEqual(rig.logEntries.filter(({ level }) => [ "error", "warn" ].includes(level)), [], "and nothing louder, which is the stream owner's to tell");
    assert.deepEqual(rig.host.rebootCalls, [], "a give-up past the self-heal threshold reboots nothing, which is the stream owner's to do");
    assert.equal(livestream.disposed, true, "the failed stream was released");

    await endPendingProcesses([rig.exec]);
  });

  test("concurrent requests share one acquisition, which opens one livestream and builds one FFmpeg run", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const first = acquire(rig);
    const second = acquire(rig);

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeKeyframeFragment()));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(first))?.equals(FFMPEG_IMAGE), "the first request takes the livestream's image");
    assert.ok((await answered(second))?.equals(FFMPEG_IMAGE), "and so does the request that joined it");
    assert.equal(rig.host.livestreamCalls.length, 1, "one livestream opened");
    assert.equal(rig.exec.createCalls.length, 1, "and one FFmpeg run was built");

    await endPendingProcesses([rig.exec]);
  });

  test("a camera without high-resolution snapshots never asks for a livestream, and the controller answers", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });

    rig.host.hints.highResSnapshots = false;

    assert.ok((await answered(acquire(rig)))?.equals(CONTROLLER_IMAGE), "the controller's image answers");
    assert.equal(rig.stream.snapshotLivestreamCalls, 0, "the delegate was never asked for a snapshot's livestream");
    assert.equal(rig.host.livestreamCalls.length, 0, "and none opened");
  });

  test("a livestream image on a cropping camera is cropped inside its own FFmpeg run and takes no crop pass", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ crop: true, livestream });
    const acquisition = acquire(rig);

    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeKeyframeFragment()));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");
    const args = run.init.args ?? [];

    assert.equal(args[args.indexOf("-filter:v") + 1], "crop=320:240:16:8", "the run crops the frame itself");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the run's image is the snapshot as it stands");
    assert.equal(rig.exec.createCalls.length, 1, "and no crop pass ran over it");

    await endPendingProcesses([rig.exec]);
  });

  test("a package camera asks the controller first, and a controller that declines leaves the livestream to answer, named as the livestream", async () => {

    const livestream = makeControllableLivestreamDouble();
    const rig = arrangeFfmpegSnapshot({ livestream });
    const refusal = Promise.withResolvers<Buffer>();

    rig.host.accessory.context.packageCamera = "AA:BB:CC:DD:EE:FF";
    rig.host.snapshotFromController = (): Promise<Buffer> => refusal.promise;

    const acquisition = acquire(rig);

    await settle();

    assert.equal(rig.host.livestreamCalls.length, 0, "the livestream waits on the controller");

    refusal.reject(new Error("An invented controller refusal."));
    livestream.push(livestreamInit());
    livestream.push(makeMediaSegment(makeKeyframeFragment()));

    const run = await runAt(rig, 0, "the livestream's FFmpeg run");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the livestream answers once the controller declines");
    assert.equal(logCount(rig.logEntries, "debug", "Snapshot request for any size answered from the livestream."), 1, "and the answer names the livestream");

    await endPendingProcesses([rig.exec]);
  });
});

/* The single-tier camera stack's delegate names the livestream a snapshot opens: the buffer's running channel, or the channel the buffer starts on while none runs,
 * asked as the buffer asks for it and with no urgency, or nothing where neither stands. The tier delegate's answer is read in stream-tier.test.ts.
 */
describe("the livestream a snapshot opens on the single-tier camera stack (snapshotLivestream)", () => {

  test("the delegate names a running buffer's channel ahead of the one the buffer starts on, asks as the buffer asks, and names nothing without a channel",
    async () => {

      const { controller, host } = makeTestCameraHost();

      controllers.push(controller);

      const starting = makeChannelProfile(host, 0);
      const running = makeChannelProfile(host, 1);
      const delegate = new ProtectStreamingDelegate(host, [[ 1920, 1080, 30 ]]);

      assert.equal(delegate.snapshotLivestream(), null, "with no buffer running and no channel to start one on, it names nothing");

      host.selectSubstrateChannel = (): ChannelProfile => starting;

      assert.deepEqual(delegate.snapshotLivestream(), { channelProfile: starting, options: SNAPSHOT_LIVESTREAM_OPTIONS },
        "with no buffer running, the channel the buffer starts on, asked as the buffer asks for it and with no urgency");

      host.livestreamSubscriptions.push(makeControllableLivestreamDouble());

      assert.equal(await delegate.timeshift?.buffer.start(running), true, "the vacuity guard: the buffer runs on another channel");
      assert.equal(delegate.snapshotLivestream()?.channelProfile, running, "a running buffer's channel comes first");

      // The snapshot shares the buffer's pooled session only while it asks exactly as the buffer's own request asks, so the comparison reads the buffer's recorded call
      // rather than a copy of its options.
      const bufferCall = expectAt(host.livestreamCalls, 0, "the buffer's own livestream call");
      const { bufferBacked, signal, urgency, ...bufferAsks } = bufferCall.opts ?? {};

      assert.equal(bufferBacked, true, "the vacuity guard: the call read is the buffer's own");
      assert.ok((signal !== undefined) && (urgency !== undefined), "the buffer's request carries its signal and urgency, which a snapshot's leaves out");
      assert.deepEqual(delegate.snapshotLivestream()?.options, bufferAsks, "the snapshot asks as the buffer's own request asks, less its mark, signal and urgency");

      delegate.shutdown();
    });
});

// HomeKit's snapshot entry point on the single-tier camera stack's delegate, over a camera host with the recording MQTT double, whose controller answers the stub's
// invented image: HomeKit's callback takes the image or the failure, and every image is published on the camera's snapshot topic, whoever asked for it.
describe("the snapshot request a delegate answers (handleSnapshotRequest)", () => {

  test("a request answers its callback with the image and publishes it on the camera's snapshot topic, a request with no image answers the failure, and a request " +
    "without a callback publishes the same way", async () => {

    const { controller, host, mqtt } = makeTestCameraHost({ mqtt: true });

    controllers.push(controller);
    assert.ok(mqtt, "the vacuity guard: the camera host stands the recording MQTT double");

    const delegate = new ProtectStreamingDelegate(host, [[ 1920, 1080, 30 ]]);
    const published = (): unknown[] => mqtt.publishedTo(host.mac + "/snapshot").map(({ payload }) => payload);
    const image = "data:image/jpeg;base64," + host.snapshotResult.toString("base64");
    const answers: { error: unknown; snapshot: unknown }[] = [];
    const callback: SnapshotRequestCallback = (error, snapshot): void => void answers.push({ error, snapshot });

    delegate.handleSnapshotRequest({ height: 360, width: 640 }, callback);
    await settle();

    assert.deepEqual([...answers], [{ error: undefined, snapshot: host.snapshotResult }], "HomeKit's callback takes the image");
    assert.deepEqual(published(), [image], "and the image is published on the camera's snapshot topic");

    delegate.handleSnapshotRequest();
    await settle();

    assert.deepEqual(published(), [ image, image ], "a request without a callback publishes its image the same way");

    host.isReachable = false;
    delegate.handleSnapshotRequest({ height: 360, width: 640 }, callback);
    await settle();

    const failure = answers[1]?.error;

    assert.equal(answers.length, 2, "a request with no image answers its callback once");
    assert.ok(failure instanceof Error, "with an error");
    assert.equal(failure.message, "Test Camera: Unable to retrieve a snapshot", "naming the failure");
    assert.equal(published().length, 2, "and publishes nothing");

    delegate.shutdown();
  });
});
