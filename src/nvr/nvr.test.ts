/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * nvr.test.ts: Unit tests for the controller root's pure decision logic - the startup-resilient connect retry policy, the request-outcome classifier, the
 * removal-stability arithmetic, the disruption-expectation gating (the classification, its induced and recency halves, the episode latch and the grouping of livestream
 * interruptions), the induced-reboot resume decision, the scheduled-reboot arithmetic with the recording-count rule behind its deferral and the span of its expected
 * return, and the address override rule - plus the NvrHealth connection-input mapping those drive, and the real controller root's disabled-controller path, its stability
 * sweep's liveviews pass, its connect retry, its address override, the accessory cache saves its adoption asks for, the name it adds a camera under when the camera's own
 * name sanitizes to nothing or the user gave it a custom name, its removal of a package camera whose parent is gone, its device-removal cascade: the guards that leave an
 * accessory alone, the name each removal is logged under, the package camera a removal takes with it, and what a removal releases, how it tells each camera's livestream
 * episode, the lines its client logger shows through a scheduled reboot, and its stop.
 *
 * ProtectNvr itself is a composition root: its constructor stands up the event handler and the controller logging, and it transitively owns the entire device and
 * media graph. The response is to keep the *decisions* it makes in a pure leaf module (nvr-policy.ts) and assert those here, exercising the controller's real
 * behavior (the connect retry's schedules and reports, request-outcome-to-symptom mapping) without mocking a client. The connect retry's schedules are walked through
 * HBPU's own retry on a test clock, so the rows read the waits the retry actually asked for. The connection-input mapping is verified against the real NvrHealth
 * with an injected clock, so the test proves both the mapping and the reducer/window behavior it feeds.
 *
 * The root's one external boundary is its connect port, so a path that is the root's own rather than a decision it delegates runs through the real root: it is built
 * over the controller double's platform with a client double answering the port, a row that needs the library's own refusal keeping that platform and running the
 * real connect in the double's place, and the platform's shutdown registration is run at the end of each row so no process-global diagnostics subscription outlives
 * it. The device-removal cascade runs
 * through the real root the same way: it is a companion the root constructs (nvr-removal-cascade.ts), and the controller double constructs the same one, so the
 * cascade these rows record is the code every removal in either runs. The controller's own MQTT availability statements run through the real root over HBPU's MQTT
 * double.
 */
import { ACCESSORY_SAVE_WINDOW_MS, APIEvent, retry } from "homebridge-plugin-utils";
import type { ConnectFailure, ConnectFailureType } from "./nvr-policy.ts";
import type { ConnectOptions, ProtectCameraConfig, ProtectClient, ProtectLogging, ProtectNvrConfig, ProtectSensorConfig } from "unifi-protect";
import { G2_PRO_CHANNELS, G6_PRO_ENTRY_CHANNELS } from "../camera.fixtures.ts";
import { PROTECT_DEVICE_REMOVAL_DELAY_INTERVAL, PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS, PROTECT_LIVESTREAM_GROUP_WINDOW_MS, PROTECT_NVR_REBOOT_CONFIRM_GRACE_MS,
  PROTECT_NVR_REBOOT_INTERVAL, PROTECT_NVR_REBOOT_MIN_INTERVAL, PROTECT_NVR_REBOOT_RECENCY_MS, PROTECT_NVR_REMOVAL_STABILITY_WINDOW } from "../settings.ts";
import { PROTECT_REBOOT_ANTICIPATION_WINDOW_MS, PROTECT_RECOVERY_BACKOFF_KNOWN_MS, PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS, PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS,
  PROTECT_RECOVERY_STEADY_INTERVAL_MS, ProtectAbortedError, ProtectAuthError, ProtectAuthorizationError, ProtectBootstrapError, ProtectCertificateError,
  ProtectConfigurationError, ProtectNetworkError, ProtectProtocolError, ProtectRequestError, ProtectStallError, ProtectThrottledError, ProtectTimeoutError,
  channels as protectChannels } from "unifi-protect";
import { REBOOT_EXPECTED_RETURN_MS, UNREPORTED_CONTROLLER_RECORD, canTransition, classifyRebootAttempt, computeInitialRebootDelay, computeStableSince,
  connectFailureReading, countActiveRecordingViews, createConnectRetryPolicy, createLivestreamEpisodeLatch, createLivestreamGroupPolicy, isDisruptionExpected,
  isInducedDisruption, isRequestForController, isStabilityWindowElapsed, isSuccessfulRequest, isSupportedProtectVersion, isWithinRebootRecency, resolveOverrideAddress,
  shouldResumeFromInducedReboot } from "./nvr-policy.ts";
import { TEST_CLOCK_EPOCH, TestConnection, makeConnectedClient, makeNvrConfig, makeRootPlatform, makeTestNvr, restoreAccessories } from "./testing.helpers.ts";
import { TestClock, TestMqttClient, TestMqttClientFactory, assertNoUnhandledRejections, capturingLog, expectAt, formatLogEntry, linesAt, logCount, loggedAt,
  settle, settlePastMqttEnd, settleUntil } from "homebridge-plugin-utils/testing";
import type { TestHomebridgeApi, TestLogEntry } from "homebridge-plugin-utils/testing";
import { TestStateStore, TestStreamingDelegate, accessoryUuid, makeProtectState, makeRecordingDelegateDouble, makeTestAccessory } from "../testing.helpers.ts";
import { describe, test } from "node:test";
import { makeCameraConfig, makeSensorConfig } from "../devices/testing.helpers.ts";
import { LivestreamNarrator } from "./nvr-livestream-narration.ts";
import type { Nullable } from "homebridge-plugin-utils";
import { NvrHealth } from "./nvr-health.ts";
import type { NvrPhase } from "./nvr.ts";
import type { ProtectAccessory } from "../types.ts";
import { ProtectCamera } from "../devices/cameras/camera.ts";
import { ProtectNvr } from "./nvr.ts";
import type { StreamingDelegate } from "../media/stream-delegate.ts";
import type { TestProtectNvr } from "./testing.helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";

// The instant each health observer's test clock starts at, so the sliding window is driven by the test rather than wall time. Any nonzero epoch serves: the rows stamp
// every symptom from the same clock the observer reads, so only the window's arithmetic reaches an assertion.
const HEALTH_CLOCK_EPOCH = 1000000;

// A failure as the platform raises it for a socket, its errno on the code a transport reads.
function errnoError(code: string, detail: string): Error {

  return Object.assign(new Error(detail), { code });
}

// A request's failure as unifi-protect's transport raises one for a socket: its network error, over the errno the platform failed the request with.
function networkFailure(code: string, detail: string): ProtectNetworkError {

  return new ProtectNetworkError("A network error occurred communicating with the UniFi Protect controller.", { cause: errnoError(code, detail) });
}

// A status the controller answered a request with, as unifi-protect's request error carries it.
function answered(statusCode: number): ProtectRequestError {

  return new ProtectRequestError("The UniFi Protect controller answered the request with HTTP status " + statusCode.toString() + ".", { statusCode });
}

// What a bootstrap's fetch stage raises when the document's read fails, which unifi-protect carries as the cause.
function fetchFailed(cause: Error): ProtectBootstrapError {

  return new ProtectBootstrapError("Unable to fetch the UniFi Protect controller bootstrap.", { cause, stage: "fetch" });
}

// A fault other than a refusal, which is what a controller that declines the connection raises, and the reason a user reads for it.
const networkError = networkFailure("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:443");
const NETWORK_REASON = "A network error occurred communicating with the UniFi Protect controller: connect ECONNREFUSED 10.0.0.1:443";

// A refused sign-in, in the library's authentication error, the spelling a controller that rejects the configured credentials answers with.
const refusalError = new ProtectAuthError("bad credentials");

// A refused request rate in each of its spellings: bare, the 429 answer the library's request error carries, and wrapped, as the cause of the fetch-stage bootstrap
// error a refused bootstrap read arrives in.
const rateLimitError = answered(429);
const wrappedRateLimitError = fetchFailed(rateLimitError);

// A refused realtime upgrade, the codeless failure undici's empty WebSocket error leaves unifi-protect's socket to raise.
const realtimeRefusal = new ProtectNetworkError("The UniFi Protect realtime events API connection failed.", { cause: new TypeError("") });

// A deadline that elapsed with nothing answered, over the platform's own timeout rejection.
const deadlineError = new ProtectTimeoutError("The UniFi Protect controller did not respond before the request deadline elapsed.",
  { cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"), elapsedMs: 3500 });

// The privilege refusal a bootstrap read can meet, which unifi-protect's request path raises for a 403 and its fetch stage wraps.
const privilegeRefusal = fetchFailed(new ProtectAuthorizationError("The account lacks the privileges this operation requires on the UniFi Protect controller.",
  { statusCode: 403 }));

// Every spelling of a refusal the library reads as one: a refused identity, in its authentication error, a refused privilege, in its authorization error, and a
// refused request rate, the 429 answer its request error carries.
const REFUSAL_SPELLINGS = [ refusalError, new ProtectAuthorizationError("not an administrator"), rateLimitError ];

/* Walk HBPU's retry over a fresh connect retry policy on a test clock: each attempt fails with the next of the given errors, and the attempt after the last of them
 * connects. Each pass lets the failed attempt reach the wait the retry asks the clock for, then steps the clock to that wait's deadline, so the run walks the
 * policy's schedules on virtual time as the controller root's retry walks them.
 *
 * @param failures - The error each attempt fails with, in attempt order.
 *
 * @returns Every wait the retry asked the clock for, in order, and every failure the policy reported.
 */
async function walkConnectRetry(failures: readonly Error[]): Promise<{ reports: ConnectFailure[]; waits: number[] }> {

  const clock = new TestClock();
  const reports: ConnectFailure[] = [];
  const { backoff, shouldRetry } = createConnectRetryPolicy({ onFailure: (failure: ConnectFailure): void => void reports.push(failure) });

  let attempt = 0;

  const run = retry(async (): Promise<string> => {

    const failure = failures[attempt++];

    if(failure) {

      throw failure;
    }

    return "connected";
  }, { attempts: Infinity, backoff, clock, shouldRetry });

  for(const [index] of failures.entries()) {

    // eslint-disable-next-line no-await-in-loop -- Each failed attempt has to reach its wait before the clock can step to that wait's deadline.
    await settleUntil(() => clock.pending > 0, { description: "the wait after failure " + (index + 1).toString() });
    clock.advanceToNext();
  }

  assert.equal(await run, "connected", "the attempt after the last failure connects, so the run ends on the controller accepting it");

  return { reports, waits: [...clock.requested] };
}

describe("connect retry policy", () => {

  test("a fault other than a refusal waits out the library's recovery schedule, then holds at its steady floor", async () => {

    // More than one failure past the last staged delay, so the floor is shown to hold rather than to be one more rung.
    const failures = Array.from({ length: PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS.length + 2 }, () => networkError);

    assert.deepEqual((await walkConnectRetry(failures)).waits, [ ...PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS,
      PROTECT_RECOVERY_STEADY_INTERVAL_MS ]);
  });

  test("a refused sign-in, privilege or request rate, in every spelling, waits out the library's refusal schedule, then holds at its floor", async () => {

    const { backoff, steady } = PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS;
    // More than one failure past the last staged delay, so the floor is shown to hold rather than to be one more rung.
    const expected = [ ...backoff, steady, steady ];

    // Each spelling walks the whole schedule on its own, so a spelling the policy misread as an ordinary fault would open on the recovery schedule's first rung.
    for(const refusal of REFUSAL_SPELLINGS) {

      // eslint-disable-next-line no-await-in-loop -- Each spelling walks a retry of its own, and one walk at a time keeps each assertion's message its own spelling's.
      assert.deepEqual((await walkConnectRetry(Array.from({ length: expected.length }, () => refusal))).waits, expected, refusal.message);
    }

    // A refused identity, a refused privilege and a refused request rate are one class, so a run that moves among them walks one schedule rather than restarting it.
    const interleaved = Array.from({ length: expected.length }, (_, index) => REFUSAL_SPELLINGS[index % REFUSAL_SPELLINGS.length] ?? refusalError);

    assert.deepEqual((await walkConnectRetry(interleaved)).waits, expected);
  });

  test("a refusal a bootstrap error carries as its cause waits as the bare refusal does, and any other wrapped fault as an ordinary one", async () => {

    const { backoff, steady } = PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS;
    const refusalWaits = [ ...backoff, steady, steady ];

    /* The library's bootstrap wraps a refused document read, whether the controller refused the session, a privilege or the request rate, as the cause of a
     * fetch-stage bootstrap error. That is a controller that answered and refused, so the wrapper waits exactly as the bare refusal does.
     */
    for(const refusal of REFUSAL_SPELLINGS) {

      const wrapped = new ProtectBootstrapError("Unable to fetch the UniFi Protect controller bootstrap.", { cause: refusal, stage: "fetch" });

      // eslint-disable-next-line no-await-in-loop -- Each wrapper walks a retry of its own, and one walk at a time keeps each assertion's message its own refusal's.
      assert.deepEqual((await walkConnectRetry(Array.from({ length: refusalWaits.length }, () => wrapped))).waits, refusalWaits, refusal.message);
    }

    // A document that arrived and could not be read carries no refusal, so its wrapper walks the recovery schedule like any other fault.
    const unreadable = new ProtectBootstrapError("Unable to parse the UniFi Protect controller bootstrap.",
      { cause: new SyntaxError("Unexpected end of JSON input"), stage: "parse" });

    assert.deepEqual((await walkConnectRetry(Array.from({ length: PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS.length + 2 }, () => unreadable))).waits,
      [ ...PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS ]);
  });

  test("a request the controller answered with a status other than a rate limit waits out the library's recovery schedule, bare or wrapped", async () => {

    const recoveryWaits = [ ...PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS ];

    /* A 404 is an answer a controller gives while it reboots, and the library classifies it as the same request error it classifies a rate limit as. It refuses
     * nothing, because the controller is not yet serving the request rather than asking to be asked less often, so it walks the recovery schedule bare and as the
     * cause of a fetch-stage bootstrap error alike...a policy that read every request error as a refusal would open it on the refusal schedule's first rung.
     */
    const notFound = new ProtectRequestError("The UniFi Protect controller answered the request with HTTP status 404.", { statusCode: 404 });
    const wrapped = new ProtectBootstrapError("Unable to fetch the UniFi Protect controller bootstrap.", { cause: notFound, stage: "fetch" });

    for(const failure of [ notFound, wrapped ]) {

      // eslint-disable-next-line no-await-in-loop -- Each spelling walks a retry of its own, and one walk at a time keeps each assertion's message its own spelling's.
      assert.deepEqual((await walkConnectRetry(Array.from({ length: recoveryWaits.length }, () => failure))).waits, recoveryWaits, failure.message);
    }
  });

  test("a change of class restarts the new class's schedule at its first rung, whichever way the class changes", async () => {

    const [ firstRecovery, secondRecovery, thirdRecovery ] = PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS;
    const [ firstRefusal, secondRefusal ] = PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS.backoff;

    /* A run of ordinary faults, then refusals, then ordinary faults again. The retry hands each wait its own attempt number, which counts the whole run, so a wait
     * that read it would land each change partway down the new schedule rather than on its first rung.
     */
    const { waits } = await walkConnectRetry([ networkError, networkError, networkError, refusalError, refusalError, networkError, networkError ]);

    assert.deepEqual(waits, [ firstRecovery, secondRecovery, thirdRecovery, firstRefusal, secondRefusal, firstRecovery, secondRecovery ]);
  });

  test("every class of fault but a refused address is retried at every rung of its schedule, its steady floor included", () => {

    // More than one failure past the longer schedule's last staged delay, so each class is asked about on its floor as well as on each of its rungs.
    const run = Math.max(PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS.length, PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS.backoff.length) + 2;

    for(const failure of [ networkError, new TypeError("Cannot read properties of undefined (reading 'nvr')"), ...REFUSAL_SPELLINGS ]) {

      const { shouldRetry } = createConnectRetryPolicy();

      for(let attempt = 1; attempt <= run; attempt++) {

        assert.equal(shouldRetry(failure), true, "a fault the controller or the network can recover from is retried however long the run has lasted");
      }
    }
  });

  test("the connect retry policy stops at an address no URL can carry without reporting it, and retries a refused certificate, an unresolvable host and a " +
    "refused sign-in", () => {

    const reports: string[] = [];
    const { shouldRetry } = createConnectRetryPolicy({ onFailure: ({ reason }: ConnectFailure): void => void reports.push(reason) });

    // The library's own refusal of an address carrying more than a host and a port, worded as unifi-protect words it.
    assert.equal(shouldRetry(new ProtectConfigurationError("The controller address \"nvr.local/path\" carries more than a host and a port.")), false,
      "the same address is refused the same way on every attempt, so the run ends on the first");
    assert.deepEqual(reports, [], "and the veto reaches no report, so no retrying reason is said ahead of the caller's own line");

    /* The negative controls, each asked of the same policy, since the veto leaves the run's state alone. A refused certificate and an unresolvable host are faults an
     * operator fixes while the process runs, and a refused sign-in is fatal to the library yet still retried here, because a password corrected on the controller is
     * picked up by the next attempt...a veto reading the library's fatal class rather than the configuration class would stop the last of these.
     */
    const controls = [ new ProtectCertificateError({ cause: new Error("self-signed certificate"), host: "nvr.local" }),
      new ProtectNetworkError("Unable to resolve nvr.local.", { code: "ENOTFOUND" }), refusalError ];

    for(const control of controls) {

      assert.equal(shouldRetry(control), true, control.message);
    }

    assert.equal(reports.length, controls.length, "and each is reported as the retried fault it is");
  });

  test("a run reports every retried failure, a repeat of the same reason among them, because the memory of what was said is the caller's", async () => {

    /* Distinct error instances that read identically, which is the shape a refusal takes when each attempt throws afresh. A policy that held its own memory would hand
     * over the first of them alone, and the caller's repeat-demoting log would never see a repeat to demote.
     */
    const { reports } = await walkConnectRetry(Array.from({ length: 3 }, () => new ProtectAuthError("bad credentials")));

    assert.deepEqual(reports, Array.from({ length: 3 }, () => ({ level: "error", reason: "bad credentials", type: "refused-identity" })),
      "each attempt reports the reading and the text a user reads");

    // The same policy with no callback retries identically, so reporting is an addition to the verdict and never a change to it.
    assert.equal(createConnectRetryPolicy().shouldRetry(refusalError), true);
  });

  test("a report's reason carries the whole cause chain a user reads", async () => {

    const { reports } = await walkConnectRetry([fetchFailed(answered(503))]);

    assert.deepEqual(reports, [{ level: "warning",
      reason: "Unable to fetch the UniFi Protect controller bootstrap: The UniFi Protect controller answered the request with HTTP status 503", type: "status" }]);
  });

  test("a run that moves between failures reports each with its own reading, a return to an earlier failure included", async () => {

    const { reports } = await walkConnectRetry([ networkError, refusalError, networkError ]);

    assert.deepEqual(reports, [ { level: "warning", reason: NETWORK_REASON, type: "refused" }, { level: "error", reason: "bad credentials", type: "refused-identity" },
      { level: "warning", reason: NETWORK_REASON, type: "refused" } ]);
  });

  test("a rate limit reads as one whichever spelling it arrives in, and a run of them walks the refusal schedule without a restart", async () => {

    const { backoff, steady } = PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS;
    const expected = [ ...backoff, steady, steady ];

    /* A rate limit's bare and wrapped spellings read as different texts while every attempt meets the same controller asking to be asked less often, so the type is what
     * a caller compares. The run keeps one class throughout, so it walks the refusal schedule without a restart.
     */
    const { reports, waits } = await walkConnectRetry(Array.from({ length: expected.length },
      (_, index) => ((index % 2) === 0) ? rateLimitError : wrappedRateLimitError));

    assert.deepEqual(reports.map(({ level, type }) => ({ level, type })), Array.from({ length: expected.length }, () => ({ level: "warning", type: "rate-limit" })));
    assert.deepEqual(waits, expected);
  });
});

describe("the reading of a failed connect", () => {

  // The shapes whose construction would not sit on a table row, each as unifi-protect raises it. The pool reset and the certificate refusal are hand-spelled, because no
  // connect in this suite raises them...the connect double dials nothing, so no handshake ever refuses a certificate here.
  const PROTOCOL_MESSAGE = "The UniFi Protect controller returned a response that could not be parsed as JSON.";
  const parseFailed = new ProtectBootstrapError("Unable to parse the UniFi Protect controller bootstrap.",
    { cause: new ProtectProtocolError(PROTOCOL_MESSAGE, { cause: new SyntaxError("Unexpected end of JSON input") }), stage: "parse" });
  const applyFailed = new ProtectBootstrapError("Unable to apply the UniFi Protect controller bootstrap.",
    { cause: new TypeError("Cannot read properties of undefined (reading 'mac')"), stage: "apply" });
  const connectTimeout = new ProtectTimeoutError("The connection to the UniFi Protect controller timed out.",
    { cause: errnoError("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error"), elapsedMs: 10000 });
  const retriesExhausted = new ProtectNetworkError("The response from the UniFi Protect controller did not match the range or length the request expected.",
    { cause: errnoError("UND_ERR_REQ_RETRY", "Request failed") });
  const poolReset = new ProtectNetworkError("The request was interrupted because the connection pool was reset.",
    { cause: errnoError("UND_ERR_DESTROYED", "The client is destroyed") });
  const stall = new ProtectStallError("The UniFi Protect realtime events API produced no data within the watchdog window.", { silentForMs: 300000 });
  const breaker = new ProtectThrottledError("Requests to the UniFi Protect controller are throttled after repeated failures.", { cooldownMs: 30000 });
  const aborted = new ProtectAbortedError("The request was aborted by the caller's signal.", { cause: new DOMException("This operation was aborted", "AbortError") });
  const certificate = new ProtectCertificateError({ cause: errnoError("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"), host: "nvr.local:443" });
  const refusedLogin = new ProtectAuthError("Unable to authenticate with the UniFi Protect controller. Please check the configured address, username, and password.");
  const refusedSession = new ProtectAuthError("Authentication with the UniFi Protect controller failed.", { statusCode: 401 });

  /* One row for each shape a connect can end in, spelled as unifi-protect raises it, its cause included, so a row reads what a real failure carries. The rows named
   * hand-spelled are the exceptions: no connect in this suite raises that shape, and each is listed for the arm or the floor it holds. The reading's last arm is a
   * catch-all, so a shape nobody listed would read a level with no line in any diff, which is why each is listed rather than one standing for its class.
   */
  const READINGS: readonly { error: unknown; level: ConnectFailure["level"]; name: string; type: ConnectFailureType }[] = [

    { error: refusedLogin, level: "error", name: "a refused login", type: "refused-identity" },
    { error: fetchFailed(refusedSession), level: "error", name: "a refused session under a fetch wrapper", type: "refused-identity" },
    { error: privilegeRefusal.cause, level: "error", name: "a hand-spelled bare refused privilege", type: "refused-privilege" },
    { error: privilegeRefusal, level: "error", name: "a refused privilege under a fetch wrapper", type: "refused-privilege" },
    { error: answered(429), level: "warning", name: "a bare 429", type: "rate-limit" },
    { error: fetchFailed(answered(429)), level: "warning", name: "a wrapped 429", type: "rate-limit" },
    { error: answered(503), level: "warning", name: "a bare 503", type: "status" },
    { error: fetchFailed(answered(503)), level: "warning", name: "a wrapped 503", type: "status" },
    { error: answered(404), level: "warning", name: "a bare 404", type: "status" },
    { error: fetchFailed(answered(404)), level: "warning", name: "a wrapped 404", type: "status" },
    { error: answered(301), level: "warning", name: "a bare 301", type: "status" },
    { error: fetchFailed(answered(301)), level: "warning", name: "a wrapped 301", type: "status" },
    { error: new ProtectProtocolError(PROTOCOL_MESSAGE), level: "error", name: "a hand-spelled bare protocol error", type: "unreadable" },
    { error: parseFailed, level: "error", name: "a parse wrapper", type: "unreadable" },
    { error: applyFailed, level: "error", name: "an apply wrapper", type: "unreadable" },
    { error: new Error(UNREPORTED_CONTROLLER_RECORD), level: "error", name: "the plain Error the attempt throws for an answer it cannot use", type: "unreadable" },
    { error: new TypeError("Cannot read properties of undefined (reading 'nvr')"), level: "error", name: "a hand-spelled bare TypeError", type: "unreadable" },
    { error: networkFailure("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:443"), level: "warning", name: "ECONNREFUSED", type: "refused" },
    { error: networkFailure("ECONNRESET", "read ECONNRESET"), level: "warning", name: "ECONNRESET", type: "reset" },
    { error: networkFailure("EHOSTUNREACH", "connect EHOSTUNREACH 10.0.0.1:443"), level: "warning", name: "EHOSTUNREACH", type: "unreachable" },
    { error: networkFailure("EHOSTDOWN", "connect EHOSTDOWN 10.0.0.1:443"), level: "warning", name: "EHOSTDOWN", type: "unreachable" },
    { error: networkFailure("ENETDOWN", "connect ENETDOWN 10.0.0.1:443"), level: "warning", name: "ENETDOWN", type: "unreachable" },
    { error: networkFailure("ETIMEDOUT", "connect ETIMEDOUT 10.0.0.1:443"), level: "warning", name: "ETIMEDOUT", type: "unreachable" },
    { error: deadlineError, level: "warning", name: "a request deadline over its DOMException", type: "timeout" },
    { error: connectTimeout, level: "warning", name: "UND_ERR_CONNECT_TIMEOUT", type: "connect-timeout" },
    { error: networkFailure("UND_ERR_SOCKET", "other side closed"), level: "warning", name: "UND_ERR_SOCKET", type: "transport" },
    { error: retriesExhausted, level: "warning", name: "UND_ERR_REQ_RETRY", type: "retries-exhausted" },
    { error: poolReset, level: "warning", name: "a hand-spelled UND_ERR_DESTROYED", type: "destroyed" },
    { error: networkFailure("ERR_SSL_WRONG_VERSION_NUMBER", "wrong version number"), level: "warning", name: "ERR_SSL_WRONG_VERSION_NUMBER", type: "transport" },
    { error: realtimeRefusal, level: "warning", name: "a codeless realtime refusal", type: "transport" },
    { error: stall, level: "warning", name: "a stalled upgrade", type: "transport" },
    { error: breaker, level: "warning", name: "a hand-spelled open breaker", type: "transport" },
    { error: aborted, level: "warning", name: "an aborted request", type: "timeout" },
    { error: networkFailure("ENOTFOUND", "getaddrinfo ENOTFOUND nvr.invalid"), level: "error", name: "ENOTFOUND", type: "no-such-host" },
    { error: networkFailure("EAI_AGAIN", "getaddrinfo EAI_AGAIN nvr.local"), level: "warning", name: "EAI_AGAIN", type: "dns" },
    { error: certificate, level: "error", name: "a hand-spelled coded certificate refusal", type: "certificate" }
  ];

  for(const { error, level, name, type } of READINGS) {

    test(name + " reads " + type + " at " + level, () => {

      assert.deepEqual(connectFailureReading(error), { level, type });
    });
  }

  // A level belongs to a type alone, because a caller's repeat-demoting log compares the type and a repeat of one could otherwise hide a change of level.
  test("no type reads at more than one level", () => {

    const levels = new Map<ConnectFailureType, Set<string>>();

    for(const { error } of READINGS) {

      const { level, type } = connectFailureReading(error);

      levels.set(type, (levels.get(type) ?? new Set<string>()).add(level));
    }

    assert.deepEqual([...levels].filter(([ , read ]) => read.size > 1), []);
  });
});

describe("the Protect version floor", () => {

  /* The comparison reads the major number alone, so a high minor number leaves a version below the floor where it is, and a later major version passes with no code
   * change, one with more digits than the floor's among them. An empty string has no number to read, so it stays refused.
   */
  for(const version of [ "5.0.0", "6.0.0", "6.2.1", "6.99.1", "" ]) {

    test("the version " + JSON.stringify(version) + " reads as unsupported", () => {

      assert.equal(isSupportedProtectVersion(version), false);
    });
  }

  // A leading v has no number to open on, so it stays refused whatever follows it, even at the floor. No controller is known to send one.
  for(const version of [ "v7.3.70", "v6.2.1" ]) {

    test("the version " + JSON.stringify(version) + " reads as unsupported", () => {

      assert.equal(isSupportedProtectVersion(version), false);
    });
  }

  // The major number is all the comparison reads, so a pre-release tag after it passes, and so does whitespace ahead of it. No controller is known to send one.
  for(const version of [ "7.3.70-beta.1", "7-beta", " 7.3.70" ]) {

    test("the version " + JSON.stringify(version) + " reads as supported", () => {

      assert.equal(isSupportedProtectVersion(version), true);
    });
  }

  for(const version of [ "7.0.0", "7.3.70", "8.0.0", "10.1.2" ]) {

    test("the version " + JSON.stringify(version) + " reads as supported", () => {

      assert.equal(isSupportedProtectVersion(version), true);
    });
  }
});

describe("the address override rule", () => {

  /* The option outranks the legacy per-controller property. An option that sets nothing - unset, turned off, or enabled with an empty value - leaves the answer to
   * the legacy property, so an emptied field never resolves the cameras against nothing, and with neither source configured there is no override at all.
   */
  test("the option outranks the legacy property, and an option that sets nothing leaves the answer to it", () => {

    assert.deepEqual(resolveOverrideAddress({ legacy: "legacy.example", option: "option.example" }), { address: "option.example", kind: "resolved" },
      "the option outranks the legacy property");

    for(const option of [ undefined, null, "" ]) {

      const label = "option " + JSON.stringify(option);

      assert.deepEqual(resolveOverrideAddress({ legacy: "legacy.example", option }), { address: "legacy.example", kind: "resolved" },
        label + ": the legacy property answers");
      assert.deepEqual(resolveOverrideAddress({ legacy: undefined, option }), { kind: "absent" }, label + ": with no legacy property there is no override");
    }
  });

  /* A plain IPv6 address resolves as it stands, bracketed only where a URL is composed from it. One carrying an IPv6 zone cannot stand in a URL, so it is refused,
   * naming the address, whichever source supplies it, and a refused option never falls through to the legacy property it outranks.
   */
  test("an address carrying an IPv6 zone is refused whichever source supplies it, and a plain IPv6 address resolves as it stands", () => {

    assert.deepEqual(resolveOverrideAddress({ legacy: undefined, option: "fd00::1" }), { address: "fd00::1", kind: "resolved" }, "a plain IPv6 address resolves");
    assert.deepEqual(resolveOverrideAddress({ legacy: "fe80::1%en0", option: null }), { address: "fe80::1%en0", kind: "refused" },
      "a zoned legacy property is refused");
    assert.deepEqual(resolveOverrideAddress({ legacy: "legacy.example", option: "fe80::1%en0" }), { address: "fe80::1%en0", kind: "refused" },
      "a zoned option is refused rather than falling through to the legacy property");
  });
});

describe("request-outcome classifier", () => {

  test("a 2xx response is a success", () => {

    assert.equal(isSuccessfulRequest({ statusCode: 200 }), true);
    assert.equal(isSuccessfulRequest({ statusCode: 299 }), true);
  });

  test("a non-2xx response is a failure", () => {

    assert.equal(isSuccessfulRequest({ statusCode: 401 }), false);
    assert.equal(isSuccessfulRequest({ statusCode: 500 }), false);
    assert.equal(isSuccessfulRequest({ statusCode: 199 }), false);
    assert.equal(isSuccessfulRequest({ statusCode: 300 }), false);
  });

  test("a transport-level error is a failure even absent a status", () => {

    assert.equal(isSuccessfulRequest({ error: "ECONNRESET" }), false);
    assert.equal(isSuccessfulRequest({ error: "timeout", statusCode: 200 }), false);
  });

  test("an absent status with no error is a failure", () => {

    assert.equal(isSuccessfulRequest({}), false);
  });
});

describe("NvrHealth connection-input mapping", () => {

  test("a run of request failures drives the controller degraded then stressed", () => {

    const clock = new TestClock(HEALTH_CLOCK_EPOCH);
    const health = new NvrHealth(clock);

    // Five weighted failures cross the degraded threshold; twelve cross stressed. The mapping under test is request-outcome -> apiError/apiSuccess symptom; the
    // thresholds and window are the unchanged reducer behavior this exercises end to end.
    for(let count = 0; count < 5; count++) {

      health.observe({ at: clock.now(), kind: "apiError" });
    }

    assert.equal(health.state, "degraded");

    for(let count = 0; count < 7; count++) {

      health.observe({ at: clock.now(), kind: "apiError" });
    }

    assert.equal(health.state, "stressed");
  });

  test("request successes count as recovery evidence against failures", () => {

    const clock = new TestClock(HEALTH_CLOCK_EPOCH);
    const health = new NvrHealth(clock);

    // Drive to degraded, then feed successes: the weighted count falls below the release bound and the controller returns to healthy. This pins that a 2xx maps to
    // apiSuccess (recovery), the counterpart of the failure mapping.
    for(let count = 0; count < 6; count++) {

      health.observe({ at: clock.now(), kind: "apiError" });
    }

    assert.equal(health.state, "degraded");

    for(let count = 0; count < 6; count++) {

      health.observe({ at: clock.now(), kind: "apiSuccess" });
    }

    assert.equal(health.state, "healthy");
  });

  test("a library throttle latches stressed, and release alone does not auto-recover", () => {

    const clock = new TestClock(HEALTH_CLOCK_EPOCH);
    const health = new NvrHealth(clock);

    // throttleEntered maps to the libraryThrottleEntered symptom, which short-circuits to stressed regardless of the symptom count.
    health.observe({ at: clock.now(), kind: "libraryThrottleEntered" });
    assert.equal(health.state, "stressed");

    // throttleExited releases the latch but, by NvrHealth's documented contract, does NOT itself reset the state - recovery waits for organic improvement (success
    // events accumulating in the window), not the mere release. So after release the state steps down one level to degraded, not all the way to healthy.
    health.observe({ at: clock.now(), kind: "libraryThrottleReleased" });
    assert.equal(health.state, "degraded");

    // Organic recovery: a run of successes drives the weighted count below the release bound and returns the controller to healthy. This is the throttle-released-then-
    // recovered path the connection rails feed end to end.
    for(let count = 0; count < 4; count++) {

      health.observe({ at: clock.now(), kind: "apiSuccess" });
    }

    assert.equal(health.state, "healthy");
  });
});

describe("removal stability arithmetic", () => {

  // The stability window the production gate uses, restated here as a plain literal so these clock-free cases read independently of the settings constant.
  const windowMs = 600000;
  const nowMs = 1000000;

  test("a long-up controller at first good-state is trusted immediately", () => {

    // First good-state entry (hasStabilizedBefore false) with an uptime well past the window: the backdate clamps to exactly one window, so the window has already
    // elapsed at now and a removal is permitted right away.
    const stableSinceMs = computeStableSince({ hasStabilizedBefore: false, nowMs, uptimeMs: windowMs + 500000, windowMs });

    assert.equal(stableSinceMs, nowMs - windowMs);
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs, windowMs }), true);
  });

  test("a short-up controller at first good-state must still wait out the remainder", () => {

    // First good-state entry with an uptime shorter than the window: the backdate counts from boot, so the gate stays closed now and opens only once the full window has
    // elapsed since boot (now + the uncovered remainder).
    const uptimeMs = 180000;
    const stableSinceMs = computeStableSince({ hasStabilizedBefore: false, nowMs, uptimeMs, windowMs });

    assert.equal(stableSinceMs, nowMs - uptimeMs);
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs, windowMs }), false);
    assert.equal(isStabilityWindowElapsed({ nowMs: stableSinceMs + windowMs, stableSinceMs, windowMs }), true);
  });

  test("a recovery counts from now and ignores uptime", () => {

    // A later good-state entry (hasStabilizedBefore true) always counts from now regardless of how long the controller process has been up - a disruption we observed
    // resets our trust - so even a huge uptime leaves the gate closed until a fresh full window elapses.
    const stableSinceMs = computeStableSince({ hasStabilizedBefore: true, nowMs, uptimeMs: windowMs * 10, windowMs });

    assert.equal(stableSinceMs, nowMs);
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs, windowMs }), false);
  });

  test("the window is elapsed at exactly the boundary", () => {

    // The gate is a >= comparison, so the instant the elapsed time equals the window the controller is stable; one millisecond before it is not.
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs: nowMs - windowMs, windowMs }), true);
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs: nowMs - windowMs + 1, windowMs }), false);
  });

  test("a null stable-since is never elapsed", () => {

    // Null means the controller is not currently good (mid-disruption), so the gate is closed no matter the window.
    assert.equal(isStabilityWindowElapsed({ nowMs, stableSinceMs: null, windowMs }), false);
  });
});

