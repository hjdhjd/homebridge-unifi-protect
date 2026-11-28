/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * snapshot.test.ts: Behavior coverage of ProtectSnapshot's multi-source acquisition: the timeshift-freshness branch (finding #5), the package-camera ordering, the cache
 * window, the hedge that runs a slow RTSP attempt beside a delayed controller-API attempt, the video filter chain an FFmpeg snapshot runs, the quiet answer its
 * FFmpeg source hands a failed process, and the FFmpeg runs themselves: the command each FFmpeg source and the crop pass hand FFmpeg, and what a clean exit, a failed
 * exit and a spawn failure each answer. It also reads the debug line that names an answer's source, a keyframe's through a delegate rebuild among them, and HomeKit's
 * snapshot entry point on a real delegate: its callback and the image it publishes over MQTT.
 *
 * The acquisition chain tries the timeshift buffer first, then RTSP with the controller command hedged beside it once RTSP runs long, then the cache. The hedge's
 * timing and abort rules are driven directly through the exported hedgeSnapshotAttempts on the host's TestClock, with each attempt a controllable double, so a row
 * holds each attempt's answer and the instant it lands. The video filter chain is read the same way, through the exported snapshotFilterArgs over a double of the
 * camera's FFmpeg options whose crop and fit a row reads back, since the delegate stub the FFmpeg runs read carries a crop filter and no fit.
 *
 * Every FFmpeg run the acquisition makes, a source's and the crop pass's, goes through the platform's exec process factory, here HBPU's TestExecProcessFactory, so a
 * row reads a run's command and init from the recorded create call and drives its output and its exit with no FFmpeg anywhere. A run settles only on its lever and
 * the acquisition's deadline runs on the test clock, so such a row starts the acquisition without awaiting it, finds the run, pulls the lever, and only then reads
 * the answer, and every such row ends through the shared teardown. The rows ask for no size, since the stub renders no fit.
 *
 * The source-selection rows steer the timeshift buffer's snapshotSource to "stale" or "empty" so the buffer declines before its FFmpeg run, and wire the RTSP and
 * controller sources to decline too (no channel to select, the controller command rejects), so the whole chain resolves without producing (or caching) any image.
 * The assertions that matter are that a STALE buffer declines and notes it at debug (so a stalled buffer never serves, and then caches, a frozen image), that an EMPTY
 * buffer declines SILENTLY (no staleness to claim), and that in both cases the chain moves past the buffer to the next source. The freshness DECISION itself -
 * whether the buffer reads fresh, stale, or empty - is covered directly over ProtectTimeshiftBuffer in timeshift.test.ts.
 */
import type { FfmpegOptions, Nullable } from "homebridge-plugin-utils";
import { HbpuAbortError, onAbort } from "homebridge-plugin-utils";
import type { HedgedSnapshot, SnapshotAttempt } from "./snapshot.ts";
import { ProtectSnapshot, hedgeSnapshotAttempts, quietOnFailed, snapshotCutoff, snapshotFilterArgs } from "./snapshot.ts";
import type { TestClock, TestLogEntry } from "homebridge-plugin-utils/testing";
import { TestExecProcessFactory, assertNoUnhandledRejections, capturingLog, expectAt, logCount, settle, settleUntil } from "homebridge-plugin-utils/testing";
import { TestStreamingDelegate, makeTimeshiftSupervisorDouble } from "../testing.helpers.ts";
import { after, describe, test } from "node:test";
import { endPendingProcesses, makeChannelProfile, makeTestCameraHost } from "./testing.helpers.ts";
import type { ChannelProfile } from "./resolution.ts";
import { ProtectStreamingDelegate } from "./stream.ts";
import type { SnapshotRequestCallback } from "homebridge";
import type { SnapshotSource } from "./timeshift.ts";
import type { StreamingDelegate } from "./stream-delegate.ts";
import type { TestCameraHost } from "./testing.helpers.ts";
import assert from "node:assert/strict";

// Every host this suite builds shares its makeTestNvr AbortController. Aborting them in teardown releases the harness signals.
const controllers: AbortController[] = [];

after(() => {

  for(const controller of controllers) {

    controller.abort();
  }
});