describe("livestream disruption gating", () => {

  // The induced predicate the livestream-subsystem sites share. We pin every phase so a wrong set is caught - including a `!== "running"` flip that would fold
  // `connecting` into the induced set and silence a startup/reconnection disruption the operator should see.
  test("isInducedDisruption is true only for the induced phases", () => {

    assert.equal(isInducedDisruption("running"), false);
    assert.equal(isInducedDisruption("connecting"), false);
    assert.equal(isInducedDisruption("rebooting"), true);
    assert.equal(isInducedDisruption("shuttingDown"), true);
  });

  // The recency half of the per-camera quiet gate - the second predicate the interruption edge ORs together. A blip inside the window of an observed reboot is that
  // reboot's tail (quiet); at or past the window, or with no reboot observed this process, it is a genuine drop (loud). The comparison is strict-less-than, so the
  // window boundary is pinned on BOTH sides. The null case pairs with a SMALL nowMs so a mutant dropping the `!== null` guard would compute 0 - null === 0 < window and
  // flip the case to true - the guard genuinely matters here rather than being masked by a large nowMs.
  test("isWithinRebootRecency is true only within the window of an observed reboot", () => {

    const windowMs = 60000;
    const lastRebootMs = 1000;

    // Observed well within the window: quiet.
    assert.equal(isWithinRebootRecency({ lastRebootMs, nowMs: lastRebootMs + 1, windowMs }), true);

    // The window boundary, both sides: one millisecond short is still within (<), exactly the window is out (the comparison is strict-less-than).
    assert.equal(isWithinRebootRecency({ lastRebootMs, nowMs: lastRebootMs + windowMs - 1, windowMs }), true);
    assert.equal(isWithinRebootRecency({ lastRebootMs, nowMs: lastRebootMs + windowMs, windowMs }), false);

    // Comfortably past the window: loud.
    assert.equal(isWithinRebootRecency({ lastRebootMs, nowMs: lastRebootMs + windowMs + 5000, windowMs }), false);

    // No reboot observed this process. The small nowMs means removing the null guard would compute 0 - null < window and wrongly read as within-window.
    assert.equal(isWithinRebootRecency({ lastRebootMs: null, nowMs: 0, windowMs }), false);
  });

  // The composed classification every disruption-facing narration consults. The cells cover each way an answer can arise: the induced half standing alone (no reboot has
  // ever been observed, so only the phase can answer yes), the settling-tail half standing alone (a controller already back to running), and the two ways the answer is
  // no - the window elapsed, and no reboot observed at all. A mutant dropping either half fails a cell.
  test("isDisruptionExpected is true for an induced phase or an observed reboot's settling tail", () => {

    const windowMs = 60000;
    const lastRebootMs = 1000;

    // The induced half alone: no reboot observed this process, so the phase is the only thing that can classify this as expected.
    assert.equal(isDisruptionExpected({ lastRebootMs: null, nowMs: 0, phase: "rebooting", windowMs }), true);

    // The settling-tail half alone: the plugin has concluded the reboot and returned to running, and the blip lands inside the observed reboot's window.
    assert.equal(isDisruptionExpected({ lastRebootMs, nowMs: lastRebootMs + 1, phase: "running", windowMs }), true);

    // A running controller with the window elapsed - a genuine single-camera drop, and the reason the tail half is a window rather than a permanent quieting.
    assert.equal(isDisruptionExpected({ lastRebootMs, nowMs: lastRebootMs + windowMs, phase: "running", windowMs }), false);

    // A running controller with no reboot observed this process: nothing makes this disruption expected.
    assert.equal(isDisruptionExpected({ lastRebootMs: null, nowMs: 0, phase: "running", windowMs }), false);
  });

  // A camera holding several streams open is one camera: its episode opens at its first stream, which latches the classification, and ends at its last, reporting the
  // longest downtime among the streams that recovered.
  test("the latch opens a camera's episode at its first stream and ends it at its last, with the longest downtime", () => {

    const latch = createLivestreamEpisodeLatch();

    assert.equal(latch.record("camA:0", "camA", false), true, "the first stream opens the camera's episode");
    assert.equal(latch.record("camA:1", "camA", true), false, "a second stream joins it");
    assert.equal(latch.consume("camA:0", { cameraId: "camA", downtimeMs: 3000 }), null, "the camera's episode stays open while a stream does");
    assert.deepEqual(latch.consume("camA:1", { cameraId: "camA", downtimeMs: 1000 }), { cameraId: "camA", downtimeMs: 3000, narrations: [], quiet: false },
      "the last stream ends it, with the longest downtime and the first stream's classification");
    assert.equal(latch.record("camA:0", "camA", true), true, "and the camera's next interruption opens a new episode");
  });

  // A stream that ends without recovering carries no downtime, so a camera none of whose streams recovered ends with none, and one recovered stream is enough for the
  // camera to end recovered, whichever stream leaves last.
  test("a camera whose streams all ended without recovering ends with no downtime, and one recovered stream ends it recovered", () => {

    const latch = createLivestreamEpisodeLatch();

    latch.record("camA:0", "camA", false);
    latch.record("camA:1", "camA", false);
    latch.consume("camA:0", { cameraId: "camA" });

    assert.deepEqual(latch.consume("camA:1", { cameraId: "camA" }), { cameraId: "camA", downtimeMs: null, narrations: [], quiet: false },
      "every stream let go leaves nothing recovered");

    latch.record("camA:0", "camA", false);
    latch.record("camA:1", "camA", false);
    latch.consume("camA:0", { cameraId: "camA", downtimeMs: 2000 });

    assert.equal(latch.consume("camA:1", { cameraId: "camA" })?.downtimeMs, 2000, "a recovered stream ends the camera recovered though another was let go last");
  });

  // A recovery the ledger does not hold, a foreign stream or one whose camera's removal reclaimed it, is an episode of its own told as a genuine drop where its camera
  // holds nothing else open, and an end it does not hold says nothing.
  test("a recovery the latch does not hold ends a genuine drop of its own where its camera holds nothing else open", () => {

    const latch = createLivestreamEpisodeLatch();

    assert.deepEqual(latch.consume("absent", { cameraId: "camA", downtimeMs: 1000 }), { cameraId: "camA", downtimeMs: 1000, narrations: [], quiet: false },
      "an unrecorded recovery reads as a genuine drop");
    assert.equal(latch.consume("absent", { cameraId: "camA" }), null, "an unrecorded end says nothing");

    latch.record("camA:0", "camA", true);

    assert.equal(latch.consume("absent", { cameraId: "camA", downtimeMs: 1000 }), null, "a camera with a stream open is told at that stream's end");
  });

  // forgetCamera reclaims every stream of the named camera (the removal-chokepoint cleanup that keeps a started-but-never-recovered episode from leaking) and leaves
  // other cameras' streams untouched, so a reclaimed stream's recovery reads as a genuine drop rather than its old classification.
  test("forgetCamera reclaims only the named camera's streams", () => {

    const latch = createLivestreamEpisodeLatch();

    latch.record("camA:0", "camA", true);
    latch.record("camB:0", "camB", true);

    latch.forgetCamera("camA");

    assert.equal(latch.consume("camA:0", { cameraId: "camA", downtimeMs: 1000 })?.quiet, false, "the reclaimed stream's recovery is a genuine drop");
    assert.equal(latch.consume("camB:0", { cameraId: "camB", downtimeMs: 1000 })?.quiet, true, "another camera keeps its classification");
  });

  // A narration is held on an open stream alone and comes back once with its camera's recovered end. A key with no open stream holds nothing, which is how its caller
  // knows to say the line at once, a stream let go drops what it held, and a stream recorded again starts with nothing held.
  test("the latch holds a narration on an open stream alone, hands it back with its camera's recovery, and drops it otherwise", () => {

    const latch = createLivestreamEpisodeLatch();
    const say = (): void => { /* A marker the row compares by reference. */ };

    assert.equal(latch.holdNarration("absent", say), false, "nothing is held for a key with no open stream");

    latch.record("key1", "camA", false);

    assert.equal(latch.holdNarration("key1", say), true, "an open stream holds it");
    assert.deepEqual(latch.consume("key1", { cameraId: "camA", downtimeMs: 1000 })?.narrations, [say], "the camera's recovery hands back what was held");

    latch.record("key1", "camA", false);
    latch.holdNarration("key1", say);

    assert.deepEqual(latch.consume("key1", { cameraId: "camA" })?.narrations, [], "a stream let go drops what it held");

    latch.record("key1", "camA", false);
    latch.holdNarration("key1", say);
    latch.record("key1", "camA", false);

    assert.deepEqual(latch.consume("key1", { cameraId: "camA", downtimeMs: 1000 })?.narrations, [], "a stream recorded again starts with nothing held");
  });

  /* The group policy decides how each camera's episode is told and which timer to arm, and the rows below drive it directly, handing each timer's end back by hand as
   * its owner would. An expected episode is its camera's alone, at debug. Unexpected interruptions gather for a window, and what the window gathered is told at its
   * close: a group of two or more by the controller, each camera at debug, and a lone camera at warn, with its recovery inside the window at info.
   */
  test("an expected episode is told by its camera at debug, its interruption and its recovery alike", () => {

    const policy = createLivestreamGroupPolicy();

    assert.deepEqual(policy.interrupted("camA", true), [{ cameraId: "camA", kind: "interrupted", level: "debug" }], "the interruption at once, at debug");
    assert.deepEqual(policy.ended({ cameraId: "camA", downtimeMs: 1000, narrations: [], quiet: true }),
      [{ cameraId: "camA", downtimeMs: 1000, kind: "recovered", level: "debug", narrations: [] }], "and its recovery at debug");
  });

  test("a lone interruption waits for its window and is told by its camera, its recovery inside the window following at info", () => {

    const policy = createLivestreamGroupPolicy();
    const say = (): void => { /* A marker the row compares by reference. */ };

    assert.deepEqual(policy.interrupted("camA", false), [{ delayMs: PROTECT_LIVESTREAM_GROUP_WINDOW_MS, group: 0, kind: "arm", timer: "window" }],
      "the interruption arms the window and says nothing yet");
    assert.deepEqual(policy.ended({ cameraId: "camA", downtimeMs: 1000, narrations: [say], quiet: false }),
      [{ delayMs: PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS, group: 0, kind: "arm", timer: "straggler" }], "a recovery inside the window waits for it too");
    assert.deepEqual(policy.windowElapsed(0), [ { group: 0, kind: "clear", timer: "straggler" }, { cameraId: "camA", kind: "interrupted", level: "warn" },
      { cameraId: "camA", downtimeMs: 1000, kind: "recovered", level: "info", narrations: [say] } ], "the lone camera warns, then tells its recovery at info");

    policy.interrupted("camB", false);
    policy.windowElapsed(1);

    assert.deepEqual(policy.ended({ cameraId: "camB", downtimeMs: 4000, narrations: [], quiet: false }),
      [{ cameraId: "camB", downtimeMs: 4000, kind: "recovered", level: "info", narrations: [] }], "a lone camera's recovery after its window is told at info");
  });

  test("cameras interrupted inside one window are told once by the controller, each at debug, and their recovery once when the last recovers", () => {

    const policy = createLivestreamGroupPolicy();

    policy.interrupted("camA", false);

    assert.deepEqual(policy.interrupted("camB", false), [], "a second camera joins the open window");
    assert.deepEqual(policy.windowElapsed(0), [ { count: 2, kind: "groupInterrupted" }, { cameraId: "camA", kind: "interrupted", level: "debug" },
      { cameraId: "camB", kind: "interrupted", level: "debug" } ], "the controller tells the group, each camera at debug");
    assert.deepEqual(policy.ended({ cameraId: "camA", downtimeMs: 2000, narrations: [], quiet: false }),
      [ { delayMs: PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS, group: 0, kind: "arm", timer: "straggler" },
        { cameraId: "camA", downtimeMs: 2000, kind: "recovered", level: "debug", narrations: [] } ], "the first recovery arms the straggler wait, at debug");
    assert.deepEqual(policy.ended({ cameraId: "camB", downtimeMs: 3000, narrations: [], quiet: false }),
      [ { cameraId: "camB", downtimeMs: 3000, kind: "recovered", level: "debug", narrations: [] }, { group: 0, kind: "clear", timer: "straggler" },
        { count: 2, kind: "groupRecovered" } ], "the last recovery ends the group, told once by the controller");
  });

  test("a camera still down when the straggler wait ends is told at warn and recovers on its own at info", () => {

    const policy = createLivestreamGroupPolicy();

    for(const camera of [ "camA", "camB", "camC" ]) {

      policy.interrupted(camera, false);
    }

    policy.windowElapsed(0);
    policy.ended({ cameraId: "camA", downtimeMs: 1000, narrations: [], quiet: false });
    policy.ended({ cameraId: "camB", downtimeMs: 1000, narrations: [], quiet: false });

    assert.deepEqual(policy.stragglerElapsed(0), [ { count: 2, kind: "groupRecovered" }, { cameraId: "camC", kind: "interrupted", level: "warn" } ],
      "the group's recovery counts the cameras that recovered, and the straggler is named");
    assert.deepEqual(policy.ended({ cameraId: "camC", downtimeMs: 15000, narrations: [], quiet: false }),
      [{ cameraId: "camC", downtimeMs: 15000, kind: "recovered", level: "info", narrations: [] }], "and its recovery is its own, at info");
  });

  test("a group none of whose cameras recovered tells no recovery, and a camera interrupted again inside its window is counted once", () => {

    const policy = createLivestreamGroupPolicy();

    policy.interrupted("camA", false);
    policy.interrupted("camB", false);
    policy.ended({ cameraId: "camA", downtimeMs: 1000, narrations: [], quiet: false });

    assert.deepEqual(policy.interrupted("camA", false), [], "camA interrupted again waits in the same window");
    assert.deepEqual(policy.windowElapsed(0)[0], { count: 2, kind: "groupInterrupted" }, "and is counted once");

    policy.ended({ cameraId: "camA", downtimeMs: null, narrations: [], quiet: false });

    assert.deepEqual(policy.ended({ cameraId: "camB", downtimeMs: null, narrations: [], quiet: false }), [{ group: 0, kind: "clear", timer: "straggler" }],
      "every camera let go ends the group with no recovery to tell");
  });

  test("a reboot closes the gathering window at once and keeps the group waiting for its recovery", () => {

    const policy = createLivestreamGroupPolicy();

    policy.interrupted("camA", false);
    policy.interrupted("camB", false);

    assert.deepEqual(policy.rebooted(), [ { group: 0, kind: "clear", timer: "window" }, { count: 2, kind: "groupInterrupted" },
      { cameraId: "camA", kind: "interrupted", level: "debug" }, { cameraId: "camB", kind: "interrupted", level: "debug" } ], "the window closes at the reboot");
    assert.deepEqual(policy.rebooted(), [], "a reboot with no window open closes nothing");
    assert.deepEqual(policy.windowElapsed(0), [], "and the closed window's timer, had it fired, would tell nothing again");

    policy.ended({ cameraId: "camA", downtimeMs: 1000, narrations: [], quiet: false });

    assert.deepEqual(policy.ended({ cameraId: "camB", downtimeMs: 1000, narrations: [], quiet: false }).at(-1), { count: 2, kind: "groupRecovered" },
      "the group's recovery is told across the reboot");
  });

  test("a removed camera leaves its groups, a group it empties goes with its timers, and one it leaves complete is told", () => {

    const policy = createLivestreamGroupPolicy();

    policy.interrupted("camA", false);

    assert.deepEqual(policy.forgetCamera("camA"), [{ group: 0, kind: "clear", timer: "window" }], "the emptied group clears its window");
    assert.deepEqual(policy.windowElapsed(0), [], "and tells nothing");

    policy.interrupted("camB", false);
    policy.interrupted("camC", false);
    policy.windowElapsed(1);
    policy.ended({ cameraId: "camB", downtimeMs: 1000, narrations: [], quiet: false });

    assert.deepEqual(policy.forgetCamera("camC"), [ { group: 1, kind: "clear", timer: "straggler" }, { count: 1, kind: "groupRecovered" } ],
      "the group the removal left complete tells its recovery");
    assert.deepEqual(policy.ended({ cameraId: "camC", downtimeMs: 1000, narrations: [], quiet: false }),
      [{ cameraId: "camC", downtimeMs: 1000, kind: "recovered", level: "info", narrations: [] }], "and a removed camera's late recovery is its own");
  });
});

describe("induced-reboot resume decision", () => {

  // The recovery-edge predicate that concludes an induced reboot. The true case is a recovery edge while rebooting - the connection arriving at healthy from a
  // non-healthy state. Each false case deviates from that true case in exactly ONE conjunct, so a mutation that drops any conjunct fails at least one assertion: the
  // entry-healthy guard (from: "healthy"), the destination check (to: "degraded"), and the induced-phase gate across the other phases (running / connecting /
  // shuttingDown), including connecting so a startup edge never resumes.
  test("shouldResumeFromInducedReboot is true only on a recovery edge while rebooting", () => {

    // A genuine drop-and-recovery while we induced the reboot: resume.
    assert.equal(shouldResumeFromInducedReboot({ from: "reconnecting", phase: "rebooting", to: "healthy" }), true);

    // Single-conjunct deviations from the true case, each false.
    assert.equal(shouldResumeFromInducedReboot({ from: "healthy", phase: "rebooting", to: "healthy" }), false);
    assert.equal(shouldResumeFromInducedReboot({ from: "reconnecting", phase: "rebooting", to: "degraded" }), false);
    assert.equal(shouldResumeFromInducedReboot({ from: "reconnecting", phase: "running", to: "healthy" }), false);
    assert.equal(shouldResumeFromInducedReboot({ from: "reconnecting", phase: "connecting", to: "healthy" }), false);
    assert.equal(shouldResumeFromInducedReboot({ from: "reconnecting", phase: "shuttingDown", to: "healthy" }), false);
  });
});

describe("phase transition legality", () => {

  // canTransition owns every refusal the NVR's transition chokepoint honors: a same-phase change (a no-op), and any change out of the terminal
  // "shuttingDown". The same-phase rows and the shuttingDown-exit rows are false; every ordinary lifecycle change is legal, and entering "shuttingDown" from any
  // phase is legal. The shuttingDown-exit rows are precisely what a same-phase-only guard - the rule before the terminal one-way clause - would wrongly permit.
  test("canTransition refuses same-phase changes and any exit from shuttingDown", () => {

    const phases: NvrPhase[] = [ "connecting", "rebooting", "running", "shuttingDown" ];

    // A same-phase change is always a no-op, for every phase.
    for(const phase of phases) {

      assert.equal(canTransition({ from: phase, to: phase }), false);
    }

    // Leaving the terminal shutdown phase is refused for every destination.
    assert.equal(canTransition({ from: "shuttingDown", to: "connecting" }), false);
    assert.equal(canTransition({ from: "shuttingDown", to: "rebooting" }), false);
    assert.equal(canTransition({ from: "shuttingDown", to: "running" }), false);

    // The ordinary lifecycle changes are legal.
    assert.equal(canTransition({ from: "running", to: "rebooting" }), true);
    assert.equal(canTransition({ from: "rebooting", to: "running" }), true);
    assert.equal(canTransition({ from: "connecting", to: "running" }), true);

    // Entering shuttingDown from any other phase is always legal - the terminal phase is a one-way door that anyone may walk through.
    assert.equal(canTransition({ from: "connecting", to: "shuttingDown" }), true);
    assert.equal(canTransition({ from: "rebooting", to: "shuttingDown" }), true);
    assert.equal(canTransition({ from: "running", to: "shuttingDown" }), true);
  });
});

describe("controller request-host filter", () => {

  // The process-global HTTP diagnostics channel carries every client's requests, so each NVR keeps only its own by an EXACT string match of the payload's reported host
  // against its configured address - both descend from the one address this NVR passed to ProtectClient.connect(). The cross-contamination row is the one a substring
  // test gets wrong: "192.168.1.2" is a substring of "192.168.1.20", so a .includes() filter let a controller observe a neighbor's requests. The remaining rows pin the
  // exact-identity contract: a hostname prefix does not match, a mixed-case address matches only itself verbatim, a bare IPv6 literal does not match a bracketed form, a
  // ported address attributes as-is, and any non-URL host string attributes only when the configured address is that same string.
  test("isRequestForController matches only the exact configured host", () => {

    // The controller's own request counts.
    assert.equal(isRequestForController({ address: "192.168.1.2", host: "192.168.1.2" }), true);

    // The cross-contamination case: a neighbor whose host merely contains ours must not match.
    assert.equal(isRequestForController({ address: "192.168.1.2", host: "192.168.1.20" }), false);

    // A configured address that is a prefix of the reported host does not match - equality, not containment.
    assert.equal(isRequestForController({ address: "controller", host: "controller.example.com" }), false);

    // A mixed-case address matches its own verbatim host, and does NOT match a lowercased variant (a different controller's string) - exact identity, no case folding.
    assert.equal(isRequestForController({ address: "Controller.Local", host: "Controller.Local" }), true);
    assert.equal(isRequestForController({ address: "Controller.Local", host: "controller.local" }), false);

    // A bare IPv6 literal matches a bare literal and NOT a bracketed form - the payload carries the exact configured address, so no bracket normalization applies.
    assert.equal(isRequestForController({ address: "fe80::1", host: "fe80::1" }), true);
    assert.equal(isRequestForController({ address: "fe80::1", host: "[fe80::1]" }), false);

    // Exact identity keeps the port significant: a bare-host request does NOT match a ported configured address.
    assert.equal(isRequestForController({ address: "192.168.1.2:7443", host: "192.168.1.2" }), false);

    // A non-URL host string attributes only when the configured address is that same string.
    assert.equal(isRequestForController({ address: "notaurl", host: "notaurl" }), true);
    assert.equal(isRequestForController({ address: "192.168.1.2", host: "notaurl" }), false);

    // A ported address attributes to itself - the port is part of the exact identity.
    assert.equal(isRequestForController({ address: "1.2.3.4:8443", host: "1.2.3.4:8443" }), true);

    // Two controllers on one host at different ports stay distinct - the port is part of the exact identity.
    assert.equal(isRequestForController({ address: "1.2.3.4:8443", host: "1.2.3.4:9443" }), false);
  });
});

describe("scheduled-reboot arithmetic", () => {

  // The three-way decision a reboot attempt acts on. The ceiling comparison is strict-less-than, so the boundary is pinned on both sides: one millisecond short still
  // defers, exactly at the ceiling forces. The zero-recordings rows carry an elapsed time well past the ceiling, so a mutant that consulted the ceiling before the
  // recording count would answer "force" there and fail rather than passing by coincidence.
  test("classifyRebootAttempt defers only while recordings are active and the ceiling has headroom left", () => {

    const ceilingMs = 900000;

    // Nothing is recording, so the attempt proceeds however long the cycle has been running.
    assert.equal(classifyRebootAttempt({ activeRecordings: 0, ceilingMs, elapsedCycleMs: 0 }), "proceed");
    assert.equal(classifyRebootAttempt({ activeRecordings: 0, ceilingMs, elapsedCycleMs: ceilingMs + 60000 }), "proceed");

    // Recordings in flight with ceiling headroom left: hold the reboot back.
    assert.equal(classifyRebootAttempt({ activeRecordings: 1, ceilingMs, elapsedCycleMs: 0 }), "defer");
    assert.equal(classifyRebootAttempt({ activeRecordings: 3, ceilingMs, elapsedCycleMs: ceilingMs - 1 }), "defer");

    // At the ceiling and past it, an active recording does not earn a deferral.
    assert.equal(classifyRebootAttempt({ activeRecordings: 1, ceilingMs, elapsedCycleMs: ceilingMs }), "force");
    assert.equal(classifyRebootAttempt({ activeRecordings: 1, ceilingMs, elapsedCycleMs: ceilingMs + 60000 }), "force");
  });

  // The first fire's delay, anchored to the controller's own uptime so restarting the plugin does not reset the cadence. The zero-upSince row is the one a plain
  // subtraction gets wrong: it would treat the epoch as a boot time and compute a delay tens of thousands of hours in the past, flooring every fresh install at a
  // minute rather than the configured interval.
  test("computeInitialRebootDelay anchors the first fire to the controller's uptime", () => {

    const intervalMs = 6 * 60 * 60 * 1000;
    const nowMs = 1700000000000;

    // A controller that has only just booted waits the whole interval.
    assert.equal(computeInitialRebootDelay({ intervalMs, nowMs, upSince: nowMs }), intervalMs);

    // No boot time reported reads as no backdate at all, so the wait is the full interval.
    assert.equal(computeInitialRebootDelay({ intervalMs, nowMs, upSince: 0 }), intervalMs);

    // Uptime consumes the interval, and what remains of it is the wait.
    assert.equal(computeInitialRebootDelay({ intervalMs, nowMs, upSince: nowMs - (2 * 60 * 60 * 1000) }), 4 * 60 * 60 * 1000);

    // A controller up longer than the interval does not reboot the instant we connect - the floor leaves it a minute to settle first.
    assert.equal(computeInitialRebootDelay({ intervalMs, nowMs, upSince: nowMs - (2 * intervalMs) }), 60000);
  });

  // The span sums the library's own numbers, and the anticipation window is the margin that keeps a typical reboot's recovery from drawing a warning seconds before it
  // completes, which is why it reads as part of the sum rather than beside it. It also has to end before the shortest cycle can begin, or a next attempt would find it
  // armed.
  test("the expected return is the library's known-reboot schedule, one steady probe and its anticipation window, and ends before the shortest cycle", () => {

    assert.equal(REBOOT_EXPECTED_RETURN_MS, PROTECT_RECOVERY_BACKOFF_KNOWN_MS.reduce((total, wait) => total + wait, 0) + PROTECT_RECOVERY_STEADY_INTERVAL_MS +
      PROTECT_REBOOT_ANTICIPATION_WINDOW_MS);
    assert.ok(REBOOT_EXPECTED_RETURN_MS < (PROTECT_NVR_REBOOT_MIN_INTERVAL * 60 * 60 * 1000));
  });
});

describe("the active-recording count", () => {

  // The counting rule the scheduled-reboot deferral rests on, shared by every caller that has its own population to walk. The mixed row carries both shapes of absence
  // the real callers present - a camera that never acquired a streaming arm, and a view whose object carries no streaming member at all - so a rule that dropped
  // either optional hop would throw here rather than answer false.
  test("countActiveRecordingViews counts the transmitting views and nothing else", () => {

    assert.equal(countActiveRecordingViews([]), 0);

    assert.equal(countActiveRecordingViews([ { streaming: { isRecordingTransmitting: true } }, { streaming: { isRecordingTransmitting: false } }, { streaming: null },
      {} ]), 1);

    assert.equal(countActiveRecordingViews([ { streaming: { isRecordingTransmitting: true } }, { streaming: { isRecordingTransmitting: true } } ]), 2);
  });
});