// Build a ProtectSnapshot over a camera host whose timeshift buffer's snapshotSource is steered to the given decline kind, and whose RTSP and controller sources decline
// without spawning FFmpeg (no channel to select, the controller command rejects). The whole acquisition chain therefore runs spawn-free. selectCalls counts the RTSP
// channel selection so a test can prove the chain moved past the declined buffer, and clock is the host's test clock, which stamps and ages the snapshot cache.
function buildSnapshot(kind: "empty" | "stale"):
{ clock: TestClock; host: TestCameraHost; logEntries: readonly TestLogEntry[]; selectCalls: { count: number }; snapshot: ProtectSnapshot } {

  const { clock, controller, host, logEntries } = makeTestCameraHost();

  controllers.push(controller);

  // The timeshift/RTSP sources are gated behind high-resolution snapshots; enable it so the buffer source is actually consulted.
  host.hints.highResSnapshots = true;

  const stream = new TestStreamingDelegate();
  const supervisor = makeTimeshiftSupervisorDouble();

  supervisor.buffer.snapshotSource = (): SnapshotSource => ({ kind });
  stream.timeshift = supervisor as unknown as StreamingDelegate["timeshift"];
  host.stream = stream;

  // RTSP declines without spawning; count the calls to prove it was attempted after the buffer declined.
  const selectCalls = { count: 0 };

  host.selectChannel = (): null => {

    selectCalls.count++;

    return null;
  };

  // The controller source rejects too, so the whole chain resolves null without producing (or caching) any image.
  host.snapshotFromController = (): Promise<Buffer> => Promise.reject(new Error("controller declined"));

  return { clock, host, logEntries, selectCalls, snapshot: new ProtectSnapshot(host) };
}

describe("ProtectSnapshot timeshift freshness", () => {

  // #5: a stale buffer must NOT serve (and then cache) a frozen image. The buffer declines, notes the stale decline at debug, and the chain moves past it to the RTSP
  // source. With every source wired to decline the acquisition resolves null, so nothing frozen is served or cached.
  test("a stale buffer declines, notes it at debug, caches nothing, and the RTSP source is selected", async () => {

    const { logEntries, selectCalls, snapshot } = buildSnapshot("stale");

    const image = await snapshot.getSnapshot();

    await settle();

    assert.equal(image, null, "the stale buffer served nothing, and no source produced an image to cache");
    assert.ok(logCount(logEntries, "debug", "timeshift buffer is stale") >= 1, "the stale decline was noted at debug");
    assert.ok(selectCalls.count > 0, "the chain moved past the stale buffer and selected the RTSP source");
  });

  // #5: an empty buffer (no keyframe yet) declines SILENTLY - there is no staleness to claim - and the chain moves past it just the same.
  test("an empty buffer declines without staleness logging", async () => {

    const { logEntries, selectCalls, snapshot } = buildSnapshot("empty");

    const image = await snapshot.getSnapshot();

    await settle();

    assert.equal(image, null, "the empty buffer served nothing, and no source produced an image to cache");
    assert.equal(logCount(logEntries, "debug", "timeshift buffer is stale"), 0, "an empty buffer declines silently - no staleness is claimed");
    assert.ok(selectCalls.count > 0, "the chain moved past the empty buffer and selected the RTSP source");
  });
});