describe("the controller root's disabled-controller path", () => {

  /* A controller the user disabled in HomeKit at its own scope connects, removes every accessory it owns, and then lets go of its console session. The client double
   * records its dispose and whether this controller's accessories were already gone when it ran, so the order is part of the assertion: a dispose ahead of the sweep
   * would leave the sweep reading a disposed client. What a live client would go on delivering to a root still wired to it - the library entering its throttle, which
   * the health bridge narrates at warn, and the controller dropping off and coming back - is then delivered through the connection, and nothing may be logged.
   */
  test("a controller disabled in HomeKit disconnects from the Protect controller after removing its accessories", async () => {

    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { controller, logEntries, nvr: double } = makeTestNvr({ store, userOptions: ["Disable.Device." + nvrConfig.mac] });
    const connection = new TestConnection();
    const disposals: boolean[] = [];

    // A cached camera and a cached liveview switch this controller owns, one for each of the disabled path's removal loops.
    const camera = makeTestAccessory("Test Camera", "74ACB9000001");
    const liveview = makeTestAccessory("Test Liveview", nvrConfig.mac + ".Liveview.TEST");

    camera.context = { mac: "74ACB9000001", nvr: nvrConfig.mac };
    liveview.context = { liveview: "Test", nvr: nvrConfig.mac };
    restoreAccessories(double, [ camera, liveview ]);

    const client = {

      [Symbol.asyncDispose]: async (): Promise<void> => {

        disposals.push(!double.platform.accessories.some((accessory) => accessory.context.nvr === nvrConfig.mac));
      },
      connection: connection,
      controllerName: "Test Controller",
      nvr: { config: nvrConfig, peek: (): ProtectNvrConfig => nvrConfig },
      state: store
    };

    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client as unknown as ProtectClient);

    try {

      await root.login();

      assert.ok(loggedAt(logEntries, "info", "Disabling this UniFi Protect controller in HomeKit."), "the controller took its disabled path");
      assert.deepEqual(disposals, [true], "the client was disposed once, after every accessory this controller owns was removed");
      assert.equal(connection.listenerCount, 0, "no connection subscription outlives the client");

      const settled = logEntries.length;

      connection.emit("throttleEntered");
      connection.emit("controllerLost");
      connection.emit("controllerRebooted");

      await settle();

      assert.deepEqual(logEntries.slice(settled).map(formatLogEntry), [], "nothing is logged after the sweep");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's stability sweep", () => {

  /* A controller that boots as the plugin starts is unsettled at login, so the removal gate refuses what the startup liveviews reconcile asks for: the removal of a
   * security system accessory Homebridge restored from its cache after its liveviews were deleted while the plugin was down. Nothing else asks again, because the
   * liveviews only change when the user edits them. The root's stability sweep runs once the stability window has passed, and its liveviews pass schedules the
   * removal, which lands when the removal delay ends. The clock stops a millisecond short of the window first, so a removal scheduled before the sweep reddens the row.
   */
  test("a security system left by liveviews deleted while the plugin was down is removed by the stability sweep's liveviews pass", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { api, controller, logEntries, nvr: double } = makeTestNvr({ clock, store });
    const ghost = makeTestAccessory("Security System", nvrConfig.mac + ".Security");

    ghost.context = { liveviewDerived: true, nvr: nvrConfig.mac };
    restoreAccessories(double, [ghost]);

    // The client a connected controller reads, whose store holds no liveview at all.
    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);
    const removalReason = "No plugin-specific liveviews found. Disabling the security system accessory associated with this UniFi Protect controller.";

    try {

      await root.login();
      await settle();

      assert.ok(loggedAt(logEntries, "info", "Connected to nvr.test (UniFi Protect 7.3.70 running on UniFi OS 4.3.6)."),
        "the controller connected and took its enabled path");

      clock.advance(PROTECT_NVR_REMOVAL_STABILITY_WINDOW - 1);

      assert.ok(double.platform.accessories.includes(ghost), "the security system stays while the controller settles");
      assert.equal(loggedAt(logEntries, "info", removalReason), false, "and the startup reconcile's removal was refused");

      clock.advance(1);

      assert.ok(loggedAt(logEntries, "info", removalReason), "the stability sweep's liveviews pass scheduled the removal");
      assert.ok(double.platform.accessories.includes(ghost), "the security system stays through the removal delay");

      clock.advance(PROTECT_DEVICE_REMOVAL_DELAY_INTERVAL * 1000);

      assert.equal(double.platform.accessories.includes(ghost), false, "the security system left when the removal delay ended");
      assert.ok(api.calls.some((call) => (call.kind === "unregister") && call.accessories.includes(ghost)), "and it was unregistered from HomeKit");

      shutdown();

      await settle();

      assert.equal(store.observerCount, 0, "every observe loop the root started ended with its shutdown");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });

  // The sweep runs from a bare timer, where a throw would reach Homebridge's process handler and end every controller with it, so one failed sweep is said once and
  // the controller runs on.
  test("a stability sweep that throws logs an error and leaves the controller running", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { controller, logEntries, nvr: double } = makeTestNvr({ clock, store });
    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

    try {

      await root.login();
      await settle();

      const { liveviews } = root as unknown as { liveviews: Nullable<{ configureLiveviews: () => void }> };

      assert.ok(liveviews, "the controller stood up its liveviews owner");

      liveviews.configureLiveviews = (): void => {

        throw new TypeError("Injected fault.");
      };

      clock.advance(PROTECT_NVR_REMOVAL_STABILITY_WINDOW);

      assert.equal(logCount(logEntries, "error", "Unable to finish checking the Protect controller's devices: Injected fault."), 1,
        "the failed sweep is said once at error");
      assert.equal(root.phase, "running", "and the controller runs on");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

/* The line a controller whose address can never work logs once its connect retry stops, transcribed rather than referenced so a wording that drifts by a character
 * in its one home reddens a row.
 *
 * @param prefix - The controller's log prefix.
 * @param reason - The library's refusal, as the line carries it.
 *
 * @returns The line as the logger renders it.
 */
function addressRefused(prefix: string, reason: string): string {

  return prefix + ": Unable to connect to the Protect controller, and will not keep trying until its address is corrected in the plugin settings: " + reason;
}

describe("the controller root's connect retry", () => {

  /* A controller that refuses the configured sign-in at startup is retried for as long as the plugin runs, on the library's refusal schedule, and the user is told
   * why once rather than on every attempt. The connect port refuses every attempt and records the platform clock's time at each, so the spacing is read from the
   * attempts themselves, and the clock stops a millisecond short of each wait first, so a retry that came early reddens the row. The run is walked through every
   * staged delay and onto the schedule's floor, which a policy that stopped retrying after a few refusals would never reach. The attempt after the last wait is
   * still in flight when the plugin shuts down, and fails with the abort it is handed, as a sign-in torn down mid-request does. Shutdown is the only end of the run,
   * and an orderly one: the login returns and the aborted attempt is not reported.
   */
  test("a refused sign-in is reported once at error and retried on the library's refusal schedule until shutdown ends the run", async () => {

    const { clock, controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })) });
    const { backoff, steady } = PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS;
    // Every staged delay, then more than one wait at the floor, so the run is seen settling onto the floor and carrying on there rather than stopping.
    const waits = [ ...backoff, steady, steady ];
    const attempts: number[] = [];
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async ({ signal }): Promise<ProtectClient> => {

      attempts.push(clock.now());

      if((attempts.length > waits.length) && signal) {

        await once(signal, "abort");

        signal.throwIfAborted();
      }

      throw refusalError;
    });

    // The controller double's own removal gate arms a timer on the clock as the double is built, so the waits the retry asks for are read from here on.
    let asked = clock.requested.length;

    try {

      const login = root.login();

      for(const [ index, wait ] of waits.entries()) {

        // eslint-disable-next-line no-await-in-loop -- Each step reads the wait the attempt before it asked for, so the steps are serial by intent.
        await settleUntil(() => clock.requested.length > asked, { description: "the wait after sign-in attempt " + (index + 1).toString() });

        asked = clock.requested.length;
        clock.advance(wait - 1);

        // eslint-disable-next-line no-await-in-loop -- Each step reads the attempts the previous one let run, so the steps are serial by intent.
        await settle();

        assert.equal(attempts.length, index + 1, "no attempt runs before its wait on the refusal schedule has passed since the last refusal");

        clock.advance(1);

        // eslint-disable-next-line no-await-in-loop -- Each step reads the attempts the previous one let run, so the steps are serial by intent.
        await settleUntil(() => attempts.length === (index + 2), { description: "sign-in attempt " + (index + 2).toString() });
      }

      assert.deepEqual(attempts.slice(1).map((at, index) => at - (attempts[index] ?? 0)), waits,
        "each attempt after a refusal runs one wait of the refusal schedule after the one before it");
      assert.equal(logCount(logEntries, "error", "Unable to connect to the Protect controller, and will keep trying: bad credentials."), 1,
        "the refusal is reported once at error, and its repeats are not");

      const reported = logEntries.length;

      shutdown();

      await login;

      assert.equal(attempts.length, waits.length + 1, "shutdown ends the run without another attempt");
      assert.deepEqual(logEntries.slice(reported).filter((entry) => entry.level === "error").map(formatLogEntry), [],
        "and the attempt the shutdown aborted is not reported, so the run ends with nothing at error");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });

  /* A controller whose configured address no URL can carry is refused by the library before anything is sent, and the same way on every attempt, so the run ends
   * on its first attempt with one line saying the address needs correcting and no retrying line ahead of it. The connect port refuses as the library does, worded
   * as unifi-protect words it. Nothing shuts the plugin down until the run has ended on its own, so the login returning is the retry stopping, and the controller
   * is left in its first phase with no client. The shutdown it still takes afterward has no client to dispose, and completes without a word or a stray rejection.
   */
  test("a login whose connect is refused as an address no URL can carry stops after its first attempt, waits for nothing, and says so once", async () => {

    const { clock, controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })) });
    const refusal = "The controller address \"nvr.local/path\" carries more than a host and a port.";
    const { platform, shutdown } = makeRootPlatform(double);
    // The controller double's own removal gate arms a timer on the clock as the double is built, so what the root asks of the clock is read from here on.
    const armed = clock.requested.length;
    const pending = clock.pending;

    let attempts = 0;

    const root = new ProtectNvr(platform, { ...double.config, address: "nvr.local/path" }, async (): Promise<ProtectClient> => {

      attempts++;

      throw new ProtectConfigurationError(refusal);
    });

    try {

      // The login is started rather than awaited, so a retry that waited behind the refusal reddens the row here rather than leaving it hanging on that wait.
      let returned = false;

      const login = root.login().then((): void => {

        returned = true;
      });

      await settleUntil(() => returned, { description: "the login returning on its own, before any shutdown" });
      await login;

      assert.equal(attempts, 1, "the address is refused on the first attempt and never asked about again");
      assert.deepEqual(clock.requested.slice(armed), [], "so no wait is armed behind the refusal");
      assert.equal(clock.pending, pending, "and nothing more is left to come due");
      assert.deepEqual(linesAt(logEntries, "error"), [addressRefused("nvr.local/path", refusal)],
        "the refusal is said once, in the line that says the retry stopped, with no retrying line ahead of it");
      assert.equal(root.phase, "connecting", "the controller never connected, so it stays in its first phase");

      await assertNoUnhandledRejections(async (): Promise<void> => {

        shutdown();

        await settle();
      });

      assert.equal(root.phase, "shuttingDown", "the shutdown a controller that never connected still takes completes");
      assert.deepEqual(linesAt(logEntries, "error"), [addressRefused("nvr.local/path", refusal)], "and adds no line of its own");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });

  /* A controller whose address carries credentials never connects, so every line it writes is prefixed with the name it takes from that address. The connect is the
   * real one, which refuses such an address before it sends anything, so the line saying the retry stopped carries the address wherever it names it: the prefix the
   * root takes from it, and the library's own refusal quoted after that prefix. Every level is captured, debug included, through the shutdown that ends the run: the
   * gate is turned on and a debug line arrives on the warn channel, so a line of any level that named the address raw would land here.
   */
  test("a controller that never connects prefixes its lines with its address as unifi-protect masks it, so the credentials reach no line", async () => {

    const { controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })),
      userOptions: ["Enable.Log.Debug"] });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, { ...double.config, address: "user:secret@10.0.0.1" });

    try {

      // The login is started rather than awaited, so a retry that waited behind the refusal reddens the row here rather than leaving it hanging on that wait.
      let returned = false;

      const login = root.login().then((): void => {

        returned = true;
      });

      await settleUntil(() => returned, { description: "the login returning on its own, before any shutdown" });
      await login;

      shutdown();

      await settle();

      assert.deepEqual(linesAt(logEntries, "error"), [addressRefused("***@10.0.0.1", "The controller address \"***@10.0.0.1\" carries more than a host and a port.")],
        "the prefix names the address masked through its last @, as the library's message does");
      assert.deepEqual(logEntries.map(formatLogEntry).filter((line) => line.includes("secret")), [], "and the password reaches no line at any level");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });

  /* The same refusal arriving from an attempt the plugin's shutdown has already aborted. The policy vetoes it as it vetoes any refused address, so the retry
   * rejects at once, and the connect reads the shutdown before it says anything: a refused address meeting a shutdown in progress is as quiet as every other
   * attempt a shutdown ends, and the login returns with nothing at error.
   */
  test("a configuration error landing after shutdown began says nothing", async () => {

    const { controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })) });
    const { platform, shutdown } = makeRootPlatform(double);

    let attempts = 0;

    const root = new ProtectNvr(platform, { ...double.config, address: "nvr.local/path" }, async ({ signal }): Promise<ProtectClient> => {

      attempts++;

      if(signal) {

        await once(signal, "abort");
      }

      throw new ProtectConfigurationError("The controller address \"nvr.local/path\" carries more than a host and a port.");
    });

    try {

      const login = root.login();

      await settleUntil(() => attempts === 1, { description: "the first connect attempt" });

      shutdown();

      await login;

      assert.equal(attempts, 1, "the attempt the shutdown met is the only one");
      assert.deepEqual(linesAt(logEntries, "error"), [], "and the refusal it ended on is not said, because the plugin was already shutting down");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's report of a startup failure by its kind", () => {

  // The line a startup rate limit is said with, and the line every other startup failure is said with, each transcribed so a wording that drifts reddens a row, and the
  // prefix the controller's log carries them under until it connects.
  const RATE_LIMITED_LINE = "Unable to connect to the Protect controller because it is rate limiting requests, and will keep trying on the slower refusal schedule.";
  const failedLine = (reason: string): string => "Unable to connect to the Protect controller, and will keep trying: " + reason + ".";
  const PREFIX = "nvr.test: ";

  // The reasons of the failures these rows read, each transcribed as the root's line carries it.
  const NETWORK_FAULT = "A network error occurred communicating with the UniFi Protect controller: ";
  const PRIVILEGE_REASON = "Unable to fetch the UniFi Protect controller bootstrap: The account lacks the privileges this operation requires on the UniFi Protect " +
    "controller";
  const STATUS_503 = "The UniFi Protect controller answered the request with HTTP status 503";

  /* Log the real root in against a connect port that fails one attempt for each of the given failures, in turn, then shut the plugin down while the attempt after the
   * last of them waits on its signal, as a sign-in torn down mid-request does, and answer the lines the run logged. Each failure's wait is read from what the retry asked
   * the platform's clock for and stepped once it has asked, so the run walks the schedule the policy chose on virtual time whichever classes of fault it moves between.
   *
   * The attempt the shutdown ends fails as unifi-protect fails one, which reads as a timeout. Every row therefore also holds the shutdown guard: whatever came before,
   * the attempt the shutdown ended is either a new type or a repeat of one, and neither writes a line.
   */
  async function loginFailing(failures: readonly Error[], { userOptions = [] }: { userOptions?: string[] } = {}): Promise<readonly TestLogEntry[]> {

    const { clock, controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })), userOptions });
    const { platform, shutdown } = makeRootPlatform(double);

    let attempts = 0;

    const root = new ProtectNvr(platform, double.config, async ({ signal }): Promise<ProtectClient> => {

      const failure = failures[attempts++];

      if(failure) {

        throw failure;
      }

      assert.ok(signal, "the root runs each attempt under its retry's signal");

      await once(signal, "abort");

      throw new ProtectAbortedError("The request was aborted by the caller's signal.", { cause: signal.reason });
    });

    // The controller double's own removal gate arms a timer on the clock as the double is built, so the waits the retry asks for are read from here on.
    let waits = clock.requested.length;

    try {

      const login = root.login();

      for(const [index] of failures.entries()) {

        // eslint-disable-next-line no-await-in-loop -- Each step reads the wait the failure before it asked for, so the steps are serial by intent.
        await settleUntil(() => clock.requested.length > waits, { description: "the wait after failure " + (index + 1).toString() });

        waits = clock.requested.length;
        clock.advance(clock.requested.at(-1) ?? 0);

        // eslint-disable-next-line no-await-in-loop -- Each step reads the attempt the previous one let run, so the steps are serial by intent.
        await settleUntil(() => attempts === (index + 2), { description: "sign-in attempt " + (index + 2).toString() });
      }

      const said = logEntries.length;

      shutdown();

      await login;

      assert.deepEqual(logEntries.slice(said).map(formatLogEntry), [], "the attempt the shutdown ended writes nothing at any level");

      return logEntries;
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  }

  test("a startup rate limit, bare or wrapped, is said once at warn across repeated attempts, and nothing is said at error", async () => {

    for(const failure of [ rateLimitError, wrappedRateLimitError ]) {

      // eslint-disable-next-line no-await-in-loop -- Each spelling logs a root in of its own, and one at a time keeps each assertion's message its own spelling's.
      const logEntries = await loginFailing(Array.from({ length: 3 }, () => failure));

      assert.equal(logCount(logEntries, "warn", RATE_LIMITED_LINE), 1, failure.message + ": the rate limit was said once at warn");
      assert.deepEqual(linesAt(logEntries, "error"), [], failure.message + ": and nothing was said at error");
    }
  });

  test("a startup rate limit alternating between bare and wrapped is said once at warn across the attempts, and nothing is said at error", async () => {

    // Every rung of the refusal schedule, so the spelling alternates on each attempt the run makes before the plugin shuts down.
    const logEntries = await loginFailing(PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS.backoff.map((_, index) => ((index % 2) === 0) ? rateLimitError : wrappedRateLimitError));

    assert.equal(logCount(logEntries, "warn", RATE_LIMITED_LINE), 1, "the rate limit was said once at warn, however its spelling alternated");
    assert.deepEqual(linesAt(logEntries, "error"), [], "and nothing was said at error");
  });

  test("a refused sign-in is said once at error with its reason, because a person must act, and not as a rate limit", async () => {

    const logEntries = await loginFailing(Array.from({ length: 3 }, () => refusalError));

    assert.deepEqual(linesAt(logEntries, "error"), [PREFIX + failedLine("bad credentials")]);
    assert.equal(logCount(logEntries, "warn", RATE_LIMITED_LINE), 0);
  });

  test("a network failure is said once at warn with its reason, because it should fix itself", async () => {

    const logEntries = await loginFailing(Array.from({ length: 3 }, () => networkError));

    assert.deepEqual(linesAt(logEntries, "warn"), [PREFIX + failedLine(NETWORK_REASON)]);
    assert.deepEqual(linesAt(logEntries, "error"), [], "and nothing was said at error");
  });

  test("a certificate that did not verify is said once at error with its reason and the remedies, because a person must act", async () => {

    const failure = new ProtectCertificateError({ cause: errnoError("DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"), host: "10.0.0.1:443" });
    const logEntries = await loginFailing(Array.from({ length: 3 }, () => failure));

    assert.deepEqual(linesAt(logEntries, "error"), [PREFIX + failedLine("The UniFi Protect controller at 10.0.0.1:443 presented a certificate that could not be " +
      "verified: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)") + " Turn off certificate verification for this controller in the plugin settings, or " +
      "install a trusted certificate on your console."]);
  });

  test("a wrapped 503 is said at warn in its whole sentence", async () => {

    const logEntries = await loginFailing([fetchFailed(answered(503))]);

    assert.deepEqual(linesAt(logEntries, "warn"), [PREFIX + failedLine("Unable to fetch the UniFi Protect controller bootstrap: " + STATUS_503)]);
    assert.deepEqual(linesAt(logEntries, "error"), []);
  });

  test("a rate limit, a 503 and a rate limit again are three warnings, whichever spelling the rate limit returns in", async () => {

    const logEntries = await loginFailing([ rateLimitError, answered(503), wrappedRateLimitError ]);

    assert.deepEqual(linesAt(logEntries, "warn"), [ PREFIX + RATE_LIMITED_LINE, PREFIX + failedLine(STATUS_503), PREFIX + RATE_LIMITED_LINE ]);
  });

  test("two errnos of one type alternating are one line, the first", async () => {

    const unreachable = networkFailure("EHOSTUNREACH", "connect EHOSTUNREACH 10.0.0.1:443");
    const hostDown = networkFailure("EHOSTDOWN", "connect EHOSTDOWN 10.0.0.1:443");
    const logEntries = await loginFailing([ unreachable, hostDown, unreachable ]);

    assert.deepEqual(linesAt(logEntries, "warn"), [PREFIX + failedLine(NETWORK_FAULT + "connect EHOSTUNREACH 10.0.0.1:443")]);
    assert.deepEqual(linesAt(logEntries, "error"), []);
  });

  test("a struggling resolver and then a host name that does not exist are a warning and then an error", async () => {

    const struggling = networkFailure("EAI_AGAIN", "getaddrinfo EAI_AGAIN nvr.local");
    const logEntries = await loginFailing([ struggling, networkFailure("ENOTFOUND", "getaddrinfo ENOTFOUND nvr.local") ]);

    assert.deepEqual(linesAt(logEntries, "warn"), [PREFIX + failedLine(NETWORK_FAULT + "getaddrinfo EAI_AGAIN nvr.local")]);
    assert.deepEqual(linesAt(logEntries, "error"), [PREFIX + failedLine(NETWORK_FAULT + "getaddrinfo ENOTFOUND nvr.local")]);
  });

  test("a refused identity and then a refused privilege are two errors, because each asks a person for a different fix", async () => {

    const logEntries = await loginFailing([ refusalError, privilegeRefusal ]);

    assert.deepEqual(linesAt(logEntries, "error"), [ PREFIX + failedLine("bad credentials"), PREFIX + failedLine(PRIVILEGE_REASON) ]);
  });

  test("a 503 and then a refused realtime upgrade are two warnings", async () => {

    const logEntries = await loginFailing([ answered(503), realtimeRefusal ]);

    assert.deepEqual(linesAt(logEntries, "warn"), [ PREFIX + failedLine(STATUS_503), PREFIX + failedLine("The UniFi Protect realtime events API connection failed") ]);
  });

  test("a type, another and the first again are three lines, because a return to an earlier type is said in full", async () => {

    const reset = networkFailure("ECONNRESET", "read ECONNRESET");
    const logEntries = await loginFailing([ networkError, networkError, reset, reset, networkError ]);

    assert.deepEqual(linesAt(logEntries, "warn"), [ PREFIX + failedLine(NETWORK_REASON), PREFIX + failedLine(NETWORK_FAULT + "read ECONNRESET"),
      PREFIX + failedLine(NETWORK_REASON) ]);
  });

  test("a repeat arrives with debug logging on, through the gate's warn channel, and nothing of it arrives with debug logging off", async () => {

    const on = await loginFailing([ networkError, networkError ], { userOptions: ["Enable.Log.Debug"] });
    const off = await loginFailing([ networkError, networkError ]);

    assert.equal(logCount(on, "warn", failedLine(NETWORK_REASON)), 2, "the first line and its repeat");
    assert.equal(logCount(off, "warn", failedLine(NETWORK_REASON)), 1, "the first line alone");
    assert.equal(logCount(off, "debug", failedLine(NETWORK_REASON)), 0, "and the gate drops the repeat rather than passing it on at debug");
  });

  // The helper asserts the silence itself. The attempt the shutdown ends reads a timeout, so it is a new type after a refused connection and a repeat after a deadline.
  test("a shutdown on a new type writes nothing", async () => {

    assert.deepEqual(linesAt(await loginFailing([networkError]), "warn"), [PREFIX + failedLine(NETWORK_REASON)]);
  });

  test("a shutdown on a repeat, with debug logging on, writes nothing", async () => {

    assert.equal((await loginFailing([deadlineError], { userOptions: ["Enable.Log.Debug"] })).length, 1, "the deadline's own line alone");
  });

  // The controller record a connected root reads, with the fields its connect logs.
  const connectedRecord = (overrides: Partial<ProtectNvrConfig> = {}): ProtectNvrConfig => ({ ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: TEST_CLOCK_EPOCH,
    version: "7.3.70", ...overrides });

  /* The real client resolves a bootstrap with no record, no version or a MAC that is no string, and its config getter throws on an absent record, so the attempt is what
   * has to read the answer. Each shape is a failed attempt like any other: said once at error, its client disposed, and the next attempt on the recovery schedule. Two of
   * them in a row show the repeat at debug and the schedule walked, and the client behind them is the one the root keeps, so the login resolves.
   */
  for(const { name, record } of [

    { name: "no record", record: undefined },
    { name: "a record with no version", record: { ...makeNvrConfig() } },
    { name: "a record with a null version", record: { ...makeNvrConfig(), version: null } },
    { name: "a record with a number for a version", record: { ...makeNvrConfig(), version: 6 } },
    { name: "a record with a number for a MAC", record: { ...connectedRecord(), mac: 7 } },
    { name: "a record with an object for a MAC", record: { ...connectedRecord(), mac: {} } },
    { name: "a record with a null MAC", record: { ...connectedRecord(), mac: null } },
    { name: "a record with no MAC", record: { ...connectedRecord(), mac: undefined } }
  ]) {

    test("an answer of " + name + " is said once at error, disposes its client, waits the recovery schedule and connects on a good answer", async () => {

      const nvrConfig = connectedRecord();
      const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
      const { clock, controller, logEntries, nvr: double } = makeTestNvr({ clock: new TestClock(TEST_CLOCK_EPOCH), store });
      const { platform, shutdown } = makeRootPlatform(double);
      const good = makeConnectedClient({ nvrConfig, store });

      let attempts = 0;
      let disposals = 0;

      const answer = {

        [Symbol.asyncDispose]: async (): Promise<void> => {

          disposals++;
        },
        nvr: {

          get config(): unknown {

            if(record === undefined) {

              throw new ReferenceError("The NVR configuration is not available.");
            }

            return record;
          },
          peek: (): unknown => record
        }
      } as unknown as ProtectClient;

      const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => (++attempts < 3) ? answer : good);

      let asked = clock.requested.length;
      let outcome = "pending";

      const login = root.login().then((): void => {

        outcome = "resolved";
      }, (): void => {

        outcome = "rejected";
      });

      try {

        for(const wait of PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS.slice(0, 2)) {

          // eslint-disable-next-line no-await-in-loop -- Each step reads the wait the attempt before it asked for, so the steps are serial by intent.
          await settleUntil(() => clock.requested.length > asked, { description: "the wait after a failed attempt" });

          asked = clock.requested.length;

          assert.equal(clock.requested.at(-1), wait, "the attempt waits the recovery schedule, because the policy reads it as no refusal");

          clock.advance(wait);
        }

        await settleUntil(() => outcome !== "pending", { description: "the login settling" });
        await login;

        assert.equal(outcome, "resolved", "the login resolves, so nothing rejects where no one is waiting");
        assert.equal(attempts, 3, "the attempt after the two answers connects");
        assert.equal(disposals, 2, "and each answer's client was disposed by the attempt that built it");
        assert.deepEqual(linesAt(logEntries, "error"), [PREFIX + failedLine("The controller did not report its configuration or version")],
          "the answer is said once at error, and its repeat is not");
        assert.equal(root.client, good, "the retry never assigned a client with no record");
        assert.equal(root.phase, "running", "and the controller carries on from the good answer");
      } finally {

        shutdown();
        controller.abort();

        await settle();
      }
    });
  }

  // The next attempt could otherwise start with the client it replaces still releasing its connection, and a disposal that rejected would float rather than fail the
  // attempt.
  test("an attempt's disposal holds the wait for the next attempt, and nothing is said until it ends", async () => {

    const store = new TestStateStore(makeProtectState({ nvr: connectedRecord() }));
    const { clock, controller, logEntries, nvr: double } = makeTestNvr({ clock: new TestClock(TEST_CLOCK_EPOCH), store });
    const { platform, shutdown } = makeRootPlatform(double);
    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
    const answer = { [Symbol.asyncDispose]: async (): Promise<void> => promise, nvr: { peek: (): undefined => undefined } } as unknown as ProtectClient;
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => answer);
    const asked = clock.requested.length;
    const login = root.login();

    try {

      await settle();

      assert.equal(clock.requested.length, asked, "no wait is asked for while the disposal holds");
      assert.deepEqual(linesAt(logEntries, "error"), [], "and nothing is said");

      resolve();

      await settleUntil(() => clock.requested.length > asked, { description: "the wait after the disposal" });

      assert.deepEqual(linesAt(logEntries, "error"), [PREFIX + failedLine("The controller did not report its configuration or version")]);
    } finally {

      resolve();
      shutdown();
      controller.abort();

      await login;
      await settle();
    }
  });

  /* The version gate reads a record that has a version, so it is the gate and no failed attempt that answers one it refuses: the run ends rather than retrying, the
   * client is disposed, and an empty version string is among what it stops, because no controller is known to send one. The warning ahead of it holds that each level
   * lands where it belongs in one run, and the wait past it that no attempt follows.
   */
  for(const version of [ "5.0.0", "6.2.1", "" ]) {

    test("a refused connection and then the version " + JSON.stringify(version) + " reads the warning and then the gate's error, with one disposal and no more attempts",
      async () => {

        const nvrConfig = connectedRecord({ version });
        const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
        const { clock, controller, logEntries, nvr: double } = makeTestNvr({ clock: new TestClock(TEST_CLOCK_EPOCH), store });
        const { platform, shutdown } = makeRootPlatform(double);
        const client = makeConnectedClient({ nvrConfig, store });

        let attempts = 0;
        let disposals = 0;

        client[Symbol.asyncDispose] = async (): Promise<void> => {

          disposals++;
        };

        const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => {

          if(++attempts === 1) {

            throw networkError;
          }

          return client;
        });

        const asked = clock.requested.length;

        let returned = false;

        const login = root.login().then((): void => {

          returned = true;
        });

        try {

          await settleUntil(() => clock.requested.length > asked, { description: "the wait after the refused connection" });

          clock.advance(clock.requested.at(-1) ?? 0);

          await settleUntil(() => returned, { description: "the login returning at the gate" });
          await login;

          clock.advance(PROTECT_RECOVERY_STEADY_INTERVAL_MS);

          await settle();

          assert.equal(attempts, 2, "the gate ends the run, so no attempt follows it");
          assert.equal(disposals, 1, "and its client is disposed once");
          assert.deepEqual(linesAt(logEntries, "warn"), [PREFIX + failedLine(NETWORK_REASON)]);
          assert.deepEqual(linesAt(logEntries, "error"),
            [PREFIX + "This version of HBUP requires running UniFi Protect v7.0 or above using the official Protect release channel only."]);
          assert.equal(root.phase, "connecting", "and the controller never left its first phase");
        } finally {

          shutdown();
          controller.abort();

          await settle();
        }
      });
  }

  // The floor has no upper limit, so a later major version passes the gate as any supported one does, and the controller carries on into its running phase.
  for(const version of [ "8.0.0", "10.1.2" ]) {

    test("the version " + JSON.stringify(version) + " logs the controller in to running", async () => {

      const nvrConfig = connectedRecord({ version });
      const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
      const { controller, logEntries, nvr: double } = makeTestNvr({ clock: new TestClock(TEST_CLOCK_EPOCH), store });
      const { platform, shutdown } = makeRootPlatform(double);
      const client = makeConnectedClient({ nvrConfig, store });
      const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

      try {

        await root.login();
        await settle();

        assert.ok(loggedAt(logEntries, "info", "Connected to nvr.test (UniFi Protect " + version + " running on UniFi OS 4.3.6)."), "the connect line names the version");
        assert.deepEqual(linesAt(logEntries, "error"), [], "and the gate refuses nothing");
        assert.equal(root.client, client, "the root keeps the client it connected");
        assert.equal(root.phase, "running", "and the controller reaches its running phase");
      } finally {

        shutdown();
        controller.abort();

        await settle();
      }
    });
  }

  /* The MQTT client is built past a successful connect, which is why a retrying connect has no grace to wait out: nothing stands between the shutdown and the signal
   * it aborts, so the guard ahead of each report reads that signal alone. The address is on the controller's configuration, as a user's is, and no client stands on the
   * root.
   */
  test("a controller with MQTT configured, still retrying, reads its signal aborted in the shutdown's own turn and writes nothing", async () => {

    const { clock, controller, logEntries, nvr: double } = makeTestNvr({ store: new TestStateStore(makeProtectState({ nvr: makeNvrConfig() })) });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, { ...double.config, mqttUrl: "mqtt://127.0.0.1:1" }, async (): Promise<ProtectClient> => {

      throw networkError;
    });

    const asked = clock.requested.length;

    try {

      const login = root.login();

      await settleUntil(() => clock.requested.length > asked, { description: "the wait after the refused connection" });

      const said = logEntries.length;

      shutdown();

      assert.equal(root.signal.aborted, true, "no MQTT client holds the shutdown back");

      await login;

      assert.deepEqual(logEntries.slice(said).map(formatLogEntry), [], "and the retry it ended writes nothing");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's address override", () => {

  /* The address the cameras' RTSP URLs are composed against when the user overrides it, resolved by the real root as it logs in: the option outranks the legacy
   * property, an option enabled but left empty falls through to that property, and a plain IPv6 address is kept for the URL composition to bracket. An address carrying
   * an IPv6 zone cannot stand in a URL, so it is set aside with one warning naming it, and the cameras fall through to the address the controller reports for each of
   * them, never to the legacy property an option outranks. The root is read twice after its login, and neither read may move the answer or say the warning again. The
   * controller double resolves the override through the same rule as it is built, and warns on its own, so each case counts only the lines logged after that.
   */
  test("the override address is resolved once at login, and one carrying an IPv6 zone is set aside with one warning", async () => {

    const zoneWarning = "The override address fe80::1%en0 carries an IPv6 zone, which a camera stream address cannot include. Cameras on this controller will use the " +
      "address the controller reports for each of them instead.";
    const cases: { expected: Nullable<string>; legacy?: string; option?: string; warnings: number }[] = [

      { expected: null, warnings: 0 },
      { expected: "option.example", legacy: "legacy.example", option: "option.example", warnings: 0 },
      { expected: "legacy.example", legacy: "legacy.example", option: "", warnings: 0 },
      { expected: "fd00::1", option: "fd00::1", warnings: 0 },
      { expected: null, legacy: "fe80::1%en0", warnings: 1 },
      { expected: null, legacy: "legacy.example", option: "fe80::1%en0", warnings: 1 }
    ];

    for(const { expected, legacy, option, warnings } of cases) {

      const label = "option " + (option ?? "absent") + ", legacy property " + (legacy ?? "absent");
      const clock = new TestClock(TEST_CLOCK_EPOCH);
      const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
      const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
      const { controller, logEntries, nvr: double } = makeTestNvr({ clock, ...((legacy !== undefined) ? { overrideAddress: legacy } : {}), store,
        userOptions: (option !== undefined) ? ["Enable.Nvr.OverrideAddress." + nvrConfig.mac + "=" + option] : [] });
      const built = logEntries.length;
      const client = makeConnectedClient({ nvrConfig, store });
      const { platform, shutdown } = makeRootPlatform(double);
      const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

      try {

        // eslint-disable-next-line no-await-in-loop -- Each case logs in a root of its own and ends its run before the next case builds one.
        await root.login();

        assert.equal(root.overrideAddress, expected, label + ": the override the cameras resolve against");
        assert.equal(root.overrideAddress, expected, label + ": a second read gives the same answer");
        assert.equal(logCount(logEntries.slice(built), "warn", zoneWarning), warnings, label + ": the warning is said once for a zoned address, and never otherwise");

        shutdown();

        // eslint-disable-next-line no-await-in-loop -- Each case logs in a root of its own and ends its run before the next case builds one.
        await settle();

        assert.equal(store.observerCount, 0, label + ": every observe loop the root started ended with its shutdown");
      } finally {

        shutdown();
        controller.abort();

        // eslint-disable-next-line no-await-in-loop -- Each case logs in a root of its own and ends its run before the next case builds one.
        await settle();
      }
    }
  });

  /* Each camera bakes its RTSP URLs into its channel profiles as it is built, so the root resolves the override before it adopts any camera. A root whose store carries
   * one camera and whose configuration carries an override logs in, and the camera's channel profiles compose against the override rather than against the camera's
   * connection host, which a resolution made only after the device observers start would leave them composed against.
   */
  test("the override address is resolved before the cameras are adopted, so a camera's channel profiles compose against it", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };

    // The camera record carries what the root's membership reconcile reads before it constructs a camera, its category and its adoption by this controller, on top of
    // the construction read set makeCameraConfig builds.
    const cameraConfig: ProtectCameraConfig = { ...makeCameraConfig({ channels: G2_PRO_CHANNELS }), isAdopted: true, isAdoptedByOther: false, modelKey: "camera" };
    const store = new TestStateStore(makeProtectState({ cameras: [cameraConfig], nvr: nvrConfig }));
    const { controller, nvr: double } = makeTestNvr({ clock, overrideAddress: "override.example", store });
    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

    try {

      await root.login();
      await settle();

      const camera = root.getDeviceById(cameraConfig.id);

      assert.ok(camera instanceof ProtectCamera, "the root adopted the camera its store carries");
      assert.match(camera.selectChannel(1920, 1080, { bias: "nearest" })?.url ?? "", /^rtsps:\/\/override\.example:7441\/alias\d\?enableSrtp$/,
        "the camera's channel profiles compose against the override, not its connection host");

      shutdown();

      await settle();

      assert.equal(store.observerCount, 0, "every observe loop the root and its camera started ended with its shutdown");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's accessory cache saves", () => {

  /* A standalone accessory has no place in Homebridge's accessory cache: the cache's serializer refuses one, and a save that named one would fail every save of the
   * run. The root adopts a bridged camera and a standalone one, and marks each as it adds and configures it inside one save window. The window's save names the
   * bridged camera and never the standalone one, and every mark the adoption made goes out in that one save.
   */
  test("a standalone camera is never handed to the cache, while the bridged camera marked in the same window is saved in one update", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };

    // Each camera record carries what the root's membership reconcile reads before it constructs a camera, its category and its adoption by this controller.
    const adopted = (options: { id: string; mac: string; name: string }): ProtectCameraConfig => ({ ...makeCameraConfig({ channels: G2_PRO_CHANNELS, ...options }),
      isAdopted: true, isAdoptedByOther: false, modelKey: "camera" });
    const bridgedConfig = adopted({ id: "camera-bridged", mac: "74ACB9000101", name: "Bridged Camera" });
    const standaloneConfig = adopted({ id: "camera-standalone", mac: "74ACB9000102", name: "Standalone Camera" });
    const store = new TestStateStore(makeProtectState({ cameras: [ bridgedConfig, standaloneConfig ], nvr: nvrConfig }));
    const { api, controller, nvr: double } = makeTestNvr({ clock, store, userOptions: ["Enable.Device.Standalone." + standaloneConfig.mac] });
    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

    try {

      await root.login();
      await settle();

      const bridged = double.platform.accessories.find((accessory) => accessory.UUID === accessoryUuid(bridgedConfig.mac));
      const standalone = double.platform.accessories.find((accessory) => accessory.UUID === accessoryUuid(standaloneConfig.mac));

      assert.ok(bridged && standalone, "the root added the bridged camera and the standalone one");
      assert.ok(api.calls.some((call) => (call.kind === "publish") && call.accessories.includes(standalone)),
        "the standalone camera was published outside the bridge");
      assert.equal(api.calls.some((call) => call.kind === "update"), false, "nothing is saved while the adoption's window is open");

      clock.advance(ACCESSORY_SAVE_WINDOW_MS);

      const saves = api.calls.filter((call) => call.kind === "update");

      assert.equal(saves.length, 1, "every mark the adoption made went out in one save");
      assert.ok(saves[0]?.accessories.includes(bridged), "the save names the bridged camera");
      assert.equal(saves.some((call) => call.accessories.includes(standalone)), false, "no save names the standalone camera");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's device names", () => {

  // Every accessory the root hands Homebridge, read as the call hands it: whether the root registered it on the bridge or published it on its own, its UUID, and the
  // display name it carries at that moment, which the configure pass after the call moves on from.
  const captureMintedNames = (api: TestHomebridgeApi): { kind: "publish" | "register"; name: string; uuid: string }[] => {

    const minted: { kind: "publish" | "register"; name: string; uuid: string }[] = [];
    const publish = api.publishExternalAccessories.bind(api);
    const register = api.registerPlatformAccessories.bind(api);

    api.publishExternalAccessories = (pluginIdentifier, accessories): void => {

      minted.push(...accessories.map((accessory) => ({ kind: "publish" as const, name: accessory.displayName, uuid: accessory.UUID })));
      publish(pluginIdentifier, accessories);
    };

    api.registerPlatformAccessories = (pluginIdentifier, platformName, accessories): void => {

      minted.push(...accessories.map((accessory) => ({ kind: "register" as const, name: accessory.displayName, uuid: accessory.UUID })));
      register(pluginIdentifier, platformName, accessories);
    };

    return minted;
  };

  /* HAP refuses an accessory whose display name is empty, and a Protect name that is empty sanitizes to nothing, so the root adds such a camera under its market
   * name, as it adds a camera reporting no name at all. Each camera is adopted at login and registered on the bridge under the name it was added under.
   */
  for(const { name, title } of [ { name: "", title: "a camera whose Protect name is empty is added to HomeKit under its market name" },
    { name: undefined, title: "a camera reporting no Protect name is added to HomeKit under its market name" } ]) {

    test(title, async () => {

      const clock = new TestClock(TEST_CLOCK_EPOCH);
      const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };

      // The camera record carries what the root's membership reconcile reads before it constructs a camera, with its name set after the builder, whose own default
      // would otherwise stand in for an absent one.
      const cameraConfig: ProtectCameraConfig = { ...makeCameraConfig({ channels: G2_PRO_CHANNELS }), isAdopted: true, isAdoptedByOther: false, modelKey: "camera",
        name };
      const store = new TestStateStore(makeProtectState({ cameras: [cameraConfig], nvr: nvrConfig }));
      const { api, controller, nvr: double } = makeTestNvr({ clock, store });
      const client = makeConnectedClient({ nvrConfig, store });
      const { platform, shutdown } = makeRootPlatform(double);
      const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

      try {

        await root.login();
        await settle();

        const accessory = double.platform.accessories.find((candidate) => candidate.UUID === accessoryUuid(cameraConfig.mac));

        assert.ok(accessory, "the root added the camera");
        assert.equal(accessory.displayName, "Test Camera Model", "the camera was added under its market name");
        assert.ok(api.calls.some((call) => (call.kind === "register") && call.accessories.includes(accessory)),
          "the camera was registered on the bridge under that name");
      } finally {

        shutdown();
        controller.abort();

        await settle();
      }
    });
  }

  /* A camera the user gave a custom name is minted under it, because a standalone camera is published under the name it is minted with before its configure pass
   * runs. The configure pass names the accessory as well, so the name is read as the root hands the accessory to Homebridge: the double records the accessory
   * itself, which the configure pass then renames, and only a read at the call sees the name the camera was minted under. A custom name HomeKit can carry nothing
   * of counts as none, so the camera is minted under the name the controller reports for it, never under an empty one HAP would refuse.
   */
  for(const { expected, override, standalone, title } of [

    { expected: "Porch", override: "Porch", standalone: false, title: "a camera with a custom name is registered on the bridge under it" },
    { expected: "Front Door", override: "🙂", standalone: false,
      title: "a camera whose custom name HomeKit can carry nothing of is registered under the name the controller reports for it" },
    { expected: "Porch", override: "Porch", standalone: true, title: "a standalone camera with a custom name is published under it" }
  ]) {

    test(title, async () => {

      const clock = new TestClock(TEST_CLOCK_EPOCH);
      const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
      const cameraConfig: ProtectCameraConfig = { ...makeCameraConfig({ channels: G2_PRO_CHANNELS, name: "Front Door" }), isAdopted: true, isAdoptedByOther: false,
        modelKey: "camera" };
      const store = new TestStateStore(makeProtectState({ cameras: [cameraConfig], nvr: nvrConfig }));
      const { api, controller, nvr: double } = makeTestNvr({ clock, store, userOptions: [ "Enable.Device.Name." + cameraConfig.mac + "=" + override,
        ...(standalone ? ["Enable.Device.Standalone." + cameraConfig.mac] : []) ] });
      const client = makeConnectedClient({ nvrConfig, store });
      const { platform, shutdown } = makeRootPlatform(double);
      const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);
      const minted = captureMintedNames(api);

      try {

        await root.login();
        await settle();

        assert.deepEqual(minted.filter((entry) => entry.uuid === accessoryUuid(cameraConfig.mac)), [{ kind: standalone ? "publish" : "register", name: expected,
          uuid: accessoryUuid(cameraConfig.mac) }], "the camera was handed to Homebridge once, under the name it was minted with");
      } finally {

        shutdown();
        controller.abort();

        await settle();
      }
    });
  }
});

describe("the controller root's orphan package camera removal", () => {

  /* A package camera whose parent doorbell is gone carries no MAC of its own, so it has no package camera of its own to take with it. The platform holds the orphan
   * beside a device accessory of another controller and one of this controller, each restored onto the bridge, and removing the orphan takes it alone. The
   * controller has only just come up, so the removal gate holds its stability sweep back and nothing but this removal reaches the platform.
   */
  test("removing a package camera whose parent is gone removes that accessory alone", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { api, controller, logEntries, nvr: double } = makeTestNvr({ clock, store });
    const orphan = makeTestAccessory("Front Door Package Camera", "74ACB9000001.PackageCamera");
    const foreign = makeTestAccessory("Other Controller Camera", "74ACB9000002");
    const own = makeTestAccessory("Garage Camera", "74ACB9000003");

    orphan.context = { nvr: nvrConfig.mac, packageCamera: "74ACB9000001" };
    foreign.context = { mac: "74ACB9000002", nvr: "AABBCCDDEEFF" };
    own.context = { mac: "74ACB9000003", nvr: nvrConfig.mac };
    restoreAccessories(double, [ orphan, foreign, own ]);

    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);

    try {

      await root.login();
      await settle();

      const logged = logEntries.length;

      root.removeHomeKitDevice(orphan);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry),
        ["Test Controller [UniFi Dream Machine SE]: Front Door Package Camera: Removing device from HomeKit."], "the removal logs its one line");
      assert.equal(double.platform.accessories.includes(orphan), false, "the orphan left the platform");
      assert.ok(double.platform.accessories.includes(foreign) && double.platform.accessories.includes(own), "both bystanders stay on the platform");
      assert.deepEqual(api.calls.filter((call) => call.kind === "unregister").flatMap((call) => call.accessories), [orphan], "the orphan alone was unregistered");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

// The handles a row drives its removal through and reads its outcome from.
interface LoggedInRoot {

  api: TestHomebridgeApi;
  clientLog: ProtectLogging;
  clock: TestClock;
  connectOptions: ConnectOptions;
  connection: TestConnection;
  double: TestProtectNvr;
  logEntries: readonly TestLogEntry[];
  mqtt: Nullable<TestMqttClient>;
  mqttCalls: TestMqttClientFactory["createCalls"];
  root: ProtectNvr;
  stop: () => Promise<void>;
  store: TestStateStore;
}

// What a row logs a root in with: the accessories restored onto the bridge, the camera and sensor records in the store, the MQTT a row asks for with how its double
// stands, the feature options, and the TLS verification preference the controller's configuration holds, absent where the row names none. The MQTT options leave out
// the factory's clock, so each double's end grace runs on the system clock and a row advancing the root's test clock never expires an end it holds.
interface LogInOptions {

  accessories?: ProtectAccessory[];
  cameras?: ProtectCameraConfig[];
  mqtt?: { connected?: boolean; holdEnd?: Promise<void> };
  sensors?: ProtectSensorConfig[];
  userOptions?: string[];
  verifyTls?: boolean;
}

// A camera record the root adopts at login: the record makeCameraConfig builds, with the category and the adoption by this controller the membership reconcile reads
// before it constructs a camera.
function adopted(config: ProtectCameraConfig): ProtectCameraConfig {

  return { ...config, isAdopted: true, isAdoptedByOther: false, modelKey: "camera" };
}

// The camera most rows adopt, and the doorbell whose package camera the camera cascade takes with it.
const PORCH = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-porch", mac: "74ACB9000101", name: "Porch Camera" }));
const FRONT_DOOR = adopted(makeCameraConfig({ channels: G6_PRO_ENTRY_CHANNELS, featureFlags: { hasPackageCamera: true, isDoorbell: true }, id: "camera-front-door",
  mac: "74ACB9000001", name: "Front Door" }));

// More cameras, for the rows that interrupt several at once.
const GARAGE = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-garage", mac: "74ACB9000102", name: "Garage Camera" }));
const YARD = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-yard", mac: "74ACB9000103", name: "Yard Camera" }));

// The prefix the controller's own lines carry, and the HKSV pause and resume it tells for every camera.
const CONTROLLER_PREFIX = "Test Controller [UniFi Dream Machine SE]: ";
const FOOTAGE_PAUSED = "HKSV: event footage is unavailable until the Protect controller is reachable again.";
const FOOTAGE_RESUMED = "HKSV: event footage is available again.";

// Turn HomeKit's recording on for one of a root's cameras, through the recording-delegate double on the streaming double the test platform builds it.
function recordOn(root: ProtectNvr, camera: ProtectCameraConfig): void {

  const device = root.getDeviceById(camera.id);

  assert.ok((device instanceof ProtectCamera) && (device.stream instanceof TestStreamingDelegate), "the camera stands on the streaming double");

  device.stream.hksv = makeRecordingDelegateDouble({ isRecording: true }) as unknown as StreamingDelegate["hksv"];
}

// Every line logged above debug since the mark, each with its level.
const said = (logEntries: readonly TestLogEntry[], mark: number): string[][] => logEntries.slice(mark).filter((entry) => entry.level !== "debug").
  map((entry) => [ entry.level, formatLogEntry(entry) ]);

/* Log a real controller root in over the controller double's platform: the row's accessories restored onto the bridge first, as Homebridge restores its cache before
 * the plugin logs in, and the row's camera and sensor records in the store the root connects to. The controller reports an uptime starting now, so the removal
 * gate stays unsettled and its stability sweep never runs, and nothing but the row's own removal reaches the platform. stop ends the run: Homebridge's shutdown, the
 * double's controller and a settle, so no observe loop or process-global subscription outlives the row.
 *
 * The platform's MQTT factory is HBPU's test factory, so a row reads every call the root made to it. A row asking for MQTT names the refused local broker on the
 * controller's configuration, as a user names theirs, and is handed the double the factory answered, standing as the row asked.
 */
async function logIn(options: LogInOptions & Required<Pick<LogInOptions, "mqtt">>): Promise<LoggedInRoot & { mqtt: TestMqttClient }>;

// A row asking for no MQTT names no broker, so the root holds no client.
async function logIn(options?: LogInOptions): Promise<LoggedInRoot>;

async function logIn(options: LogInOptions = {}): Promise<LoggedInRoot> {

  const clock = new TestClock(TEST_CLOCK_EPOCH);
  const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: clock.now(), version: "7.3.70" };
  const store = new TestStateStore(makeProtectState({ cameras: options.cameras ?? [], nvr: nvrConfig, sensors: options.sensors ?? [] }));
  const factory = new TestMqttClientFactory(options.mqtt);
  const { api, controller, logEntries, nvr: double } = makeTestNvr({ clock, mqttFactory: factory.create, store, userOptions: options.userOptions });

  restoreAccessories(double, options.accessories ?? []);

  const client = makeConnectedClient({ nvrConfig, store });
  const { platform, shutdown } = makeRootPlatform(double);
  const connects: ConnectOptions[] = [];
  const brokered = (options.mqtt === undefined) ? double.config : { ...double.config, mqttUrl: "mqtt://127.0.0.1:1" };
  const config = (options.verifyTls === undefined) ? brokered : { ...brokered, verifyTls: options.verifyTls };
  const root = new ProtectNvr(platform, config, async (connect: ConnectOptions): Promise<ProtectClient> => {

    connects.push(connect);

    return client;
  });

  const stop = async (): Promise<void> => {

    shutdown();
    controller.abort();

    await settle();
  };

  // A login or a setup read that fails stops the root before the row fails, so a red row ends rather than leaving what the root stood up running behind it.
  try {

    await root.login();
    await settle();

    // The options the root's first connect handed the library, and the logger among them, which is the one way the library's lines reach the root.
    const connectOptions = connects[0];
    const clientLog = connectOptions?.log;

    assert.ok(connectOptions && clientLog, "the root hands the library its logger at connect");

    const mqtt = factory.createCalls[0]?.client ?? null;

    assert.ok((options.mqtt === undefined) || mqtt, "a root given a broker builds its client through the platform's factory");

    return { api, clientLog, clock, connectOptions, connection: client.connection as unknown as TestConnection, double, logEntries, mqtt, mqttCalls: factory.createCalls,
      root, stop, store };
  } catch(error) {

    await stop();

    throw error;
  }
}

describe("the controller root's connect", () => {

  // The root asks unifi-protect to verify the controller's certificate exactly where its configuration turns verification on, and reads any other value as off. A
  // root connected with verification on says so at info, since it differs from the default, and one connected with it off says nothing about it.
  for(const [ verifyTls, expected ] of [ [ true, true ], [ false, false ], [ undefined, false ] ] as const) {

    test(((verifyTls === undefined) ? "an absent TLS verification preference" : ("a configured TLS verification preference of " + String(verifyTls))) +
      " connects with verification " + (expected ? "on" : "off"), async () => {

      const { connectOptions, logEntries, stop } = await logIn({ verifyTls });

      try {

        assert.equal(connectOptions.verifyTls, expected, "the connect is handed verification as a boolean, true only for a preference of true");
        assert.equal(loggedAt(logEntries, "info", "\u{1F512}\u{FE0F} TLS certificate verification enabled."), expected,
          "the verification line is said exactly when verification is on");
      } finally {

        await stop();
      }
    });
  }
});