describe("ProtectSnapshot package-camera source ordering", () => {

  // The package camera's uniquely-ordered acquisition: with no timeshift snapshot, the package tries the Protect API before RTSP - its low frame rate makes an RTSP
  // response lengthy - so a succeeding controller snapshot must arrive carrying the packageCamera request flag with the RTSP source untouched. The row pins the
  // isPackageCameraContext branch's sense at this site: a flipped or absent predicate routes the package down the device ordering and selects RTSP first.
  test("a package-camera context tries the controller before RTSP and flags the package request", async () => {

    const { host, selectCalls, snapshot } = buildSnapshot("empty");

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
    assert.equal(selectCalls.count, 0, "the package ordering left the RTSP source untouched");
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

/* The hedge's timing and abort rules, driven on the camera host's test clock. RTSP runs alone until the hedge point, measured from the acquisition's start; a decline
 * before then starts the controller-API attempt at once; past it, the API attempt runs beside RTSP and the first image wins, except that an API image waits for
 * RTSP's for at most the held-image wait, never past the grace cutoff. Every row also reads what the hedge left behind the moment it resolved, because an attempt
 * still running then would outlive the acquisition's deadline.
 */
describe("hedgeSnapshotAttempts - a slow RTSP attempt hedged by a delayed controller-API attempt", () => {

  // The hedge's timing, which snapshot.ts keeps module-private, transcribed so a drift in any of it reddens a row: the controller-API attempt joins a still-running
  // RTSP attempt this long after the acquisition began, a held API image waits for RTSP for at most the held-image wait, and the cutoff it never waits past is the
  // acquisition budget less the reaping reserve, and less the crop allowance too when cropping is on.
  const HEDGE_DELAY_MS = 2500;
  const BUDGET_MS = 4990;
  const REAPING_RESERVE_MS = 250;
  const CROP_ALLOWANCE_MS = 1000;
  const HELD_IMAGE_WAIT_MS = 1000;
  const CUTOFF_MS = BUDGET_MS - REAPING_RESERVE_MS;
  const CROPPED_CUTOFF_MS = CUTOFF_MS - CROP_ALLOWANCE_MS;

  const API_IMAGE = Buffer.from("api-image");
  const RTSP_IMAGE = Buffer.from("rtsp-image");

  // A hedge in flight: its attempt doubles, the acquisition's own controller (whose abort stands for the budget's deadline), the clock, the budget's start, the
  // hedge's result, and each attempt's state read the moment that result settled.
  interface HedgeRun {

    readonly acquisition: AbortController;
    readonly api: AttemptDouble;
    readonly atResolve: { apiAborted?: boolean; apiSettled?: boolean; rtspAborted?: boolean; rtspSettled?: boolean } | null;
    readonly clock: TestClock;
    readonly result: Promise<Nullable<HedgedSnapshot>>;
    readonly rtsp: AttemptDouble;
    readonly startedAt: number;
  }

  // Start a hedge on a fresh camera host's clock. budgetSpentMs is the time the timeshift source already spent before RTSP starts, so the hedge begins that long
  // after the budget did. cropping is whether the camera's snapshots are cropped, by default on, and the hedge's cutoff is computed from it by the production
  // snapshotCutoff, as the acquisition computes it.
  function startHedge({ budgetSpentMs = 0, cropping = true }: { budgetSpentMs?: number; cropping?: boolean } = {}): HedgeRun {

    const { clock, controller } = makeTestCameraHost();

    controllers.push(controller);

    const startedAt = clock.now();
    const acquisition = new AbortController();
    const api = makeAttemptDouble(clock);
    const rtsp = makeAttemptDouble(clock);

    let atResolve: HedgeRun["atResolve"] = null;

    clock.advance(budgetSpentMs);

    const result = hedgeSnapshotAttempts({ api: api.attempt, clock, cutoffAt: snapshotCutoff({ cropping, startedAt }), rtsp: rtsp.attempt, signal: acquisition.signal,
      startedAt }).finally(() => {

      atResolve = { apiAborted: api.calls[0]?.signal.aborted, apiSettled: api.settled, rtspAborted: rtsp.calls[0]?.signal.aborted, rtspSettled: rtsp.settled };
    });

    return {

      acquisition,
      api,
      get atResolve(): HedgeRun["atResolve"] {

        return atResolve;
      },
      clock,
      result,
      rtsp,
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

  test("RTSP answering before the hedge point wins, and the controller-API attempt never starts", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.rtsp.answer(RTSP_IMAGE);

    assert.deepEqual(await resolved(run), { image: RTSP_IMAGE, source: "rtsp" }, "RTSP's image wins");

    await advance(run, HEDGE_DELAY_MS);

    assert.equal(run.api.calls.length, 0, "the hedge point passing after RTSP answered starts no API attempt");
  });

  // A hedge point that fires after RTSP has already declined must not start a second API attempt beside the one the decline started.
  test("an RTSP decline before the hedge point starts the API attempt at once, and the hedge point starts no second one", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.rtsp.answer(null);
    await settle();

    assert.equal(run.api.calls.length, 1, "the decline started the API attempt");
    assert.equal(run.api.calls[0]?.startedAt, run.startedAt + 1000, "the API attempt started the moment RTSP declined");

    await advance(run, HEDGE_DELAY_MS);

    assert.equal(run.api.calls.length, 1, "exactly one API attempt, with the hedge point passed");

    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
  });

  /* A hedge that resolves before its hedge point disarms that instant on its way out, so no timer it armed outlives the call. Nothing else on this clock is armed
   * once its first advance has run the harness's own startup timer, so an instant the hedge left armed is the one thing the clock would still hold.
   */
  test("an RTSP decline the API answers before the hedge point leaves nothing armed on the clock once the hedge resolves", async () => {

    const run = startHedge();

    await advance(run, 1000);
    run.rtsp.answer(null);
    await advance(run, 500);
    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
    assert.ok(run.clock.now() < (run.startedAt + HEDGE_DELAY_MS), "the hedge resolved before its hedge point");
    assert.equal(run.clock.pending, 0, "the hedge point the hedge armed was disarmed as it resolved");
  });

  // The hedge point is measured from the acquisition's start. With the timeshift source taking a second, RTSP starts at one second and the API attempt
  // joins it at two and a half seconds, not three and a half.
  test("the hedge point is measured from the acquisition's start, not from RTSP's", async () => {

    const run = startHedge({ budgetSpentMs: 1000 });

    assert.equal(run.rtsp.calls[0]?.startedAt, run.startedAt + 1000, "RTSP started once the timeshift source had spent its second");

    await advance(run, HEDGE_DELAY_MS - 1000 - 1);

    assert.equal(run.api.calls.length, 0, "no API attempt before the hedge point");

    await advance(run, 1);

    assert.equal(run.api.calls.length, 1, "the API attempt joined RTSP at the hedge point");
    assert.equal(run.api.calls[0]?.startedAt, run.startedAt + HEDGE_DELAY_MS, "the hedge point is the budget's start plus the hedge delay");

    run.rtsp.answer(RTSP_IMAGE);

    assert.deepEqual(await resolved(run), { image: RTSP_IMAGE, source: "rtsp" }, "RTSP's image wins once it arrives first");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended before the hedge resolved");
  });

  // The cutoff always holds back the reaping reserve, so the hedge's cleanup can kill and reap the losing RTSP attempt inside the budget, and holds back the crop
  // allowance too only when cropping is on, the one case a controller-API image still has a crop pass to run after the hedge.
  test("the cutoff is the budget less the reaping reserve with cropping off, and less the crop allowance too with cropping on", () => {

    const startedAt = 1000;

    assert.equal(snapshotCutoff({ cropping: false, startedAt }), startedAt + CUTOFF_MS, "with cropping off the cutoff holds back the reaping reserve alone");
    assert.equal(snapshotCutoff({ cropping: true, startedAt }), startedAt + CROPPED_CUTOFF_MS, "with cropping on it holds back the crop allowance as well");
  });

  // With cropping off, an API image that answers late enough that its held-image wait would run past the cutoff wins at the cutoff, the budget less the reaping
  // reserve, rather than at the end of that wait or of the budget, and the hedge aborts RTSP's still-running attempt itself and waits for it to settle, so neither
  // per-attempt signal is left live when the hedge resolves.
  test("with cropping off, a late API image is held only until the cutoff, and RTSP's attempt is aborted and settled before the hedge resolves", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 1500);
    run.api.answer(API_IMAGE);

    // The hedge arms its cutoff as it reads the API's answer, so the answer settles before the clock moves. A cutoff armed after the clock had already jumped toward
    // it would fire on whichever advance came next, and the row could not tell one cutoff from another.
    await settle();
    await advance(run, CUTOFF_MS - HEDGE_DELAY_MS - 1500 - 1);

    assert.equal(run.atResolve, null, "the API image is held while RTSP runs on");
    assert.equal(run.rtsp.calls[0]?.signal.aborted, false, "RTSP's attempt is still running just before the cutoff");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins at the cutoff");
    assert.equal(run.clock.now(), run.startedAt + CUTOFF_MS, "the hedge resolved at the cutoff, the budget less the reaping reserve");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended before the hedge resolved");
  });

  // With cropping on, an API image that answers late enough that its held-image wait would run past the cutoff, which holds back the crop allowance as well, is
  // handed back at the cutoff, the hedge aborting RTSP's still-running attempt and waiting for it to settle. A hold ordered after the cutoff would hand it back later.
  test("with cropping on, an API image whose wait would run past the cutoff is handed back at the cutoff, and RTSP's attempt is aborted and settled", async () => {

    const run = startHedge({ cropping: true });

    await advance(run, HEDGE_DELAY_MS + 1100);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, CROPPED_CUTOFF_MS - HEDGE_DELAY_MS - 1100 - 1);

    assert.equal(run.atResolve, null, "the API image is held while RTSP runs on");
    assert.equal(run.rtsp.calls[0]?.signal.aborted, false, "RTSP's attempt is still running just before the cutoff");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins at the cutoff");
    assert.equal(run.clock.now(), run.startedAt + CROPPED_CUTOFF_MS, "the hedge resolved at the cutoff, the budget less the reaping reserve and the crop allowance");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended before the hedge resolved");
  });

  // With cropping off, an API image that answers well before the cutoff is held for RTSP for the held-image wait alone and handed back when it ends, so a controller
  // image already in hand never waits out the rest of the budget.
  test("an API image in hand is held for RTSP for at most the held-image wait, and RTSP's attempt is aborted and settled before the hedge resolves", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, HELD_IMAGE_WAIT_MS - 1);

    assert.equal(run.atResolve, null, "the API image is held while RTSP runs on");
    assert.equal(run.rtsp.calls[0]?.signal.aborted, false, "RTSP's attempt is still running just before the held-image wait ends");

    await advance(run, 1);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins when the held-image wait ends");
    assert.equal(run.clock.now(), run.startedAt + HEDGE_DELAY_MS + 500 + HELD_IMAGE_WAIT_MS, "the hedge resolved one held-image wait after the API answered");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended before the hedge resolved");
  });

  // RTSP's image arriving in the last instant of the held-image wait still replaces the held API image.
  test("RTSP's image replaces a held API image when RTSP answers inside the held-image wait", async () => {

    const run = startHedge({ cropping: false });

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await settle();
    await advance(run, HELD_IMAGE_WAIT_MS - 1);
    run.rtsp.answer(RTSP_IMAGE);

    assert.deepEqual(await resolved(run), { image: RTSP_IMAGE, source: "rtsp" }, "RTSP's image is preferred while it arrives inside the held-image wait");
    assert.equal(run.clock.pending, 0, "the held-image wait the hedge armed was disarmed as it resolved");
  });

  test("RTSP failing while an API image is held hands the API image back at once", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(API_IMAGE);
    await advance(run, 500);
    run.rtsp.answer(null);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the held API image wins once RTSP fails");
    assert.ok(run.clock.now() < (run.startedAt + CROPPED_CUTOFF_MS), "the API image was handed back without waiting for the cutoff");
  });

  // The other loser: RTSP's image arriving first after the hedge point aborts the API attempt, and the hedge waits for it to settle before resolving.
  test("RTSP answering first after the hedge point wins, and the API attempt is aborted and settled before the hedge resolves", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.rtsp.answer(RTSP_IMAGE);

    assert.deepEqual(await resolved(run), { image: RTSP_IMAGE, source: "rtsp" }, "RTSP's image wins");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended before the hedge resolved");
  });

  test("RTSP declining after the hedge point leaves the API attempt to answer", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.rtsp.answer(null);
    await advance(run, 1000);

    assert.equal(run.atResolve, null, "the hedge waits for the API attempt");

    run.api.answer(API_IMAGE);

    assert.deepEqual(await resolved(run), { image: API_IMAGE, source: "api" }, "the API image wins");
  });

  test("the API attempt answering first with nothing leaves RTSP's answer", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.api.answer(null);
    await advance(run, 1000);
    run.rtsp.answer(RTSP_IMAGE);

    assert.deepEqual(await resolved(run), { image: RTSP_IMAGE, source: "rtsp" }, "RTSP's image wins");
  });

  // No attempt outlives the acquisition: the acquisition's own abort, the budget's deadline or a caller's signal, ends every attempt and the hedge answers nothing.
  test("the acquisition's abort ends every attempt, and the hedge answers nothing", async () => {

    const run = startHedge();

    await advance(run, HEDGE_DELAY_MS + 500);
    run.acquisition.abort();

    assert.equal(await resolved(run), null, "the hedge answers nothing once the acquisition has ended");
    assert.deepEqual(run.atResolve, { apiAborted: true, apiSettled: true, rtspAborted: true, rtspSettled: true }, "every attempt ended with the acquisition");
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

// A snapshot whose FFmpeg runs go through the row's own exec process factory, and the handles a row reads: the factory, the host, the delegate stub whose FFmpeg
// options every run is built over, the captured log and the snapshot under test.
interface FfmpegSnapshotRig {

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
 * otherwise, the RTSP source selects the host's first channel only when the row asks for it, and the controller answers its invented image. Cropping is on only when
 * the row asks for it, and a feature option answers only when the row names it.
 */
function arrangeFfmpegSnapshot(options: { crop?: boolean; features?: string[]; fresh?: boolean; rtsp?: boolean } = {}): FfmpegSnapshotRig {

  const exec = new TestExecProcessFactory();
  const { controller, host, logEntries } = makeTestCameraHost({ execProcessFactory: exec });
  const features = options.features ?? [];
  const stream = new TestStreamingDelegate();
  const supervisor = makeTimeshiftSupervisorDouble();

  controllers.push(controller);

  host.hints.crop = options.crop ?? false;
  host.hints.highResSnapshots = true;
  host.hasFeature = (option: string): boolean => features.includes(option);
  host.selectChannel = (): Nullable<ChannelProfile> => (options.rtsp ? makeChannelProfile(host) : null);
  host.snapshotFromController = (): Promise<Buffer> => Promise.resolve(CONTROLLER_IMAGE);
  supervisor.buffer.snapshotSource = (): SnapshotSource => (options.fresh ? { data: FRESH_BYTES, fps: FRESH_FPS, kind: "fresh" } : { kind: "empty" });
  stream.timeshift = supervisor as unknown as StreamingDelegate["timeshift"];
  host.stream = stream;

  return { exec, host, logEntries, snapshot: new ProtectSnapshot(host), stream };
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

  test("with no fresh buffer and a channel to select, the RTSP source runs one FFmpeg with its exact command and nothing on its input", async () => {

    const rig = arrangeFfmpegSnapshot({ rtsp: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the RTSP source's FFmpeg run");
    const channel = makeChannelProfile(rig.host);

    assert.deepEqual(run.init.args, snapshotArgs([ "-avioflags", "direct", "-r", channel.channel.fps.toString(), "-probesize", rig.stream.probesize.toString(),
      "-rtsp_transport", "tcp", "-i", channel.url ]), "the exact command, reading the channel's stream");
    assert.equal(run.init.stdin, undefined, "the RTSP source hands its run no input");

    await settle();

    assert.deepEqual(run.process.stdinWrites, [], "and nothing reaches the run's standard input");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the RTSP run's output is the snapshot");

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
describe("ProtectSnapshot's answer label for a keyframe and for the RTSP stream", () => {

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

  test("an RTSP answer names the RTSP stream", async () => {

    const rig = arrangeFfmpegSnapshot({ rtsp: true });
    const acquisition = acquire(rig);
    const run = await runAt(rig, 0, "the RTSP source's FFmpeg run");

    run.process.writeStdout(FFMPEG_IMAGE);
    run.process.exit({ exitCode: 0, exitSignal: null });

    assert.ok((await answered(acquisition))?.equals(FFMPEG_IMAGE), "the RTSP stream answers the request");
    assert.equal(logCount(rig.logEntries, "debug", "Snapshot request for any size answered from the RTSP stream."), 1, "and the answer names the RTSP stream");

    await endPendingProcesses([rig.exec]);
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