describe("the controller root's MQTT client", () => {

  // A configuration naming no broker resolves to MQTT off, so the factory is never asked and nothing stands for the owners to publish through.
  test("a root given no broker never calls its platform's MQTT factory and holds no client", async () => {

    const { mqttCalls, root, stop } = await logIn();

    try {

      assert.deepEqual(mqttCalls, [], "the factory was never called");
      assert.equal(root.mqtt, null, "and the root holds no client");
    } finally {

      await stop();
    }
  });

  // The client prefixes every topic, writes on the log it is handed and ends with the signal it is handed, so the factory is handed each of the root's own.
  test("a root given a broker calls the factory once with the resolved settings and its own log, on its own signal", async () => {

    const { double, mqtt, mqttCalls, root, stop } = await logIn({ mqtt: {} });

    try {

      const { config, init } = expectAt(mqttCalls, 0, "the root's MQTT client");

      assert.equal(mqttCalls.length, 1, "login builds one client");
      assert.deepEqual(config, { brokerUrl: "mqtt://127.0.0.1:1", log: root.log, topicPrefix: double.config.mqttTopic }, "the resolved settings, with the root's log");
      assert.equal(init?.signal, root.signal, "on the root's own signal");
      assert.equal(root.mqtt, mqtt, "and the root holds the client the factory answered");
    } finally {

      await stop();
    }
  });

  // makeTestNvr's own factory is HBPU's test factory, so a suite naming a broker without handing a factory of its own still reaches no real broker.
  test("a root given a broker over makeTestNvr's default factory holds HBPU's test double", async () => {

    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: TEST_CLOCK_EPOCH, version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { controller, nvr: double } = makeTestNvr({ store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, { ...double.config, mqttUrl: "mqtt://127.0.0.1:1" },
      async (): Promise<ProtectClient> => makeConnectedClient({ nvrConfig, store }));

    try {

      await root.login();
      await settle();

      assert.ok(root.mqtt instanceof TestMqttClient, "the root's client is the test double");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's MQTT availability", () => {

  const CONTROLLER_MAC = makeNvrConfig().mac;

  // Every statement made on a MAC's availability topic, as its word and whether it was retained, in order.
  function statements(mqtt: TestMqttClient, mac: string): string[] {

    return mqtt.published.filter(({ topic }) => topic === (mac + "/availability")).map(({ payload, retain }) => String(payload) + (retain ? " retained" : ""));
  }

  // Liveviews restate themselves on a session, so a session's order reads against something the controller's statement has to come ahead of.
  test("a session opens with HBPU's statement and then the controller's, ahead of every other restatement", async () => {

    const { mqtt, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      assert.deepEqual(statements(mqtt, CONTROLLER_MAC), [], "no session, so nothing was stated");

      mqtt.connected = true;

      assert.deepEqual(mqtt.published.slice(0, 2).map(({ topic }) => topic), [ "availability", CONTROLLER_MAC + "/availability" ]);
      assert.deepEqual(statements(mqtt, CONTROLLER_MAC), ["online retained"], "the controller reads online");
      assert.deepEqual(statements(mqtt, PORCH.mac), ["online retained"], "and so does the camera, stating its own");
    } finally {

      await stop();
    }
  });

  // The loop states on every transition, and the verdict decides what it says, so a blip the verdict does not read leaves the statement standing.
  test("the controller and its devices state each transition of the verdict, and a blip it does not read says nothing", async () => {

    const { connection, mqtt, stop } = await logIn({ cameras: [PORCH], mqtt: {} });

    try {

      mqtt.connected = false;
      mqtt.connected = true;

      const mark = mqtt.published.length;

      connection.isHealthy = false;
      connection.transition({ from: "healthy", to: "degraded" });

      await settle();

      assert.equal(mqtt.published.length, mark, "a degraded connection the verdict does not read says nothing");

      connection.isLost = true;
      connection.transition({ from: "degraded", to: "lost" });

      await settle();

      assert.equal(statements(mqtt, CONTROLLER_MAC).at(-1), "offline retained", "the controller's loss is stated");
      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "and on the camera it feeds");

      connection.isHealthy = true;
      connection.isLost = false;
      connection.transition({ from: "lost", to: "healthy" });

      await settle();

      assert.equal(statements(mqtt, CONTROLLER_MAC).at(-1), "online retained", "the recovery is stated");
      assert.equal(statements(mqtt, PORCH.mac).at(-1), "online retained", "and on the camera");
    } finally {

      await stop();
    }
  });

  // The root reports an uptime starting at login, so the removal gate refuses to mark anything, and the statement goes out ahead of it regardless.
  test("a device leaving the adopted set is stated offline ahead of the stability gate, as a vanished record and as an unadopted one", async () => {

    const SHED = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-shed", mac: "74ACB9000102", name: "Shed Camera" }));
    const { mqtt, root, stop, store } = await logIn({ cameras: [ PORCH, SHED ], mqtt: {} });

    try {

      mqtt.connected = false;
      mqtt.connected = true;

      store.removeCameraRecord(PORCH.id);
      store.pushCameraPatch(SHED.id, { isAdopted: false });

      await settle();

      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "the vanished record reached the broker");
      assert.equal(statements(mqtt, SHED.mac).at(-1), "offline retained", "and the unadopted one");
      assert.equal(root.removals.removalStable, false, "with the removal gate closed");
    } finally {

      await stop();
    }
  });

  // The membership pass notes every configured device of its category, the doorbell's package camera through the doorbell, since a camera returning to the adopted
  // set with its record present is in neither of the pass's lists. A device of another family is noted by its own category's pass and states itself as it leaves.
  test("a pass that sees a camera leave the adopted set and a later pass that sees it return each note every camera and a doorbell's package camera, and a sensor " +
    "leaving its own set states itself offline and is noted", async () => {

    const GARAGE = makeSensorConfig({ id: "sensor-garage", mac: "74ACB9000201", name: "Garage Sensor" });
    const { mqtt, root, stop, store } = await logIn({ cameras: [ PORCH, FRONT_DOOR ], mqtt: {}, sensors: [GARAGE] });

    try {

      const porch = root.getDeviceById(PORCH.id);
      const frontDoor = root.getDeviceById(FRONT_DOOR.id);
      const garage = root.getDeviceById(GARAGE.id);
      const packageCamera = (frontDoor instanceof ProtectCamera) ? frontDoor.packageCamera : null;

      assert.ok(porch && frontDoor && garage && packageCamera, "the root configured both cameras, the doorbell's package camera and the sensor");

      // Each device's note is recorded as it is made, and then made as the device makes it.
      const noted: string[] = [];

      for(const [ label, device ] of [ [ "front door", frontDoor ], [ "garage", garage ], [ "package camera", packageCamera ], [ "porch", porch ] ] as const) {

        const note = device.noteMembershipChanged.bind(device);

        device.noteMembershipChanged = (): void => {

          noted.push(label);
          note();
        };
      }

      mqtt.connected = false;
      mqtt.connected = true;

      // What the doorbell, which neither pass moves, has stated once the session's restatements are in.
      const frontDoorStated = statements(mqtt, FRONT_DOOR.mac).length;

      store.pushCameraPatch(PORCH.id, { isAdopted: false });

      await settle();

      assert.deepEqual(noted.splice(0).toSorted(), [ "front door", "package camera", "porch" ], "the pass that sees the camera leave notes every camera");
      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "and the camera leaving states itself offline");
      assert.equal(statements(mqtt, FRONT_DOOR.mac).length, frontDoorStated, "while a camera the pass did not move states nothing new");

      store.pushCameraPatch(PORCH.id, { isAdopted: true });

      await settle();

      assert.deepEqual(noted.splice(0).toSorted(), [ "front door", "package camera", "porch" ], "the pass that sees it return notes every camera again");
      assert.equal(statements(mqtt, PORCH.mac).at(-1), "online retained", "and the camera returning states itself online");
      assert.equal(statements(mqtt, FRONT_DOOR.mac).length, frontDoorStated, "and the camera the pass did not move still states nothing new");

      store.removeSensorRecord(GARAGE.id);

      await settle();

      assert.deepEqual(noted.splice(0), ["garage"], "the sensor's own pass notes the sensor alone");
      assert.equal(statements(mqtt, GARAGE.mac).at(-1), "offline retained", "which states itself offline as it leaves");
    } finally {

      await stop();
    }
  });

  // A statement made with no session is refused and never repeated, so an accessory that stands with nothing serving it is told again at each session, and a removal no
  // session heard is held for the next one and told once.
  test("an unclaimed restored accessory is stated offline at each session, a removal before the first session once, and a live device only by itself", async () => {

    const unclaimed = makeTestAccessory("Old Camera", "74ACB9000103");
    const removed = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-removed", mac: "74ACB9000104", name: "Removed Camera" }));

    const foreign = makeTestAccessory("Foreign Camera", "74ACB9000107");

    unclaimed.context = { mac: "74ACB9000103", nvr: CONTROLLER_MAC };
    foreign.context = { mac: "74ACB9000107", nvr: "AABBCCDDEEFF" };

    const { double, mqtt, root, stop } = await logIn({ accessories: [ foreign, unclaimed ], cameras: [ PORCH, removed ], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(removed.mac));

      assert.ok(accessory, "the root added the camera it goes on to remove");

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(mqtt.published, [], "no session, so nothing reached the broker");

      mqtt.connected = true;

      assert.deepEqual(mqtt.published.slice(0, 2).map(({ topic }) => topic), [ "availability", CONTROLLER_MAC + "/availability" ],
        "the controller's statement opens the session, ahead of the removal it holds");
      assert.deepEqual(statements(mqtt, unclaimed.context.mac ?? ""), ["offline retained"], "the accessory nothing serves reads offline");
      assert.deepEqual(statements(mqtt, removed.mac), ["offline retained"], "a removal no session heard is stated at the first session");
      assert.deepEqual(statements(mqtt, PORCH.mac), ["online retained"], "and the live camera reads only what it says itself");
      assert.deepEqual(statements(mqtt, "74ACB9000107"), [], "and another controller's accessory is that controller's to state");

      mqtt.connected = false;
      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, unclaimed.context.mac ?? ""), [ "offline retained", "offline retained" ],
        "a later session is told again, since each starts from nothing");
      assert.deepEqual(statements(mqtt, removed.mac), ["offline retained"], "and the removal is not stated again");
    } finally {

      await stop();
    }
  });

  test("a removal during a session states the device offline once, and a later session says nothing more", async () => {

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: {} });

    try {

      mqtt.connected = false;
      mqtt.connected = true;

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);

      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "the removal's statement goes out with the session standing");

      const heard = statements(mqtt, PORCH.mac).length;

      mqtt.connected = false;
      mqtt.connected = true;

      assert.equal(statements(mqtt, PORCH.mac).length, heard, "and a later session is told nothing more");
    } finally {

      await stop();
    }
  });

  // The hold and its drain read whether a session stands, never whether one ever stood, so an outage after earlier sessions holds a removal as a start with none does.
  // The session that returns is what replaces the online this camera left retained.
  test("a removal in a mid-run outage states one offline at the session that returns, and nothing at one more", async () => {

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: {} });

    try {

      mqtt.connected = false;
      mqtt.connected = true;

      assert.equal(statements(mqtt, PORCH.mac).at(-1), "online retained", "the camera stated itself at an earlier session");

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      mqtt.connected = false;

      root.removeHomeKitDevice(accessory);

      mqtt.connected = true;

      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "the returning session hears the removal");

      const heard = statements(mqtt, PORCH.mac).length;

      mqtt.connected = false;
      mqtt.connected = true;

      assert.equal(statements(mqtt, PORCH.mac).length, heard, "and one more session hears nothing");
    } finally {

      await stop();
    }
  });

  // What comes back under the same MAC states its own availability, so a removal earlier in the run leaves nothing to contradict it.
  test("a device removed and adopted again in the same run is stated only by itself", async () => {

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);
      root.addHomeKitDevice(PORCH);

      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), ["online retained"], "the session hears the live device and nothing contradicting it");
    } finally {

      await stop();
    }
  });

  // A session drops a held MAC whether it states it or passes it over. A passed-over MAC left held would have the session after the device's next removal say an offline
  // a standing session already heard.
  test("a MAC passed over at a session is dropped, so a later removal is not repeated", async () => {

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);
      root.addHomeKitDevice(PORCH);

      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), ["online retained"], "the session passes over the MAC, the device adopted again stating itself");

      const readopted = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(readopted, "the root added the camera again");

      root.removeHomeKitDevice(readopted);

      assert.deepEqual(statements(mqtt, PORCH.mac), [ "online retained", "offline retained" ], "the later removal is stated with the session standing");

      mqtt.connected = false;
      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), [ "online retained", "offline retained" ], "and a later session repeats nothing");
    } finally {

      await stop();
    }
  });

  // What a held MAC is owed reads who serves it, never the controller's verdict, so a session starting through a lost controller states it as any other does.
  test("a held MAC is stated at a session that starts through a lost controller", async () => {

    const { connection, double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);

      connection.isLost = true;
      mqtt.connected = true;

      assert.equal(statements(mqtt, CONTROLLER_MAC).at(-1), "offline retained", "the session opens on the controller reading lost");
      assert.deepEqual(statements(mqtt, PORCH.mac), ["offline retained"], "and hears the removal all the same");
    } finally {

      await stop();
    }
  });

  // A removal that fails leaves its accessory standing and claimed, which no session restates, with the device already let go, so the hold alone speaks for it.
  test("a removal whose unregister throws with no session states one offline at the first session, none at the second, and online on re-adoption", async () => {

    const { api, double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      const unregister = api.unregisterPlatformAccessories.bind(api);

      api.unregisterPlatformAccessories = (): void => {

        throw new Error("HAP refused the removal.");
      };

      assert.throws(() => root.removeHomeKitDevice(accessory), /HAP refused the removal/);

      api.unregisterPlatformAccessories = unregister;

      assert.ok(double.platform.accessories.includes(accessory), "the failed removal left its accessory standing");

      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), ["offline retained"], "the first session hears the removal");

      mqtt.connected = false;
      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), ["offline retained"], "a second session hears nothing more");

      root.addHomeKitDevice(PORCH);

      assert.deepEqual(statements(mqtt, PORCH.mac), [ "offline retained", "online retained" ], "and the device adopted again states itself");
    } finally {

      await stop();
    }
  });

  // A setup that throws ahead of seeding its context leaves an accessory carrying no MAC, which no session restates, and no device in configuredDevices, so nothing
  // serves the MAC and the hold alone says so.
  test("a re-adoption whose setup throws states one offline at the first session", async (t) => {

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);

      t.mock.method(ProtectCamera.prototype as unknown as { configureHints: () => boolean }, "configureHints", (): boolean => {

        throw new Error("The camera's setup could not start.");
      });

      assert.throws(() => root.addHomeKitDevice(PORCH), /could not start/);
      assert.equal(root.configuredDevices.has(accessoryUuid(PORCH.mac)), false, "the device whose setup threw is not recorded");
      assert.equal(double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac))?.context.mac, undefined, "and its accessory carries no MAC");

      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), ["offline retained"], "the session hears one offline");
    } finally {

      await stop();
    }
  });

  // The device moved: another controller's accessory stands on the MAC this one holds, and that controller states it, so a word from here would speak over a live device.
  test("a MAC held by this controller and standing under another controller's context is not stated by this one", async () => {

    const moved = makeTestAccessory("Porch Camera", PORCH.mac);

    moved.context = { mac: PORCH.mac, nvr: "AABBCCDDEEFF" };

    const { double, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: { connected: false } });

    try {

      const accessory = double.platform.accessories.find(({ UUID }) => UUID === accessoryUuid(PORCH.mac));

      assert.ok(accessory, "the root added the camera");

      root.removeHomeKitDevice(accessory);
      double.platform.accessories.push(moved);

      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, PORCH.mac), [], "the session states nothing on the other controller's device");
    } finally {

      await stop();
    }
  });

  // A device the user disabled has no MQTT surface, so a removal held for lack of a session stays silent at the session that reads it.
  test("a disabled device's removal with no session stays silent at the next session", async () => {

    const restored = makeTestAccessory("Disabled Camera", "74ACB9000105");
    const disabled = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-disabled", mac: "74ACB9000105", name: "Disabled Camera" }));

    restored.context = { mac: disabled.mac, nvr: CONTROLLER_MAC };

    const { double, mqtt, stop } = await logIn({ accessories: [restored], cameras: [disabled], mqtt: { connected: false },
      userOptions: ["Disable.Device." + disabled.mac] });

    try {

      assert.equal(double.platform.accessories.includes(restored), false, "the restored accessory left HomeKit with no session standing");

      mqtt.connected = true;

      assert.deepEqual(mqtt.published.filter(({ topic }) => topic.startsWith(disabled.mac)), [], "the session says nothing of it");
    } finally {

      await stop();
    }
  });

  // A device's availability topic is its MAC's, so an accessory carrying no MAC has none to be stated on, whatever left it standing.
  test("a standing unclaimed accessory with no MAC is stated on no topic at a session", async () => {

    const stray = makeTestAccessory("Stray Accessory", "74ACB9000109.Stray");

    stray.context = { nvr: CONTROLLER_MAC };

    const { double, mqtt, stop } = await logIn({ accessories: [stray], mqtt: { connected: false } });

    try {

      assert.ok(double.platform.accessories.includes(stray), "the accessory stands");
      assert.equal(double.platform.isAccessoryClaimed(stray), false, "with no owner claiming it");

      mqtt.connected = true;

      assert.deepEqual(mqtt.published.filter(({ topic }) => topic.endsWith("/availability")).map(({ topic }) => topic), [CONTROLLER_MAC + "/availability"],
        "the session states the controller alone");
    } finally {

      await stop();
    }
  });

  // A package camera's topic is its parent's, so the removal of an orphan one has no topic of its own to state, and no parent's to speak over.
  test("removing a package camera whose parent is gone states nothing", async () => {

    const orphan = makeTestAccessory("Orphan Package Camera", "74ACB9000108.PackageCamera");

    orphan.context = { nvr: CONTROLLER_MAC, packageCamera: "74ACB9000108" };

    const { double, mqtt, root, stop } = await logIn({ accessories: [orphan], mqtt: {} });

    try {

      root.removeHomeKitDevice(orphan);

      assert.equal(double.platform.accessories.includes(orphan), false, "the removal ran");
      assert.deepEqual(statements(mqtt, "74ACB9000108"), [], "and it said nothing on its parent's topic");
      assert.deepEqual(statements(mqtt, ""), [], "nor on a topic with no MAC in it");

      mqtt.connected = false;
      mqtt.connected = true;

      assert.deepEqual(statements(mqtt, ""), [], "and a later session is told nothing about it");
    } finally {

      await stop();
    }
  });

  // A device the user disabled has no MQTT surface, so its restored accessory's removal says nothing with a session standing, and neither does a later session. An
  // accessory of its that a failed removal left standing is the same device, so it is not stated as an unserved one either.
  test("a disabled device states nothing, on its restored accessory's removal or at a later session", async () => {

    const restored = makeTestAccessory("Disabled Camera", "74ACB9000105");
    const disabled = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-disabled", mac: "74ACB9000105", name: "Disabled Camera" }));
    const neverAdded = adopted(makeCameraConfig({ channels: G2_PRO_CHANNELS, id: "camera-never", mac: "74ACB9000106", name: "Never Camera" }));

    restored.context = { mac: disabled.mac, nvr: CONTROLLER_MAC };

    const { double, mqtt, stop } = await logIn({ accessories: [restored], cameras: [ disabled, neverAdded ], mqtt: {},
      userOptions: [ "Disable.Device." + disabled.mac, "Disable.Device." + neverAdded.mac ] });

    try {

      assert.equal(double.platform.accessories.includes(restored), false, "the restored accessory left HomeKit");
      assert.deepEqual(statements(mqtt, disabled.mac), [], "its removal said nothing with a session standing");

      double.platform.accessories.push(restored);

      mqtt.connected = false;
      mqtt.connected = true;

      assert.deepEqual(mqtt.published.filter(({ topic }) => topic.startsWith(disabled.mac)), [], "a later session says nothing of it, standing or not");
      assert.deepEqual(mqtt.published.filter(({ topic }) => topic.startsWith(neverAdded.mac)), [], "and a disabled device with no accessory has no MQTT surface at all");
    } finally {

      double.platform.accessories.splice(double.platform.accessories.indexOf(restored), 1);

      await stop();
    }
  });

  // Aborting first would release every word with the lifetime it lives under, so what the row reads is the words themselves and no complaint that any went unsaid.
  test("shutdown states the controller's and each device's offline, and only then ends the controller's lifetime", async () => {

    const { logEntries, mqtt, root, stop } = await logIn({ cameras: [PORCH], mqtt: {} });

    try {

      const signalAtWords: boolean[] = [];

      mqtt.onEnd(() => void signalAtWords.push(root.signal.aborted));

      await stop();
      await settleUntil(() => root.phase === "shuttingDown", { description: "the root to finish its shutdown" });

      assert.equal(statements(mqtt, CONTROLLER_MAC).at(-1), "offline retained", "the controller's word");
      assert.equal(statements(mqtt, PORCH.mac).at(-1), "offline retained", "and the camera's");
      assert.deepEqual(signalAtWords, [false], "each stated while the controller's lifetime held");
      assert.equal(root.signal.aborted, true, "which the shutdown then ended");
      assert.equal(logEntries.some(({ message }) => message.includes("went unsaid")), false, "with no word left unsaid");
    } finally {

      await stop();
    }
  });

  // HBPU weighs a change-gated publish against whatever the topic last said, so a final word through that gate would say nothing here, and a subscriber reading the end
  // of the session would never see the word that ends it.
  test("the controller's final word goes out past the change gate, on a topic that already reads offline", async () => {

    const { connection, mqtt, root, stop } = await logIn({ mqtt: {} });

    try {

      mqtt.connected = false;
      mqtt.connected = true;

      connection.isLost = true;
      connection.transition({ from: "healthy", to: "lost" });

      await settle();

      assert.equal(statements(mqtt, CONTROLLER_MAC).at(-1), "offline retained", "the loss is already on the topic");

      const said = statements(mqtt, CONTROLLER_MAC).length;

      await stop();
      await settleUntil(() => root.phase === "shuttingDown", { description: "the root to finish its shutdown" });

      assert.deepEqual(statements(mqtt, CONTROLLER_MAC).slice(said), ["offline retained"], "and the final word says so again");
    } finally {

      await stop();
    }
  });

  // With no client there is nothing to wait on, so the whole of the shutdown stays in the event's own turn, which the rest of the root's teardown has always counted on.
  test("a controller with no MQTT client shuts down in the shutdown event's own turn", async () => {

    const { double, root, stop } = await logIn();

    try {

      double.platform.api.emit(APIEvent.SHUTDOWN);

      assert.equal(root.phase, "shuttingDown", "the phase moved before the event returned");
    } finally {

      await stop();
    }
  });
});

describe("the device-removal cascade", () => {

  // The controller every row's root logs in as, and another controller, whose accessories this root leaves alone.
  const CONTROLLER_MAC = makeNvrConfig().mac;
  const OTHER_CONTROLLER_MAC = "AABBCCDDEEFF";

  // The prefix the root's logger puts on every line once it has connected: the controller's name and its model.
  const PREFIX = "Test Controller [UniFi Dream Machine SE]: ";

  // Every accessory the root handed Homebridge to unregister, in order.
  function unregistered(api: TestHomebridgeApi): ProtectAccessory[] {

    return api.calls.filter((call) => call.kind === "unregister").flatMap((call) => call.accessories);
  }

  // The accessory the root added for a camera record, found by the UUID production derives from its MAC.
  function accessoryOf(double: TestProtectNvr, mac: string): ProtectAccessory {

    const accessory = double.platform.accessories.find((candidate) => candidate.UUID === accessoryUuid(mac));

    assert.ok(accessory, "the root added the accessory for " + mac);

    return accessory;
  }

  // An accessory restored onto the bridge with the context a row gives it.
  function cached(name: string, seed: string, context: ProtectAccessory["context"]): ProtectAccessory {

    const accessory = makeTestAccessory(name, seed);

    accessory.context = context;

    return accessory;
  }

  test("an accessory no longer on the platform is left alone, so a removal that already ran is a no-op", async () => {

    // A device accessory of this controller that is not on the platform, as one an earlier removal already took off it is not.
    const gone = cached("Garage Camera", "74ACB9000003", { mac: "74ACB9000003", nvr: CONTROLLER_MAC });
    const { api, logEntries, root, stop } = await logIn();

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(gone);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("an accessory of another controller is left alone", async () => {

    const foreign = cached("Other Controller Camera", "74ACB9000002", { mac: "74ACB9000002", nvr: OTHER_CONTROLLER_MAC });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [foreign] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(foreign);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.ok(double.platform.accessories.includes(foreign), "the accessory stays on the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("the system information accessory is left to the owner that manages it", async () => {

    const { api, double, logEntries, root, stop } = await logIn({ userOptions: ["Enable.NVR.SystemInfo"] });

    try {

      const systemInfo = double.platform.accessories.find((accessory) => accessory.context.systemInfo);

      assert.ok(systemInfo, "the root's system information owner added its accessory at login");

      const logged = logEntries.length;

      root.removeHomeKitDevice(systemInfo);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.ok(double.platform.accessories.includes(systemInfo), "the accessory stays on the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("an accessory the liveviews owner derives is left to that owner", async () => {

    const liveview = cached("Front Door Liveview", CONTROLLER_MAC + ".Liveview.FRONTDOOR", { liveview: "Front Door", liveviewDerived: true, nvr: CONTROLLER_MAC });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [liveview] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(liveview);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.ok(double.platform.accessories.includes(liveview), "the accessory stays on the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("an accessory of this controller carrying no MAC that is not a package camera is left alone", async () => {

    const unmanaged = cached("Unmanaged Accessory", CONTROLLER_MAC + ".Unmanaged", { nvr: CONTROLLER_MAC });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [unmanaged] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(unmanaged);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.ok(double.platform.accessories.includes(unmanaged), "the accessory stays on the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("a package camera whose parent still stands is left for the parent's removal", async () => {

    const parent = cached("Front Door", "74ACB9000001", { mac: "74ACB9000001", nvr: CONTROLLER_MAC });
    const packageCamera = cached("Front Door Package Camera", "74ACB9000001.PackageCamera", { nvr: CONTROLLER_MAC, packageCamera: "74ACB9000001" });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [ parent, packageCamera ] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(packageCamera);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [], "nothing is logged");
      assert.ok(double.platform.accessories.includes(packageCamera) && double.platform.accessories.includes(parent), "both accessories stay on the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("a configured device is named from its wrapper's live record", async () => {

    const { api, double, logEntries, root, stop } = await logIn({ cameras: [PORCH] });

    try {

      const accessory = accessoryOf(double, PORCH.mac);
      const logged = logEntries.length;

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera [Test Camera Model]: Removing camera from HomeKit."],
        "the removal names the camera from its live record");
      assert.equal(double.platform.accessories.includes(accessory), false, "the accessory left the platform");
      assert.deepEqual(unregistered(api), [accessory], "the accessory was unregistered");
    } finally {

      await stop();
    }
  });

  test("a configured device whose record is gone is named from the record the controller reports for its MAC", async () => {

    const { double, logEntries, root, stop, store } = await logIn({ cameras: [PORCH] });

    try {

      const accessory = accessoryOf(double, PORCH.mac);

      // The controller drops the camera's record and reports the same MAC again under a new id, so the wrapper's own record is gone while the MAC still resolves.
      store.removeCameraRecord(PORCH.id);
      store.addCameraRecord({ ...PORCH, id: "camera-porch-readopted", name: "Porch Camera Readopted" });

      await settle();

      const logged = logEntries.length;

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera Readopted [Test Camera Model]: Removing camera from HomeKit."],
        "the removal names the camera from the record its MAC resolves to");
      assert.equal(double.platform.accessories.includes(accessory), false, "the accessory left the platform");
    } finally {

      await stop();
    }
  });

  test("a configured device with no record at all is named from its accessory name", async () => {

    const { api, double, logEntries, root, stop, store } = await logIn({ cameras: [PORCH] });

    try {

      const accessory = accessoryOf(double, PORCH.mac);

      store.removeCameraRecord(PORCH.id);

      await settle();

      // The accessory's AccessoryInformation Name, which the wrapper's accessory name reads, is set apart from its display name, so the line shows which one it took.
      accessory.getService(api.hap.Service.AccessoryInformation)?.updateCharacteristic(api.hap.Characteristic.Name, "Porch Camera Information");

      assert.notEqual(accessory.displayName, "Porch Camera Information", "the display name and the accessory name differ");

      const logged = logEntries.length;

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera Information: Removing device from HomeKit."],
        "the removal names the device from its accessory name");
      assert.equal(double.platform.accessories.includes(accessory), false, "the accessory left the platform");
    } finally {

      await stop();
    }
  });

  test("an accessory with no configured device is named from its display name", async () => {

    const garage = cached("Garage Camera", "74ACB9000003", { mac: "74ACB9000003", nvr: CONTROLLER_MAC });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [garage] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(garage);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Garage Camera: Removing device from HomeKit."],
        "the removal names the accessory from its display name");
      assert.equal(double.platform.accessories.includes(garage), false, "the accessory left the platform");
      assert.deepEqual(unregistered(api), [garage], "the accessory was unregistered");
    } finally {

      await stop();
    }
  });

  test("a standalone device's removal tells the user to finish it in the Home app, and hands Homebridge nothing to unregister", async () => {

    const { api, double, logEntries, root, stop } = await logIn({ cameras: [PORCH], userOptions: ["Enable.Device.Standalone." + PORCH.mac] });

    try {

      const accessory = accessoryOf(double, PORCH.mac);

      assert.equal(accessory._associatedHAPAccessory.bridged, false, "the standalone camera was published outside the bridge");

      const logged = logEntries.length;

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera [Test Camera Model]: Removing camera from HomeKit. You will need to " +
        "manually delete the device in the Home app to complete the removal."], "the removal line carries the guidance");
      assert.equal(double.platform.accessories.includes(accessory), false, "the accessory left the platform");
      assert.deepEqual(unregistered(api), [], "nothing is unregistered");
    } finally {

      await stop();
    }
  });

  test("removing a doorbell removes its package camera with it", async () => {

    const { api, double, logEntries, root, stop } = await logIn({ cameras: [FRONT_DOOR] });

    try {

      const doorbell = accessoryOf(double, FRONT_DOOR.mac);
      const packageCamera = accessoryOf(double, FRONT_DOOR.mac + ".PackageCamera");
      const logged = logEntries.length;

      root.removeHomeKitDevice(doorbell);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Front Door [Test Camera Model]: Removing camera from HomeKit."],
        "the removal logs the doorbell's line alone");
      assert.equal(double.platform.accessories.includes(doorbell) || double.platform.accessories.includes(packageCamera), false, "both accessories left the platform");
      assert.deepEqual(unregistered(api), [ doorbell, packageCamera ], "the doorbell and its package camera were unregistered");
    } finally {

      await stop();
    }
  });

  test("removing an unknown device removes the package camera that names its MAC", async () => {

    const parent = cached("Front Door", "74ACB9000001", { mac: "74ACB9000001", nvr: CONTROLLER_MAC });
    const packageCamera = cached("Front Door Package Camera", "74ACB9000001.PackageCamera", { nvr: CONTROLLER_MAC, packageCamera: "74ACB9000001" });
    const { api, double, logEntries, root, stop } = await logIn({ accessories: [ parent, packageCamera ] });

    try {

      const logged = logEntries.length;

      root.removeHomeKitDevice(parent);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Front Door: Removing device from HomeKit."],
        "the removal logs the unknown device's line alone");
      assert.equal(double.platform.accessories.includes(parent) || double.platform.accessories.includes(packageCamera), false, "both accessories left the platform");
      assert.deepEqual(unregistered(api), [ parent, packageCamera ], "the device and the package camera were unregistered");
    } finally {

      await stop();
    }
  });

  test("removal cleans up the configured device, so its observers end", async () => {

    const { double, logEntries, root, stop, store } = await logIn({ cameras: [PORCH] });

    try {

      const observers = store.observerCount;
      const logged = logEntries.length;

      root.removeHomeKitDevice(accessoryOf(double, PORCH.mac));

      await settle();

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera [Test Camera Model]: Removing camera from HomeKit."],
        "the removal logs its one line");
      assert.ok(store.observerCount < observers, "the camera's observers ended with its cleanup");
    } finally {

      await stop();
    }
  });

  test("removal retires the device from the event dispatcher, so its inflight motion is cleared", async () => {

    const { double, logEntries, root, stop } = await logIn({ cameras: [PORCH] });

    try {

      const device = root.getDeviceById(PORCH.id);

      assert.ok(device, "the root adopted the camera");

      root.events.motionEventHandler(device);

      assert.equal(root.events.hasInflightMotion(device.id), true, "the motion event is inflight");

      const logged = logEntries.length;

      root.removeHomeKitDevice(accessoryOf(double, PORCH.mac));

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera [Test Camera Model]: Removing camera from HomeKit."],
        "the removal logs its one line");
      assert.equal(root.events.hasInflightMotion(device.id), false, "the retirement cleared the inflight motion");
    } finally {

      await stop();
    }
  });

  test("removal drops the device from the configured devices", async () => {

    const { double, logEntries, root, stop } = await logIn({ cameras: [PORCH] });

    try {

      const accessory = accessoryOf(double, PORCH.mac);

      assert.equal(root.configuredDevices.has(accessory.UUID), true, "the camera is configured");

      const logged = logEntries.length;

      root.removeHomeKitDevice(accessory);

      assert.deepEqual(logEntries.slice(logged).map(formatLogEntry), [PREFIX + "Porch Camera [Test Camera Model]: Removing camera from HomeKit."],
        "the removal logs its one line");
      assert.equal(root.configuredDevices.has(accessory.UUID), false, "the camera is no longer configured");
    } finally {

      await stop();
    }
  });

  /* A livestream episode a camera opens is closed by its recovery, and one the camera's removal leaves open is reclaimed with it. A controller reboot the root observes
   * makes the episode the camera opens a quiet one, the camera is removed with the episode still open and adopted again, and its recovery is then published: an
   * episode the removal reclaimed reads as a new, unclassified one, so the recovery is said as a genuine drop's, at info. Every episode this row opens is closed
   * before it ends, so nothing it published is left open on the process-global channels.
   */
  test("removal reclaims the livestream episode a removed camera left open", async () => {

    const { connection, double, logEntries, root, stop } = await logIn({ cameras: [PORCH] });
    const key = PORCH.id + ".livestream";

    try {

      connection.emit("controllerRebooted");

      const opened = logEntries.length;

      protectChannels.livestreamRecoveryStarted.publish({ attempts: 0, cameraId: PORCH.id, key, sinceLastSegmentMs: 0 });

      assert.deepEqual(logEntries.slice(opened).filter((entry) => entry.level === "warn").map(formatLogEntry), [],
        "the reboot the root observed made the episode a quiet one");

      root.removeHomeKitDevice(accessoryOf(double, PORCH.mac));

      assert.equal(root.addHomeKitDevice(PORCH), true, "the camera was adopted again");

      await settle();

      const recovered = logEntries.length;

      protectChannels.livestreamRecoveryRecovered.publish({ cameraId: PORCH.id, downtimeMs: 1000, key });

      assert.deepEqual(logEntries.slice(recovered).map((entry) => [ entry.level, formatLogEntry(entry) ]),
        [[ "info", "Porch Camera [Test Camera Model]: The livestream has recovered after 1 s." ]], "the recovery of the reclaimed episode is said at info");
    } finally {

      await stop();
    }
  });
});

/* How the root tells each camera's livestream episode. unifi-protect publishes each stream's recovery on process-global channels, and the root's livestream narration
 * tells a camera interrupted alone under the camera's own name once its gathering window closes, and cameras interrupted together once under the controller, each
 * camera's line at debug. Every row publishes on the real channels, drives the windows on the root's own clock, and reads the root's own log.
 */
describe("the controller root's livestream narration", () => {

  const INTERRUPTED = "The livestream was interrupted and is recovering.";

  // The prefix each camera's lines carry, and the publishes a row drives a camera's single stream through.
  const prefix = (camera: ProtectCameraConfig): string => (camera.name ?? "") + " [Test Camera Model]: ";
  const interrupt = (camera: ProtectCameraConfig): void => protectChannels.livestreamRecoveryStarted.publish({ attempts: 0, cameraId: camera.id,
    key: camera.id + ".high", sinceLastSegmentMs: 0 });
  const recover = (camera: ProtectCameraConfig, downtimeMs = 1000): void => protectChannels.livestreamRecoveryRecovered.publish({ cameraId: camera.id, downtimeMs,
    key: camera.id + ".high" });

  test("a camera interrupted alone is told at warn once its window closes, and its later recovery at info", async () => {

    const { clock, logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      interrupt(PORCH);

      assert.deepEqual(said(logEntries, mark), [], "nothing is said while the window gathers");

      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);

      assert.deepEqual(said(logEntries, mark), [[ "warn", prefix(PORCH) + INTERRUPTED ]], "the lone camera warns once its window closes");

      recover(PORCH, 4000);

      assert.deepEqual(said(logEntries, mark).slice(1), [[ "info", prefix(PORCH) + "The livestream has recovered after 4 s." ]], "and its recovery is told at info");
    } finally {

      await stop();
    }
  });

  test("a camera that recovers inside its window is told interrupted at warn and recovered at info, in that order, as the window closes", async () => {

    const { clock, logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      interrupt(PORCH);
      recover(PORCH);

      assert.deepEqual(said(logEntries, mark), [], "a recovery inside the window waits for it");

      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);

      assert.deepEqual(said(logEntries, mark), [ [ "warn", prefix(PORCH) + INTERRUPTED ], [ "info", prefix(PORCH) + "The livestream has recovered after 1 s." ] ],
        "the interruption, then the recovery");
    } finally {

      await stop();
    }
  });

  test("cameras interrupted together are told once by the controller, and a camera still down when the straggler wait ends is named at warn", async () => {

    const { clock, logEntries, stop } = await logIn({ cameras: [ PORCH, GARAGE, YARD ] });

    try {

      const mark = logEntries.length;

      for(const camera of [ PORCH, GARAGE, YARD ]) {

        interrupt(camera);
      }

      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);

      assert.deepEqual(said(logEntries, mark), [[ "warn", CONTROLLER_PREFIX + "Livestreams on 3 cameras were interrupted at once and are recovering." ]],
        "the controller tells the group once, and no camera's own line reaches above debug");

      recover(PORCH);
      recover(GARAGE);

      assert.deepEqual(said(logEntries, mark).slice(1), [], "a grouped camera's recovery is told at debug");

      clock.advance(PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS);

      const straggled = [ [ "info", CONTROLLER_PREFIX + "Livestreams have recovered on 2 cameras." ], [ "warn", prefix(YARD) + INTERRUPTED ] ];

      assert.deepEqual(said(logEntries, mark).slice(1), straggled, "the group's recovery counts the recovered cameras, and the camera still down is named");

      recover(YARD, 15000);

      assert.deepEqual(said(logEntries, mark).slice(3), [[ "info", prefix(YARD) + "The livestream has recovered after 15 s." ]], "its own recovery follows at info");
    } finally {

      await stop();
    }
  });

  test("a group of which one camera recovers by the end of the straggler wait tells its recovery on 1 camera", async () => {

    const { clock, logEntries, stop } = await logIn({ cameras: [ PORCH, GARAGE ] });

    try {

      const mark = logEntries.length;

      interrupt(PORCH);
      interrupt(GARAGE);
      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);
      recover(PORCH);
      clock.advance(PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS);

      const told = [ [ "warn", CONTROLLER_PREFIX + "Livestreams on 2 cameras were interrupted at once and are recovering." ],
        [ "info", CONTROLLER_PREFIX + "Livestreams have recovered on 1 camera." ], [ "warn", prefix(GARAGE) + INTERRUPTED ] ];

      assert.deepEqual(said(logEntries, mark), told, "the group's recovery names its one recovered camera in the singular");
    } finally {

      await stop();
    }
  });

  test("an organic reboot keeps the group's recovery, its straggler wait and the controller's HKSV pause and resume", async () => {

    const { clock, connection, logEntries, root, stop } = await logIn({ cameras: [ PORCH, GARAGE, YARD ] });

    try {

      await settle();
      recordOn(root, PORCH);

      const mark = logEntries.length;

      for(const camera of [ PORCH, GARAGE, YARD ]) {

        interrupt(camera);
      }

      connection.isLost = true;
      connection.emit("controllerLost");
      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);
      connection.emit("controllerRebooted");
      recover(PORCH);
      recover(GARAGE);
      connection.isLost = false;
      connection.emit("controllerRecovered");
      clock.advance(PROTECT_LIVESTREAM_GROUP_STRAGGLER_MS);

      const told = [ [ "warn", CONTROLLER_PREFIX + FOOTAGE_PAUSED ],
        [ "warn", CONTROLLER_PREFIX + "Livestreams on 3 cameras were interrupted at once and are recovering." ], [ "info", CONTROLLER_PREFIX + FOOTAGE_RESUMED ],
        [ "info", CONTROLLER_PREFIX + "Livestreams have recovered on 2 cameras." ], [ "warn", prefix(YARD) + INTERRUPTED ] ];

      assert.deepEqual(said(logEntries, mark), told,
        "the pause at the loss, the group, the resume at the return, the group's recovery and the straggler are each told once across the reboot");
    } finally {

      await stop();
    }
  });

  test("a reboot inside the window closes it at once", async () => {

    const { connection, logEntries, stop } = await logIn({ cameras: [ PORCH, GARAGE ] });

    try {

      const mark = logEntries.length;

      interrupt(PORCH);
      interrupt(GARAGE);
      connection.emit("controllerRebooted");

      assert.deepEqual(said(logEntries, mark), [[ "warn", CONTROLLER_PREFIX + "Livestreams on 2 cameras were interrupted at once and are recovering." ]],
        "the reboot closes the window without waiting on it");

      recover(PORCH);
      recover(GARAGE);

      assert.deepEqual(said(logEntries, mark).slice(1), [[ "info", CONTROLLER_PREFIX + "Livestreams have recovered on 2 cameras." ]], "and the group recovers once");
    } finally {

      await stop();
    }
  });

  test("a shutdown inside the window says nothing and leaves no timer behind", () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const controller = new AbortController();
    const cameraLog = capturingLog();
    const log = capturingLog();
    const narrator = new LivestreamNarrator({ cameraLog: (cameraId: string): Nullable<typeof cameraLog> => (cameraId === PORCH.id) ? cameraLog : null, clock,
      isDisruptionExpected: (): boolean => false, log, signal: controller.signal });

    narrator.wire();

    try {

      interrupt(PORCH);

      assert.equal(clock.pending, 1, "the window is armed");

      controller.abort();

      assert.equal(clock.pending, 0, "the shutdown drains it");

      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);
      recover(PORCH);

      assert.deepEqual([ ...log.entries, ...cameraLog.entries ], [], "and nothing is said, the channels detached with it");
    } finally {

      controller.abort();
    }
  });
});

/* The HKSV pause the controller tells for every camera when its connection is lost, and its resume when the connection returns. Only the controller sees every camera,
 * so it tells the pause once, where any camera has recording on, at warn, or quietly where the loss is one it expects, and its resume at info, or quietly with it.
 * Each row moves the connection double's loss lever and emits the library's announcement, and reads the root's own log.
 */
describe("the controller root's HKSV pause across a lost connection", () => {

  test("a lost connection tells the pause once at warn where a camera records, a change of the loss's class adds nothing, and the return is told at info",
    async () => {

      const { connection, logEntries, root, stop } = await logIn({ cameras: [ PORCH, GARAGE ] });

      try {

        await settle();
        recordOn(root, GARAGE);

        const mark = logEntries.length;

        connection.isLost = true;
        connection.emit("controllerLost");
        connection.emit("controllerLost");

        assert.deepEqual(said(logEntries, mark), [[ "warn", CONTROLLER_PREFIX + FOOTAGE_PAUSED ]], "the pause is told once for every camera");

        connection.isLost = false;
        connection.emit("controllerRecovered");

        assert.deepEqual(said(logEntries, mark).slice(1), [[ "info", CONTROLLER_PREFIX + FOOTAGE_RESUMED ]], "and its return at info");

        connection.emit("controllerRecovered");

        assert.equal(said(logEntries, mark).length, 2, "a second return tells nothing more");
      } finally {

        await stop();
      }
    });

  test("a lost connection with no camera recording tells neither the pause nor its return", async () => {

    const { connection, logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      connection.isLost = true;
      connection.emit("controllerLost");
      connection.isLost = false;
      connection.emit("controllerRecovered");

      assert.deepEqual(said(logEntries, mark), [], "nothing records, so nothing is paused");
    } finally {

      await stop();
    }
  });

  /* The root's debug lines reach the log only with debug logging on, through the gate's warn channel. The loss runs with debug logging off, where nothing reaches the
   * log, which places neither the pause nor its return at info or above, and with it on, where each arrives once, which proves each was told at debug rather than not
   * told at all.
   */
  for(const debug of [ false, true ]) {

    const logging = debug ? "on" : "off";

    test("a loss inside an observed reboot's settling tail tells its pause and return below warn and info, latched, with debug logging " + logging, async () => {

      const { clock, connection, logEntries, root, stop } = await logIn(debug ? { cameras: [PORCH], userOptions: ["Enable.Log.Debug"] } : { cameras: [PORCH] });

      try {

        await settle();
        recordOn(root, PORCH);
        connection.emit("controllerRebooted");

        const mark = logEntries.length;

        connection.isLost = true;
        connection.emit("controllerLost");
        clock.advance(PROTECT_NVR_REBOOT_RECENCY_MS);
        connection.isLost = false;
        connection.emit("controllerRecovered");

        if(debug) {

          const gated = [ [ "warn", CONTROLLER_PREFIX + FOOTAGE_PAUSED ], [ "warn", CONTROLLER_PREFIX + FOOTAGE_RESUMED ] ];

          assert.deepEqual(said(logEntries, mark).filter(([ , line ]) => line?.startsWith(CONTROLLER_PREFIX + "HKSV: ")), gated,
            "with debug logging on, the pause and its return each arrive once through the gate");
        } else {

          assert.deepEqual(said(logEntries, mark), [], "the expected loss's pause and its return, after the tail has passed, each stay at debug");
        }
      } finally {

        await stop();
      }
    });
  }
});

/* What the root says when a livestream cannot be read directly from the controller and is read through UniFi OS instead. unifi-protect publishes each fallback on a
 * process-global channel and says nothing to the user itself. Every row publishes on the real channel and reads the root's own log.
 */
describe("the controller root's livestream route fallback narration", () => {

  const PREFIX = "Test Controller [UniFi Dream Machine SE]: ";
  const NO_DIRECT_ADDRESS = PREFIX + "The Protect controller did not offer a direct livestream connection. Reading livestreams through UniFi OS instead.";
  const NO_VIDEO = "Porch Camera [Test Camera Model]: The direct livestream connection carried no video. Reading this camera's livestream through UniFi OS until " +
    "it next reconnects.";
  const RESTARTING = PREFIX + "The Protect controller's livestream port (TCP 7446) was not answering while the controller restarted. Reading livestreams through " +
    "UniFi OS until they next reconnect.";
  const UNREACHABLE = PREFIX + "Unable to reach the Protect controller's livestream port (TCP 7446). Reading livestreams through UniFi OS instead. Check that " +
    "Homebridge can reach that port on the controller.";

  test("a direct route that cannot be reached is said once by the controller, naming the port, however many streams fall back", async () => {

    const { logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".high", port: 7446, reason: "unreachable" });
      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".low", port: 7446, reason: "unreachable" });

      assert.deepEqual(said(logEntries, mark), [[ "warn", UNREACHABLE ]], "the second stream's fallback repeats nothing");
    } finally {

      await stop();
    }
  });

  test("a controller that offers no direct address is said once at info, and a direct connection that carried no video is said by its camera each time", async () => {

    const { logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".high", port: null, reason: "noDirectAddress" });
      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".low", port: null, reason: "noDirectAddress" });
      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".high", port: 7446, reason: "noMedia" });
      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".high", port: 7446, reason: "noMedia" });

      assert.deepEqual(said(logEntries, mark), [ [ "info", NO_DIRECT_ADDRESS ], [ "info", NO_VIDEO ], [ "info", NO_VIDEO ] ],
        "one line for the controller, and one from the camera for each fallback of its own");
    } finally {

      await stop();
    }
  });

  test("a fallback for a camera this controller does not hold says nothing", async () => {

    const { logEntries, stop } = await logIn({ cameras: [PORCH] });

    try {

      const mark = logEntries.length;

      protectChannels.livestreamRouteFallback.publish({ cameraId: "camera-elsewhere", key: "camera-elsewhere.high", port: 7446, reason: "unreachable" });

      assert.deepEqual(logEntries.slice(mark).map(formatLogEntry), [], "another controller's fallback is not this controller's to say");
    } finally {

      await stop();
    }
  });

  test("a fallback while a stream is recovering is held, and said once that stream has recovered", async () => {

    const { clock, logEntries, stop } = await logIn({ cameras: [PORCH] });
    const key = PORCH.id + ".high";

    try {

      protectChannels.livestreamRecoveryStarted.publish({ attempts: 0, cameraId: PORCH.id, key, sinceLastSegmentMs: 0 });

      const recovering = logEntries.length;

      protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key, port: 7446, reason: "unreachable" });

      assert.deepEqual(said(logEntries, recovering), [], "a stream that has not come back yet is on no route to report");

      protectChannels.livestreamRecoveryRecovered.publish({ cameraId: PORCH.id, downtimeMs: 1000, key });
      clock.advance(PROTECT_LIVESTREAM_GROUP_WINDOW_MS);

      const told = [ [ "warn", "Porch Camera [Test Camera Model]: The livestream was interrupted and is recovering." ],
        [ "info", "Porch Camera [Test Camera Model]: The livestream has recovered after 1 s." ], [ "warn", UNREACHABLE ] ];

      assert.deepEqual(said(logEntries, recovering), told, "the lone camera's interruption and recovery are said as its window closes, then the route it came back on");
    } finally {

      await stop();
    }
  });

  test("a fallback held for a recovering stream is dropped when the stream ends, and a new stream's fallback is said at once", async () => {

    const { logEntries, stop } = await logIn({ cameras: [PORCH] });
    const key = PORCH.id + ".high";
    const fallBack = (): void => protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key, port: 7446, reason: "unreachable" });

    try {

      protectChannels.livestreamRecoveryStarted.publish({ attempts: 0, cameraId: PORCH.id, key, sinceLastSegmentMs: 0 });

      const recovering = logEntries.length;

      fallBack();
      protectChannels.livestreamSessionClosed.publish({ cameraId: PORCH.id, key, reason: "the last subscriber disposed" });

      assert.deepEqual(said(logEntries, recovering), [], "a stream that ended before it came back says nothing of its route");

      fallBack();

      assert.deepEqual(said(logEntries, recovering), [[ "warn", UNREACHABLE ]], "the stream that replaced it has no recovery to wait on");
    } finally {

      await stop();
    }
  });

  test("a fallback while a reboot settles is said once as the restart's, and the port line is said again once the controller has settled", async () => {

    const { clock, connection, logEntries, stop } = await logIn({ cameras: [PORCH] });
    const fallBack = (): void => protectChannels.livestreamRouteFallback.publish({ cameraId: PORCH.id, key: PORCH.id + ".high", port: 7446, reason: "unreachable" });

    try {

      const first = logEntries.length;

      fallBack();

      assert.deepEqual(said(logEntries, first), [[ "warn", UNREACHABLE ]], "the line is said before the reboot");

      connection.emit("controllerRebooted");

      const settling = logEntries.length;

      fallBack();
      fallBack();

      assert.deepEqual(said(logEntries, settling), [[ "info", RESTARTING ]], "a fallback inside the reboot's settling window is said once, with no port advice");

      clock.advance(PROTECT_NVR_REBOOT_RECENCY_MS);

      const settled = logEntries.length;

      fallBack();
      fallBack();

      assert.deepEqual(said(logEntries, settled), [[ "warn", UNREACHABLE ]], "the reboot freed the line to be said once more");
    } finally {

      await stop();
    }
  });
});

describe("the controller root's client logger", () => {

  // The prefix a connected root's lines carry, unifi-protect's sentence for a lost connection, the reason it attaches to that line, and the line the two join into.
  const PREFIX = "Test Controller [UniFi Dream Machine SE]: ";
  const SENTENCE = "The UniFi Protect controller appears unreachable; the connection is lost and recovery is polling";
  const LOST = SENTENCE + ".";
  const REASON = "The UniFi Protect controller answered the request with HTTP status 503";
  const JOINED = SENTENCE + ": " + REASON + ".";

  test("every level carries the controller's prefix", async () => {

    const { clientLog, logEntries, stop } = await logIn({ userOptions: ["Enable.Log.Debug"] });

    try {

      const said = logEntries.length;

      clientLog.error("An error line.");
      clientLog.warn("A warn line.");
      clientLog.info("An info line.");
      clientLog.debug("A debug line.");

      // The debug gate routes an open debug line through warn, so the line's level is what tells this row's gate from a bare write through the plugin's root.
      assert.deepEqual(logEntries.slice(said), [ { level: "error", message: PREFIX + "An error line.", params: [] },
        { level: "warn", message: PREFIX + "A warn line.", params: [] }, { level: "info", message: PREFIX + "An info line.", params: [] },
        { level: "warn", message: PREFIX + "A debug line.", params: [] } ]);
    } finally {

      await stop();
    }
  });

  test("a reason joins its sentence with one period, at each level that writes one", async () => {

    const { clientLog, logEntries, stop } = await logIn();

    try {

      const said = logEntries.length;

      clientLog.error(LOST, { reason: REASON });
      clientLog.warn(LOST, { reason: REASON });
      clientLog.info(LOST, { reason: REASON });

      assert.deepEqual(logEntries.slice(said), [ { level: "error", message: PREFIX + JOINED, params: [] }, { level: "warn", message: PREFIX + JOINED, params: [] },
        { level: "info", message: PREFIX + JOINED, params: [] } ]);
    } finally {

      await stop();
    }
  });

  test("a reason behind another parameter is still found", async () => {

    const { clientLog, logEntries, stop } = await logIn();

    try {

      const said = logEntries.length;

      clientLog.warn(LOST, "another parameter", { attempts: 3 }, { reason: REASON });

      assert.deepEqual(logEntries.slice(said), [{ level: "warn", message: PREFIX + JOINED, params: [] }]);
    } finally {

      await stop();
    }
  });

  // A rendered read cannot tell a format parameter from a finished string, so this reads the entry the sink was handed: one string, and nothing left to format.
  test("a percent sign in a reason is text, because the line reaches its sink as one finished string", async () => {

    const { clientLog, logEntries, stop } = await logIn();

    try {

      const said = logEntries.length;

      clientLog.warn(LOST, { reason: "100%s of %d" });

      assert.deepEqual(logEntries.slice(said), [{ level: "warn", message: PREFIX + SENTENCE + ": 100%s of %d.", params: [] }]);
    } finally {

      await stop();
    }
  });

  test("no reason, an empty reason and a reason that is no string each leave the sentence alone", async () => {

    const { clientLog, logEntries, stop } = await logIn();

    try {

      for(const parameters of [ [], [{ attempts: 3 }], [{ reason: "" }], [{ reason: new Error("An error rather than words.") }], [null], ["a string"] ]) {

        const said = logEntries.length;

        clientLog.warn(LOST, ...parameters);

        assert.deepEqual(logEntries.slice(said), [{ level: "warn", message: PREFIX + LOST, params: [] }], JSON.stringify(parameters));
      }
    } finally {

      await stop();
    }
  });

  test("with debug logging on, the echo carries the sentence and the whole context behind the joined line", async () => {

    const { clientLog, logEntries, stop } = await logIn({ userOptions: ["Enable.Log.Debug"] });

    try {

      const said = logEntries.length;

      clientLog.warn(LOST, { reason: REASON });

      assert.deepEqual(logEntries.slice(said), [ { level: "warn", message: PREFIX + JOINED, params: [] },
        { level: "warn", message: PREFIX + LOST, params: [{ reason: REASON }] } ]);
    } finally {

      await stop();
    }
  });

  // The double's plugin log is ungated, so a line that went around the controller's gate would still arrive. The level and the prefix show it came through the gate.
  test("a controller-scoped debug entry answers once connected, on the gate's warn channel and under the prefix", async () => {

    const { clientLog, logEntries, stop } = await logIn({ userOptions: ["Enable.Log.Debug." + makeNvrConfig().mac] });

    try {

      const said = logEntries.length;

      clientLog.debug("A debug line.");

      assert.deepEqual(logEntries.slice(said), [{ level: "warn", message: PREFIX + "A debug line.", params: [] }]);
    } finally {

      await stop();
    }
  });

  // Ahead of the first connect there is no controller identity for a scoped entry to match, so a scoped entry stays silent there as every debug line of the root's does.
  test("a line ahead of the first connect answers a global debug entry and stays silent under a controller-scoped one", async () => {

    const line = "A debug line ahead of the connect.";

    for(const { answered, option } of [ { answered: 1, option: "Enable.Log.Debug" }, { answered: 0, option: "Enable.Log.Debug." + makeNvrConfig().mac } ]) {

      const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: TEST_CLOCK_EPOCH, version: "7.3.70" };
      const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
      const { controller, logEntries, nvr: double } = makeTestNvr({ clock: new TestClock(TEST_CLOCK_EPOCH), store, userOptions: [option] });
      const { platform, shutdown } = makeRootPlatform(double);
      const client = makeConnectedClient({ nvrConfig, store });
      const root = new ProtectNvr(platform, double.config, async ({ log }): Promise<ProtectClient> => {

        log?.debug(line);

        return client;
      });

      // eslint-disable-next-line no-await-in-loop -- Each entry logs a root in of its own, and one at a time keeps each assertion's message its own entry's.
      await root.login();

      assert.equal(logCount(logEntries, "warn", line), answered, option);

      shutdown();
      controller.abort();

      // eslint-disable-next-line no-await-in-loop -- Each root is torn down before the next is built, so no process-global subscription outlives its row.
      await settle();
    }
  });

  /* unifi-protect's debug lines reach the gate from inside unifi-protect, so a read that throws on an absent record would land there. The line drops to global scope, so
   * a global entry still answers it and a controller-scoped one goes silent. Each entry says a line first while the record holds, so a MAC cached from that line would
   * keep the scoped entry answering.
   */
  test("a debug line with the record gone does not throw, answers a global entry and stays silent under a controller-scoped one", async () => {

    const held = "A debug line while the record holds.";

    for(const { answer, option } of [ { answer: [{ level: "warn", message: PREFIX + "A debug line.", params: [] }], option: "Enable.Log.Debug" },
      { answer: [], option: "Enable.Log.Debug." + makeNvrConfig().mac } ]) {

      // eslint-disable-next-line no-await-in-loop -- Each entry logs a root in of its own, and one at a time keeps each assertion's message its own entry's.
      const { clientLog, logEntries, root, stop } = await logIn({ userOptions: [option] });
      const { nvr } = root.client;

      try {

        clientLog.debug(held);

        assert.equal(logCount(logEntries, "warn", held), 1, option + " answers while the record holds");

        Object.defineProperty(root.client, "nvr", { configurable: true, value: { get config(): never {

          throw new ReferenceError("The NVR configuration is not available.");
        }, peek: (): undefined => undefined } });

        const said = logEntries.length;

        assert.doesNotThrow(() => clientLog.debug("A debug line."));
        assert.deepEqual(logEntries.slice(said), answer, option + " with the record gone");
      } finally {

        Object.defineProperty(root.client, "nvr", { configurable: true, value: nvr });

        // eslint-disable-next-line no-await-in-loop -- Each root is torn down before the next is built, so no process-global subscription outlives its row.
        await stop();
      }
    }
  });
});

describe("the controller root's client logger through a scheduled reboot", () => {

  // The cadence an enabled-without-a-value schedule waits, and the lines these rows drive the root's client logger with, each with the context the library attaches.
  const REBOOT_INTERVAL_MS = PROTECT_NVR_REBOOT_INTERVAL * 60 * 60 * 1000;
  const LIBRARY_ERROR = "A line the library logs at the error level.";
  const LIBRARY_WARN = "A line the library logs at the warn level.";
  const OVERDUE_LINE = "The Protect controller has not returned from its scheduled reboot.";

  // Log a root in and run its schedule to the moment the controller accepts the command. A genuine reboot drops the connection within seconds, so this one reads
  // unhealthy, which leaves the no-op confirmation inert and the outage the row's own to stand. A row asking for MQTT is handed the double, as logIn hands it.
  async function acceptReboot(options: LogInOptions & Required<Pick<LogInOptions, "mqtt">>): Promise<LoggedInRoot & { mqtt: TestMqttClient }>;

  async function acceptReboot(options?: LogInOptions): Promise<LoggedInRoot>;

  async function acceptReboot(options: LogInOptions = {}): Promise<LoggedInRoot> {

    const logged = await logIn(options);

    logged.root.reboot.schedule({ upSince: TEST_CLOCK_EPOCH });
    logged.clock.advance(REBOOT_INTERVAL_MS);

    await settle();

    logged.connection.isHealthy = false;

    return logged;
  }

  // Say one line at each gated level through the root's client logger, as the library says them.
  function sayBoth(clientLog: ProtectLogging): void {

    clientLog.warn(LIBRARY_WARN, { level: "warn" });
    clientLog.error(LIBRARY_ERROR, { level: "error" });
  }

  test("with no reboot in progress, a warn and an error show at once", async () => {

    const { clientLog, logEntries, root, stop } = await logIn();

    try {

      assert.equal(root.reboot.isRebootOnTime, false, "nothing holds the gate");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "the warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does the error");
    } finally {

      await stop();
    }
  });

  /* With debug logging on, a hidden line's echo arrives on the warn channel through the debug gate holding the same words, so a count of the sentence at warn would read
   * both. They are told apart by what they carry: the line reaches its sink as one finished string with no parameters, and the echo carries the context it was said with.
   */
  test("a reboot on time shows neither level and logs no line of the plugin's, and each still echoes through the debug gate", async () => {

    const { clientLog, clock, connection, logEntries, stop } = await acceptReboot({ userOptions: ["Enable.Log.Debug"] });
    const carrying = (text: string, params: number): number => logEntries.filter((entry) => entry.message.includes(text) && (entry.params.length === params)).length;

    try {

      connection.isRebooting = true;
      sayBoth(clientLog);
      clock.advance(REBOOT_EXPECTED_RETURN_MS - 1);

      assert.equal(carrying(LIBRARY_WARN, 0), 0, "the warn is hidden");
      assert.equal(carrying(LIBRARY_ERROR, 0), 0, "and so is the error");
      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 0, "and the plugin has nothing to say yet");
      assert.equal(carrying(LIBRARY_WARN, 1), 1, "the warn still echoes");
      assert.equal(carrying(LIBRARY_ERROR, 1), 1, "and so does the error");
    } finally {

      await stop();
    }
  });

  test("a reboot on time hides a line carrying a reason whole, and its echo stays", async () => {

    const { clientLog, connection, logEntries, stop } = await acceptReboot({ userOptions: ["Enable.Log.Debug"] });
    const reason = "The UniFi Protect controller answered the request with HTTP status 503";

    try {

      connection.isRebooting = true;

      clientLog.warn(LIBRARY_WARN, { reason });
      clientLog.error(LIBRARY_ERROR, { reason });

      assert.deepEqual(logEntries.filter(({ message }) => message.includes(reason)), [], "neither joined line reaches a sink");
      assert.equal(logEntries.filter(({ message, params }) => [ LIBRARY_WARN, LIBRARY_ERROR ].some((line) => message.includes(line)) && (params.length === 1)).length, 2,
        "and each echo does, with its context");
    } finally {

      await stop();
    }
  });

  test("a reboot past the bound logs the plugin's line once, replays nothing, and shows each level afterward", async () => {

    const { clientLog, clock, connection, logEntries, stop } = await acceptReboot();

    try {

      connection.isRebooting = true;
      sayBoth(clientLog);
      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 1, "the bound logs the plugin's line");
      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 0, "and no hidden warn comes back with it");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 0, "nor any hidden error");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "a warn past the bound shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error, a refused sign-in among them");

      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 1, "and the plugin's line is said once");
    } finally {

      await stop();
    }
  });

  // The bound reads the verdict, so each fact on its own counts as a controller still out, and a connection that has concluded neither does not.
  for(const { expected, facts, name } of [

    { expected: 1, facts: { isLost: true, isRebooting: false }, name: "lost alone" },
    { expected: 1, facts: { isLost: false, isRebooting: true }, name: "rebooting alone" },
    { expected: 0, facts: { isLost: false, isRebooting: false }, name: "neither lost nor rebooting" }
  ]) {

    test("the bound with the controller " + name + " logs " + String(expected) + " line", async () => {

      const { clock, connection, logEntries, stop } = await acceptReboot();

      try {

        Object.assign(connection, facts);
        clock.advance(REBOOT_EXPECTED_RETURN_MS);

        assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), expected);
      } finally {

        await stop();
      }
    });
  }

  test("a recovery before the bound logs nothing, a warn after it shows at once, and a later loss meets no bound", async () => {

    const { clientLog, clock, connection, logEntries, root, stop } = await acceptReboot();

    try {

      connection.isRebooting = true;
      connection.transition({ from: "healthy", to: "lost" });

      await settle();

      connection.isHealthy = true;
      connection.isRebooting = false;
      connection.transition({ from: "lost", to: "healthy" });

      await settle();

      assert.equal(root.phase, "running", "the recovery edge concluded the reboot");
      assert.equal(root.reboot.isRebootOnTime, false, "and opened the gate");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "a warn after the recovery shows at once");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");

      connection.isLost = true;
      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 0, "a later loss meets no bound");
    } finally {

      await stop();
    }
  });

  test("a controller that never restarted opens the gate at the grace, and a later loss meets no bound", async () => {

    const { clientLog, clock, connection, logEntries, root, stop } = await logIn();

    try {

      root.reboot.schedule({ upSince: TEST_CLOCK_EPOCH });
      clock.advance(REBOOT_INTERVAL_MS);

      await settle();

      assert.equal(root.reboot.isRebootOnTime, true, "the accepted command closed the gate");

      clock.advance(PROTECT_NVR_REBOOT_CONFIRM_GRACE_MS);

      assert.equal(root.phase, "running", "the no-op confirmation found a healthy controller and resumed");
      assert.equal(root.reboot.isRebootOnTime, false, "and opened the gate");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "a warn after it shows at once");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");

      connection.isLost = true;
      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 0, "a later loss meets no bound");
    } finally {

      await stop();
    }
  });

  test("a command in flight shows each level, in the phase that hides nothing of it", async () => {

    const { clientLog, clock, logEntries, root, stop } = await logIn();
    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();

    try {

      root.client.reboot = async (): Promise<void> => promise;
      root.reboot.schedule({ upSince: TEST_CLOCK_EPOCH });
      clock.advance(REBOOT_INTERVAL_MS);

      await settle();

      assert.equal(root.phase, "rebooting", "the attempt moved the phase ahead of the command");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "the controller has accepted nothing, so a warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");

      resolve();

      await settle();

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "the accepted command hides the next warn");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and the next error");
    } finally {

      resolve();

      await stop();
    }
  });

  test("a refused command shows each level, on the way out of the phase and past it", async () => {

    const { clientLog, clock, logEntries, root, stop } = await logIn();
    const { promise, reject }: PromiseWithResolvers<void> = Promise.withResolvers();

    try {

      root.client.reboot = async (): Promise<void> => promise;
      root.reboot.schedule({ upSince: TEST_CLOCK_EPOCH });
      clock.advance(REBOOT_INTERVAL_MS);

      await settle();

      reject(new Error("The controller refused the command."));

      await settle();

      assert.equal(root.phase, "running", "the attempt rolled back");
      assert.ok(loggedAt(logEntries, "error", "Unable to reboot the Protect controller: The controller refused the command."), "and said so");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "a warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");
    } finally {

      await stop();
    }
  });

  // A recovery during the command's flight ends the reboot ahead of the command's answer, with no key yet for it to clear, so the answer must arm none. Armed anyway, the
  // gate would hide the library's lines with the phase running, for a reboot that is over, and nothing but the bound would open it.
  test("a recovery during the command's flight leaves the gate open once the command is accepted, and meets no bound", async () => {

    const { clientLog, clock, connection, logEntries, root, stop } = await logIn();
    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();

    try {

      root.client.reboot = async (): Promise<void> => promise;
      root.reboot.schedule({ upSince: TEST_CLOCK_EPOCH });
      clock.advance(REBOOT_INTERVAL_MS);

      await settle();

      assert.equal(root.phase, "rebooting", "the attempt moved the phase ahead of the command");

      connection.isHealthy = false;
      connection.transition({ from: "healthy", to: "lost" });

      await settle();

      connection.isHealthy = true;
      connection.transition({ from: "lost", to: "healthy" });

      await settle();

      assert.equal(root.phase, "running", "the recovery edge ended the reboot ahead of the command's answer");

      resolve();

      await settle();

      assert.equal(root.reboot.isRebootOnTime, false, "the accepted command armed nothing");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "so a warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");

      connection.isLost = true;
      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 0, "and a later loss meets no bound");

      let commands = 0;

      connection.isLost = false;
      root.client.reboot = async (): Promise<void> => {

        commands++;
      };

      clock.advance(REBOOT_INTERVAL_MS);

      await settle();

      assert.equal(commands, 1, "and the next cycle still comes round");
    } finally {

      resolve();

      await stop();
    }
  });

  // Warn and error output alone read the gate, so an info line shows however the reboot stands.
  test("an info line during an on-time reboot is shown", async () => {

    const line = "A line unifi-protect logs at the info level.";
    const { clientLog, logEntries, root, stop } = await acceptReboot();

    try {

      assert.equal(root.reboot.isRebootOnTime, true, "the accepted command closed the gate");

      clientLog.info(line);

      assert.equal(logCount(logEntries, "info", line), 1, "and the info line shows through it");
    } finally {

      await stop();
    }
  });

  // An MQTT client's end holds the terminal phase back while the final words go out, and the expected return has already ended by then, so this is the one window where
  // the gate's opening shows: nothing has been torn down yet, so a line the library says here is a true one.
  test("a shutdown in the middle of a reboot, an MQTT client still ending, opens the gate with a warn and an error showing", async () => {

    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
    const { clientLog, connection, double, logEntries, root, stop } = await acceptReboot({ mqtt: { holdEnd: promise } });

    try {

      connection.isRebooting = true;

      assert.equal(root.reboot.isRebootOnTime, true, "the accepted command closed the gate");

      double.platform.api.emit(APIEvent.SHUTDOWN);

      await settlePastMqttEnd();

      assert.equal(root.phase, "rebooting", "the client's end holds the terminal phase back");
      assert.equal(root.reboot.isRebootOnTime, false, "with the gate already open");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "so a warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 1, "and so does an error");
    } finally {

      resolve();

      await stop();
    }
  });

  /* The control for the held shutdown above: with nothing holding it, the end has finished once settlePastMqttEnd resolves, so the held row's reads measure its hold.
   * The settle starts ahead of the event, in the same turn, so its turns count from the moment Homebridge asks for the stop: a listener that waited a turn before
   * beginning the end would leave it unfinished when the settle resolves, a delay that a settle started after the event would absorb.
   */
  test("a shutdown in the middle of a reboot, nothing holding the MQTT end, finishes the end within the turns an unheld end takes", async () => {

    const { connection, double, mqtt, stop } = await acceptReboot({ mqtt: {} });

    try {

      connection.isRebooting = true;

      const past = settlePastMqttEnd();

      double.platform.api.emit(APIEvent.SHUTDOWN);

      await past;

      assert.equal(mqtt.signal.aborted, true, "the client's end has finished");
    } finally {

      await stop();
    }
  });

  test("a shutdown in the middle of a reboot shows a warn, hides an error and meets no bound", async () => {

    const { clientLog, clock, connection, logEntries, root, stop } = await acceptReboot();

    try {

      connection.isRebooting = true;

      await stop();

      assert.equal(root.phase, "shuttingDown", "the shutdown ran");
      assert.equal(root.reboot.isRebootOnTime, false, "and opened the gate");

      sayBoth(clientLog);

      assert.equal(logCount(logEntries, "warn", LIBRARY_WARN), 1, "a warn shows");
      assert.equal(logCount(logEntries, "error", LIBRARY_ERROR), 0, "and an error stays hidden in the terminal phase");

      clock.advance(REBOOT_EXPECTED_RETURN_MS);

      assert.equal(logCount(logEntries, "warn", OVERDUE_LINE), 0, "no bound survived the shutdown");
    } finally {

      await stop();
    }
  });
});

describe("stopping the controller", () => {

  // A client whose disposals a row can count, as many as the sequence runs.
  function countDisposals(root: ProtectNvr): () => number {

    const dispose = root.client[Symbol.asyncDispose].bind(root.client);

    let disposals = 0;

    root.client[Symbol.asyncDispose] = async (): Promise<void> => {

      disposals++;

      await dispose();
    };

    return (): number => disposals;
  }

  /* The held end is the window a second caller can arrive in, because a controller with no MQTT client runs the whole sequence in its caller's own turn. Homebridge's own
   * shutdown is the caller that always arrives later, after the stop has finished.
   */
  test("a second shutdown during a held MQTT end runs the sequence once, and a later Homebridge shutdown repeats nothing", async () => {

    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
    const { double, mqtt, root, stop } = await logIn({ mqtt: { holdEnd: promise } });
    const availabilityTopic = makeNvrConfig().mac + "/availability";
    const disposals = countDisposals(root);

    try {

      const first = root.shutdown();
      const second = root.shutdown();

      await settlePastMqttEnd();

      assert.equal(root.phase, "running", "the held end holds the terminal phase back");
      assert.equal(root.signal.aborted, false, "and the signal with it");
      assert.equal(root.isAvailable, true, "so the controller still answers");
      assert.equal(mqtt.signal.aborted, false, "and the client's end has not finished");

      resolve();

      await Promise.all([ first, second ]);

      assert.equal(root.phase, "shuttingDown");
      assert.equal(root.signal.aborted, true);
      assert.deepEqual(mqtt.publishedTo(availabilityTopic).at(-1), { payload: "offline", retain: true, topic: availabilityTopic },
        "the client's end stated the controller's offline word");
      assert.equal(disposals(), 1, "the sequence ran once");

      double.platform.api.emit(APIEvent.SHUTDOWN);

      await settle();

      assert.equal(disposals(), 1, "Homebridge's own shutdown repeats nothing");
    } finally {

      resolve();

      await stop();
    }
  });

  /* The control for the held stops in this suite: with nothing holding it, the end a stop begins has finished once settlePastMqttEnd resolves, so a held row's reads
   * measure its hold. The settle starts ahead of the stop, in the same turn, so its turns count from the moment the stop is asked for: a sequence that waited a turn
   * before beginning the end would leave it unfinished when the settle resolves, a delay that a settle started after the stop would absorb.
   */
  test("a stop with nothing holding its MQTT end finishes the end within the turns an unheld end takes", async () => {

    const { mqtt, root, stop } = await logIn({ mqtt: {} });

    try {

      const past = settlePastMqttEnd();
      const stopping = root.shutdown();

      await past;

      assert.equal(mqtt.signal.aborted, true, "the client's end has finished");

      await stopping;
    } finally {

      await stop();
    }
  });

  // A disposed client's connection goes on reading healthy, neither lost nor rebooting, so the signal is the one fact left telling an accessory its controller is gone.
  test("a stopped controller and its device read unavailable and unreachable while another controller's still answer", async () => {

    const stopped = await logIn({ cameras: [PORCH] });
    const other = await logIn({ cameras: [PORCH] });
    const camera = stopped.root.getDeviceById(PORCH.id);
    const otherCamera = other.root.getDeviceById(PORCH.id);

    try {

      assert.ok(camera && otherCamera, "each root adopted the camera");
      assert.equal(stopped.root.isAvailable, true, "a controller whose signal holds is available");
      assert.equal(camera.isReachable, true, "and its camera is reachable");

      await stopped.root.shutdown();

      assert.equal(stopped.connection.isHealthy, true, "the connection levers have not moved");
      assert.equal(stopped.root.isAvailable, false, "a controller whose signal has aborted is unavailable");
      assert.equal(camera.isAvailable, false, "and so is its camera");
      assert.equal(camera.isReachable, false, "and its camera is unreachable");
      assert.equal(other.root.signal.aborted, false, "the other controller's signal holds");
      assert.equal(other.root.isAvailable, true, "so it stays available");
      assert.equal(otherCamera.isReachable, true, "and its camera stays reachable");
    } finally {

      await stopped.stop();
      await other.stop();
    }
  });

  /* A controller up past the stability window has its sweep armed and due the moment it reaches running, on a macrotask the held end gives it. Only the clear ahead of
   * the end keeps it out, because the transition's own clear waits behind the same hold, and only the race between a yield and a one-millisecond timer would hide its
   * loss on a real clock. The reads inside the hold come once the turns an end nothing holds takes to finish have passed, so they read what the hold keeps back.
   */
  test("a long-up controller stopped with an orphan, its end held and the clock advanced, fires no sweep and removes nothing", async () => {

    const clock = new TestClock(TEST_CLOCK_EPOCH);
    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: 1, version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
    // The factory is built with no clock, so the double's end grace runs on the system clock and the advance inside the hold, which the sweep's window needs, never
    // expires the held end.
    const factory = new TestMqttClientFactory({ holdEnd: promise });
    const { controller, logEntries, nvr: double } = makeTestNvr({ clock, mqttFactory: factory.create, store });
    const orphan = makeTestAccessory("Orphan", "AABBCCFFFFFF");

    orphan.context = { mac: "AABBCCFFFFFF", nvr: nvrConfig.mac };
    restoreAccessories(double, [orphan]);

    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, { ...double.config, mqttUrl: "mqtt://127.0.0.1:1" },
      async (): Promise<ProtectClient> => makeConnectedClient({ nvrConfig, store }));
    // A sweep that finds the orphan opens by saying it is delaying the removal, so that line, ahead of any removal, is what shows the sweep ran.
    const swept = (): boolean => logEntries.some(({ message }) => [ "Delaying", "Removing" ].some((word) => message.includes(word)));

    try {

      await root.login();

      assert.ok(expectAt(factory.createCalls, 0, "the root's MQTT client").client, "the root built its client through the factory, whose double holds the end");
      assert.equal(root.removals.removalStable, true, "the controller is past the window, so its sweep is armed and due");

      const stopping = root.shutdown();

      clock.advance(PROTECT_NVR_REMOVAL_STABILITY_WINDOW);

      assert.ok(factory.holdReached, "the stop's end reached its hold");

      await settlePastMqttEnd();

      assert.equal(root.signal.aborted, false, "the end still holds");
      assert.equal(swept(), false, "the sweep did not run inside the hold");
      assert.ok(double.platform.accessories.includes(orphan), "and the orphan stays");

      resolve();

      await stopping;

      clock.advance(PROTECT_NVR_REMOVAL_STABILITY_WINDOW);

      await settle();

      assert.equal(swept(), false, "nor after the stop");
      assert.ok(double.platform.accessories.includes(orphan), "and the orphan still stays");
    } finally {

      resolve();
      shutdown();
      controller.abort();

      await settle();
    }
  });
});

describe("the controller root's availability verdict", () => {

  // The root reads the library's conclusions about the connection, never its health, and its shared removal tail is what lets go of an accessory's claim. Each is the
  // real root over the double's platform, its connection levers moved directly.
  test("the verdict reads the connection's loss and reboot facts, never its health, and the removal tail releases a claim", async () => {

    const nvrConfig: ProtectNvrConfig = { ...makeNvrConfig(), firmwareVersion: "4.3.6", upSince: TEST_CLOCK_EPOCH, version: "7.3.70" };
    const store = new TestStateStore(makeProtectState({ nvr: nvrConfig }));
    const { controller, nvr: double } = makeTestNvr({ store });
    const client = makeConnectedClient({ nvrConfig, store });
    const { platform, shutdown } = makeRootPlatform(double);
    const root = new ProtectNvr(platform, double.config, async (): Promise<ProtectClient> => client);
    const connection = client.connection as unknown as TestConnection;

    try {

      await root.login();
      await settle();

      assert.equal(root.isAvailable, true, "a connected controller is available");

      connection.isHealthy = false;

      assert.equal(root.isAvailable, true, "a degraded connection that has concluded nothing leaves it available");

      connection.isLost = true;

      assert.equal(root.isAvailable, false, "a concluded loss does not");

      connection.isLost = false;
      connection.isRebooting = true;

      assert.equal(root.isAvailable, false, "and neither does a reboot");

      connection.isRebooting = false;
      connection.isHealthy = true;

      const accessory = makeTestAccessory("Test Camera", "74ACB9000001");

      accessory.context = { mac: "74ACB9000001", nvr: nvrConfig.mac };
      restoreAccessories(double, [accessory]);
      double.platform.claimAccessory(accessory, root);

      root.removeAccessoryFromHomeKit(accessory);

      assert.equal(double.platform.claims.has(accessory.UUID), false, "the shared removal tail released the claim");
    } finally {

      shutdown();
      controller.abort();

      await settle();
    }
  });
});
