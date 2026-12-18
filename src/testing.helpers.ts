/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * testing.helpers.ts: The cross-cutting test helpers shared across every unit test in homebridge-unifi-protect.
 *
 * Every accessory, service and characteristic a suite touches is the real thing. This file loads the Homebridge runtime once, through HBPU's Homebridge double, so an
 * accessory is Homebridge's own PlatformAccessory over the hap-nodejs copy Homebridge loads, its services and characteristics are HAP's own, and the API the
 * controller double hands production is HBPU's TestHomebridgeApi, which runs Homebridge's bridge bookkeeping and records the calls Homebridge accepted, with
 * makeTestApi the builder of every such API double, each checked after every test for a warning Homebridge's server logged that the test left untaken. A suite's
 * assertion about HomeKit state therefore reads what production would leave there, and the harness restates no part of HAP or Homebridge to get it. The accessory
 * builder derives every identity through HAP's own UUID generator, the way production derives each accessory's UUID, and the read helpers below give suites the
 * views HAP keeps no log of: the values production wrote to one characteristic, the controller configurations and removals an accessory saw, and the options a camera
 * controller was built with. Beside them, labeledLines renders a captured log as one list across every level, for an assertion that reads levels and order together.
 *
 * Alongside them this file holds the rest of the harness's cross-cutting core: TestStateStore, the facade over unifi-protect's real state store, with makeProtectState
 * to seed it; and the streaming and timeshift stubs every device family that constructs a real camera host shares: the streaming delegate with its controller
 * stand-in and its factory, which satisfies the platform's dependency-inversion contract so a REAL device can be constructed with no FFmpeg, and the timeshift buffer
 * and supervisor doubles.
 *
 * The per-subsystem helpers live beside the code they serve, each importing this file: devices/testing.helpers.ts owns the config builders, the projection doubles,
 * and TestBaseDevice; media/testing.helpers.ts owns TestCameraHost and the fragment and livestream doubles; nvr/testing.helpers.ts owns the NVR and platform doubles
 * and the makeTestNvr composition root. State needs no restating either: TestStateStore runs unifi-protect's own store (src/state/store.ts).
 *
 * Co-located with production code under src/ so the type-check pass covers this file alongside everything else, while tsconfig.build.json excludes every *.helpers.ts,
 * *.fixtures.ts, and *.test.ts from the emitted dist/, so none of the rig reaches the published package.
 */
import { AudioRecordingCodecType, AudioRecordingSamplerate, ChangeReason, H264Level, H264Profile, MediaContainerType, SRTPCryptoSuites,
  VideoCodecType, onAbort } from "homebridge-plugin-utils";
import type { CameraController, CameraControllerOptions, CharacteristicValue, Controller, ControllerServiceMap, HAP, Resolution, WithUUID } from "homebridge";
import type { CameraControllerCapabilitiesOptions, CameraKeyframe, CameraLiveView, CameraProblem, CameraRecordingEnd, CameraRecordingStart, CameraRecordingTierIds,
  CameraSnapshotRefusal, CameraSnapshotRequest, CameraSourceState, CameraTierUse, CameraVideoTierOptions, OperatingModeChange, TalkbackSink, Talker, TierDemandReason,
  TierStream, TierStreamStatistics } from "@homebridge/hap-nodejs";
import type { ControllerIdentity, SnapshotLivestream, StreamingDelegate, StreamingDelegateFactory } from "./media/stream-delegate.ts";
import type { DeepPartial, DeviceSelectors, ProtectCameraConfig, ProtectChimeConfig, ProtectFobConfig, ProtectLightConfig, ProtectNvrBootstrap, ProtectNvrConfig,
  ProtectNvrLiveviewConfig, ProtectRelayConfig, ProtectRingtoneConfig, ProtectSensorConfig, ProtectState, ProtectStateRecord, ProtectViewerConfig, StateModelKey,
  StateStore } from "unifi-protect";
import type { ProtectAccessory, ProtectAccessoryContext } from "./types.ts";
import type { TestHomebridgeApi, TestLogEntry, TestPlatformAccessory } from "homebridge-plugin-utils/testing";
import { formatLogEntry, loadHomebridge, watchServerWarnings } from "homebridge-plugin-utils/testing";
import type { AdvertisedStreams } from "./devices/cameras/camera.ts";
import type { ChannelProfile } from "./media/resolution.ts";
import { EventEmitter } from "node:events";
import type { Nullable } from "homebridge-plugin-utils";
import type { ProtectCameraHost } from "./media/camera-host.ts";
import type { SnapshotSource } from "./media/timeshift.ts";
import { carriesTierStack } from "./media/stream-tier-policy.ts";
import { controllerIdentityOf } from "./media/stream-delegate.ts";
import { createStateStore } from "unifi-protect";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

/* The local run. Where HBUP_TEST_HAP_NODEJS names a built HAP-NodeJS checkout, every load of HAP-NodeJS resolves to that checkout, Homebridge's own among them, and the
 * suites run against a HAP-NodeJS that carries the multi-tier camera stack in place of the released one this repository installs. The resolve hook is registered here,
 * ahead of the runtime's load below, which is the first load of HAP-NodeJS in a test process, since every other module reaches HAP-NodeJS for its types alone. CI
 * never sets the variable.
 */
const LOCAL_HAP_NODEJS = process.env["HBUP_TEST_HAP_NODEJS"];
const HAP_NODEJS = "@homebridge/hap-nodejs";

if(LOCAL_HAP_NODEJS) {

  registerHooks({

    resolve: (specifier, context, nextResolve) => {

      if((specifier !== HAP_NODEJS) && !specifier.startsWith(HAP_NODEJS + "/")) {

        return nextResolve(specifier, context);
      }

      return { shortCircuit: true, url: pathToFileURL(join(LOCAL_HAP_NODEJS, specifier.slice(HAP_NODEJS.length) || "dist/index.js")).href };
    }
  });
}

/**
 * The Homebridge runtime every suite runs on: the hap-nodejs copy and the PlatformAccessory class Homebridge loads from this repository's tree, resolved once for the
 * whole process. The NVR and media helpers build their API doubles over this same runtime, so every accessory a suite meets shares one HAP.
 */
export const runtime = await loadHomebridge(import.meta.url);

// The local run's HAP-NodeJS carries the multi-tier camera stack, which is the point of naming it, and a run whose copy does not ends here: a row that needs the real
// stack skips wherever the stack is absent, and the check keeps that skip from reading as coverage.
if(LOCAL_HAP_NODEJS && !carriesTierStack(runtime.hap)) {

  throw new Error("The HAP-NodeJS checkout at " + LOCAL_HAP_NODEJS + " does not carry the multi-tier camera stack.");
}

/**
 * The reason a row that needs HAP-NodeJS's real multi-tier camera stack skips, or `false` where the HAP-NodeJS every suite loads carries it, as the local run's does.
 */
export const REAL_TIER_STACK_SKIP: false | string = carriesTierStack(runtime.hap) ? false :
  "This row needs a HAP-NodeJS that carries the multi-tier camera stack, which the local run loads.";

/**
 * The builder of every Homebridge API double the suites build, each over the runtime above and checked after every test for a warning or an error Homebridge's server
 * logged that the test left untaken. This module evaluates once per process, before any suite creates its tests, so the builder's one after-each hook sits at the root
 * of each file's test tree and checks every double built through it after each test's own cleanups. A warning fails the test it is checked after: one a `before` hook
 * draws, or one a timer logs once its test has ended, lands on the next test, among the edges HBPU's watchServerWarnings documents. A second builder in a file would
 * lose its check in any test whose first check failed, so every double comes from this one.
 */
export const makeTestApi = watchServerWarnings(runtime);

/**
 * The runtime's HAP namespace, the one production reaches as `api.hap`.
 */
export const hap = runtime.hap;

/**
 * HAP's own Characteristic and Service classes, the namespaces a suite names a kind by (`Characteristic.On`, `Service.Switch`), each exported as a value and, below,
 * as the instance type, the way the class itself serves as both.
 */
export const { Characteristic, Service } = hap;

export type Characteristic = InstanceType<typeof hap.Characteristic>;

export type Service = InstanceType<typeof hap.Service>;

/**
 * A characteristic kind as a suite names one, such as `Characteristic.On`: a class HAP's service methods take where they build or write a characteristic
 * (`getCharacteristic`, `updateCharacteristic`) and where they test for one (`testCharacteristic`), which type the class in each of those roles.
 */
export type CharacteristicKind = WithUUID<new () => Characteristic> & WithUUID<typeof Characteristic>;

/**
 * The accessory every harness builder hands back: Homebridge's own PlatformAccessory over the runtime's HAP, carrying the plugin's typed context, made through an API
 * double so it records every value change and characteristic warning HAP raises on it.
 */
export type TestProtectAccessory = TestPlatformAccessory<ProtectAccessoryContext>;

// The API double whose accessory class builds every accessory makeTestAccessory hands back. An accessory made here is placed on another API's bridge by that API's
// own restore or registration, because each API double runs on the one runtime above and accepts any accessory of its PlatformAccessory class.
const constructionApi = makeTestApi();

// The counter behind each default accessory identity, so accessories built without a seed, same-named or not, never share a UUID: Homebridge skips a registration
// whose UUID it already holds, which would leave a later accessory off the bridge in silence.
let accessorySeeds = 0;

// The next default seed, unique within the process.
function nextSeed(): string {

  accessorySeeds++;

  return "homebridge-unifi-protect.test-accessory." + accessorySeeds.toString();
}

/**
 * The UUID an accessory seeded by `seed` carries, derived through HAP's own generator exactly as production derives each accessory's UUID, so a suite seeds a device's
 * accessory by the same identity production composes for it: the MAC, the MAC plus a suffix, or the controller's MAC plus an owner's suffix.
 *
 * @param seed - The identity the accessory's UUID derives from.
 *
 * @returns The UUID HAP generates for that seed.
 */
export function accessoryUuid(seed: string): string {

  return hap.uuid.generate(seed);
}

/**
 * Build an accessory through the construction API: Homebridge's own PlatformAccessory, born off the bridge as every new accessory is, with the AccessoryInformation
 * service HAP gives it at construction and its Name set to the display name.
 *
 * @param displayName - The accessory's display name. Defaults to "Test Accessory".
 * @param seed        - The identity its UUID derives from through {@link accessoryUuid}. Defaults to a seed unique within the process, so accessories a row builds
 *                      without one never collide.
 *
 * @returns A fresh accessory, typed with the plugin's context.
 */
export function makeTestAccessory(displayName = "Test Accessory", seed = nextSeed()): TestProtectAccessory {

  return new constructionApi.platformAccessory<ProtectAccessoryContext>(displayName, accessoryUuid(seed));
}

// The new values of the changes one characteristic raised for one reason, in the order HAP raised them. The reasons are HBPU's runtime mirror of HAP's own enum, the
// values HAP stamps on each change its event notifications and its update path raise.
function changeValues(accessory: TestPlatformAccessory, characteristic: Characteristic, reason: ChangeReason): Nullable<CharacteristicValue>[] {

  return accessory.changes.filter((change) => (change.characteristic === characteristic) && (change.reason === reason)).map((change) => change.newValue);
}

/**
 * The values production wrote to one characteristic through HAP's update path (`updateValue` and `updateCharacteristic`), in the order it wrote them. HAP raises a
 * change for every such write, a write of an unchanged value included, so a row proving production did NOT rewrite a value reads this rather than the final value.
 * HomeKit's own writes and reads and the event notifications the characteristic sent carry other reasons and stay out, as does any write to another instance of
 * the same kind elsewhere on the accessory.
 *
 * @param accessory      - The accessory whose recorded changes to read.
 * @param characteristic - The characteristic instance whose writes to select.
 *
 * @returns The new value of each update the characteristic raised.
 */
export function writesTo(accessory: TestPlatformAccessory, characteristic: Characteristic): Nullable<CharacteristicValue>[] {

  return changeValues(accessory, characteristic, ChangeReason.UPDATE);
}

/**
 * The event notifications one characteristic sent HomeKit through HAP's `sendEventNotification`, in the order it sent them. HAP stores each notified value as the
 * characteristic's value and raises a change for it, so a row reads what HomeKit was told from this rather than from the final value, and a notification on another
 * instance of the same kind elsewhere on the accessory stays out.
 *
 * @param accessory      - The accessory whose recorded changes to read.
 * @param characteristic - The characteristic instance whose notifications to select.
 *
 * @returns The value of each notification the characteristic sent.
 */
export function eventsFrom(accessory: TestPlatformAccessory, characteristic: Characteristic): Nullable<CharacteristicValue>[] {

  return changeValues(accessory, characteristic, ChangeReason.EVENT);
}

/**
 * Render every captured line led by the level it was said at, in the order the lines were said. HBPU's linesAt answers one level's lines, which is what most
 * assertions want; this answers a whole run as one list, for an assertion that spans levels and reads the order they came in.
 *
 * @param entries - The captured entries to render, a capturing log's whole list or a slice of it.
 *
 * @returns Each line as its level, a colon, and the line as the user reads it.
 */
export function labeledLines(entries: readonly TestLogEntry[]): string[] {

  return entries.map((entry) => entry.level + ": " + formatLogEntry(entry));
}

/**
 * One entry of an accessory's controller log: a controller a streaming-delegate stub handed production, configured onto the accessory or removed from it, numbered by
 * its place in the log.
 */
export interface ControllerEvent {

  readonly controller: unknown;
  readonly kind: "configure" | "remove";
  readonly seq: number;
}

// The controller log of every accessory a stand-in controller was configured onto, keyed weakly so an accessory a suite lets go of leaves no entry behind.
const controllerLogs = new WeakMap<ProtectAccessory, ControllerEvent[]>();

// The live controller log of one accessory, created empty on first reach.
function controllerLog(accessory: ProtectAccessory): ControllerEvent[] {

  let log = controllerLogs.get(accessory);

  if(!log) {

    log = [];
    controllerLogs.set(accessory, log);
  }

  return log;
}

/**
 * The ordered log of every configuration and removal of a streaming-delegate stub's controller on an accessory, in the order HAP ran them. HAP runs the controller's
 * own hooks from inside `configureController` and `removeController`, and only for a removal of the controller it holds, so the log records what HAP did rather than
 * what production asked of it.
 *
 * @param accessory - The accessory whose controller log to read.
 *
 * @returns The live log, so a reference taken before the events it will hold still reads them.
 */
export function controllerEvents(accessory: ProtectAccessory): readonly ControllerEvent[] {

  return controllerLog(accessory);
}

// HAP's camera controller option fields, which its declaration marks private and its own methods read at runtime: what the controller was constructed with. A
// HAP-NodeJS that carries the multi-tier camera stack keeps the streaming delegate of a camera without it in the object under `legacy`, the field it names it with, and
// a released one keeps it at the top.
interface CameraControllerFields {

  readonly delegate?: CameraControllerOptions["delegate"];
  readonly legacy?: { readonly delegate: CameraControllerOptions["delegate"] };
  readonly recording?: CameraControllerOptions["recording"];
  readonly sensorOptions?: CameraControllerOptions["sensors"];
}

/**
 * The options a real camera controller was built with, read from the fields HAP keeps them in, which its declaration marks private, so one harness function reads
 * them rather than each suite reaching into HAP, the way HBPU's handler accessors read HAP's handler fields. HAP clears the recording and sensor options once the
 * controller initializes its services, so a row reads them before the controller is configured onto an accessory.
 *
 * @param controller - The camera controller to read.
 *
 * @returns The streaming delegate, the recording arm and the sensor links the controller was constructed with.
 */
export function cameraControllerOptions(controller: CameraController): Pick<CameraControllerOptions, "delegate" | "recording" | "sensors"> {

  const fields = controller as unknown as CameraControllerFields;

  return { delegate: fields.delegate ?? fields.legacy?.delegate, recording: fields.recording, sensors: fields.sensorOptions };
}

// The recording of one sensor a camera controller on the multi-tier camera stack settles from its options as it is constructed, in the field its declaration marks
// private: each recorded tier's prebuffer by its identifier, 0 for a tier on demand, the served tier and the recorded tiers in the order the recording events name them.
export interface SettledTierRecording {

  readonly prebuffers: ReadonlyMap<number, number>;
  readonly served: number;
  readonly tierIds: CameraRecordingTierIds;
}

/**
 * The recording of the camera's one video sensor a real camera controller on the multi-tier camera stack settled from its options, read from the field HAP-NodeJS
 * keeps each recorded sensor in for the controller's life, which its declaration marks private, as cameraControllerOptions reads a controller's options. The served
 * tier among it is the one HAP-NodeJS serves a hub's recording from, which it settles for itself and exports nowhere.
 *
 * @param controller - The camera controller to read.
 *
 * @returns The settled recording of the camera's sensor, or `undefined` for a controller that records nothing.
 */
export function settledTierRecording(controller: CameraController): SettledTierRecording | undefined {

  return (controller as unknown as { readonly bufferRecording?: { readonly sensors: readonly SettledTierRecording[] } }).bufferRecording?.sensors[0];
}

/* A thin facade over unifi-protect's real state store. This double owns no observe, queue, dedup, or reduction mechanics of its own: it constructs the genuine
 * StateStore through createStateStore - the package's one documented value-export, published for exactly this harness use - and delegates its reads to it, so the engine
 * a test drives is the library's own and cannot drift from a contract restated here. Dispatch is package-internal except through that factory, so reaching it from a
 * harness is the sanctioned path rather than a way around the export law.
 *
 * The ergonomic write helpers stay, re-expressed as event synthesizers: each resolves its record, then dispatches the TypedEvent the controller would have sent, so a
 * test still writes in per-slice terms while the reducer decides what actually changed. Two semantics therefore come from the real engine rather than from this file.
 * A write that changes nothing by value leaves the state reference untouched, so it notifies no observer at all. A patch carrying a nested object deep-merges into that
 * subtree rather than replacing it, so keys the patch omits keep their stored values.
 *
 * observerCount wraps the generator protocol rather than reading a registration set: the wrapper repeats the real store's pre-registration abort check, then counts one
 * live iteration per instance. The async-generator protocol runs a generator's finally exactly once on every exit path - abort, break, or return() - so a bare counter is
 * exact and needs no identity set behind it.
 */
export class TestStateStore {

  private observers = 0;
  private readonly store: StateStore;

  public constructor(initialState: ProtectState) {

    this.store = createStateStore({ initialState, refresh: disabledRefresh, refreshIntervalMs: false });
  }

  // The number of live observe iterations. Nonzero after a minimal camera construction settles (the base observers plus the camera's own); zero after cleanup.
  public get observerCount(): number {

    return this.observers;
  }

  // The current state - the same synchronous read surface production code calls as client.state.snapshot().
  public snapshot(): ProtectState {

    return this.store.snapshot();
  }

  // The device-collection selector catalog - the same read surface production code reaches as client.state.selectors, the real store's own catalog.
  public get selectors(): DeviceSelectors {

    return this.store.selectors;
  }

  // Patch a camera record, exactly as the controller's realtime update packet would.
  public pushCameraPatch(id: string, patch: Partial<ProtectCameraConfig>): void {

    this.requirePresent({ id, label: "camera", record: this.snapshot().cameras.get(id) });
    this.patchRecord("camera", id, patch);
  }

  // Push a partial featureFlags patch. A one-level patch is all this needs: the reducer merges key-wise into the stored featureFlags, so every flag the test did not name
  // keeps its value. This is the shared composing helper the doorbell promotion and package-capability flip tests use.
  public pushCameraFeatureFlags(id: string, flags: Partial<ProtectCameraConfig["featureFlags"]>): void {

    this.requirePresent({ id, label: "camera", record: this.snapshot().cameras.get(id) });
    this.patchRecord("camera", id, { featureFlags: flags });
  }

  // Push the controller's drain frame for a camera: every top-level boolean in its featureFlags reads false, with the lists left as they stand, as the controller
  // delivers the block on a deep re-adopt before the real values follow. The frame derives from the camera's own record, so it covers every flag the record carries.
  public pushCameraFeatureFlagsDrain(id: string): void {

    const record = this.requirePresent({ id, label: "camera", record: this.snapshot().cameras.get(id) });
    const drain = Object.fromEntries(Object.entries(record.featureFlags).filter((entry) => typeof entry[1] === "boolean").map((entry) => [ entry[0], false ]));

    this.patchRecord("camera", id, { featureFlags: drain });
  }

  // Push the paired Access reader's supportUnlock capability live. accessDeviceMetadata is OPTIONAL - a camera with no paired reader carries none - and the reducer
  // replaces an absent subtree wholesale while merging a present one key-wise, so this single patch shape serves both the first appearance and a later flip.
  public pushCameraSupportUnlock(id: string, supportUnlock: boolean): void {

    this.requirePresent({ id, label: "camera", record: this.snapshot().cameras.get(id) });
    this.patchRecord("camera", id, { accessDeviceMetadata: { featureFlags: { supportUnlock } } });
  }

  // Patch a light record - the slice the light's brightness and status-indicator reactions read.
  public pushLightPatch(id: string, patch: Partial<ProtectLightConfig>): void {

    this.requirePresent({ id, label: "light", record: this.snapshot().lights.get(id) });
    this.patchRecord("light", id, patch);
  }

  // Push a partial lightDeviceSettings patch. The light's ledLevel and isIndicatorEnabled selectors both read into that one nested object, so a test moves exactly one of
  // them and the reducer's key-wise merge leaves the sibling - and therefore the sibling's observer - alone.
  public pushLightDeviceSettings(id: string, settings: Partial<ProtectLightConfig["lightDeviceSettings"]>): void {

    this.requirePresent({ id, label: "light", record: this.snapshot().lights.get(id) });
    this.patchRecord("light", id, { lightDeviceSettings: settings });
  }

  // Patch a sensor record - the carrier the base device-info observers and the whole sensor family run on.
  public pushSensorPatch(id: string, patch: Partial<ProtectSensorConfig>): void {

    this.requirePresent({ id, label: "sensor", record: this.snapshot().sensors.get(id) });
    this.patchRecord("sensor", id, patch);
  }

  // Patch a relay record. A patch carrying a fresh outputs array wakes the outputs observer, while a ledSettings-only patch leaves the outputs array untouched so that
  // observer stays parked - the reducer's copy-on-write replacing only the subtree it actually changed.
  public pushRelayPatch(id: string, patch: Partial<ProtectRelayConfig>): void {

    this.requirePresent({ id, label: "relay", record: this.snapshot().relays.get(id) });
    this.patchRecord("relay", id, patch);
  }

  // Push a fresh outputs array for a relay, composing each simplified { id, name?, state } into the full output record shape makeRelayConfig builds. This is the
  // broadcast a real per-output state change delivers, so a test can move output state without hand-building the wire record. The lone cast is confined here, exactly as
  // makeRelayConfig confines its own, since the simplified output is not the full wire shape.
  public pushRelayOutputs(id: string, outputs: { id: number; name?: Nullable<string>; state: "off" | "on" }[]): void {

    this.pushRelayPatch(id, { outputs: outputs.map((output) => ({ id: output.id, name: output.name ?? null, state: output.state })) as ProtectRelayConfig["outputs"] });
  }

  // Patch a fob record - the slice the battery and identity observers read.
  public pushFobPatch(id: string, patch: Partial<ProtectFobConfig>): void {

    this.requirePresent({ id, label: "fob", record: this.snapshot().fobs.get(id) });
    this.patchRecord("fob", id, patch);
  }

  // Push a fresh battery status for a fob. The reducer merges into the stored wirelessConnectionState, so the LoRa link state around the battery survives and exactly the
  // fob's battery observers wake, each deduped on its own primitive.
  public pushFobBattery(id: string, batteryStatus: { isLow: boolean; percentage: Nullable<number> }): void {

    this.requirePresent({ id, label: "fob", record: this.snapshot().fobs.get(id) });
    this.patchRecord("fob", id, { wirelessConnectionState: { batteryStatus } });
  }

  // Patch a chime record - the slice the doorbell's chime-volume reduction reads.
  public pushChimePatch(id: string, patch: Partial<ProtectChimeConfig>): void {

    this.requirePresent({ id, label: "chime", record: this.snapshot().chimes.get(id) });
    this.patchRecord("chime", id, patch);
  }

  // Patch a viewer record - how the suite drives the observer-driven active-liveview reflection, since the projection double records rather than folds.
  public pushViewerPatch(id: string, patch: Partial<ProtectViewerConfig>): void {

    this.requirePresent({ id, label: "viewer", record: this.snapshot().viewers.get(id) });
    this.patchRecord("viewer", id, patch);
  }

  // Patch the NVR record - the one slice that is a single nullable record rather than a map, so it carries no id. When a test moves systemInfo it passes a FRESH
  // systemInfo object, so the nvr-systeminfo owner's narrow reaction wakes and its re-read returns the new value.
  public pushNvrPatch(patch: Partial<ProtectNvrConfig>): void {

    this.requirePresent({ label: "nvr", record: this.snapshot().nvr ?? undefined });
    this.patchRecord("nvr", "", patch);
  }

  // Replace the controller's ringtone library. Ringtones are reduced BOOTSTRAP-ONLY - the controller broadcasts no ringtone realtime packet - so a bootstrap is the only
  // event that can write this slice at all.
  public pushRingtones(ringtones: ProtectRingtoneConfig[]): void {

    this.store.dispatch({ data: this.bootstrapReplacing({ ringtones }), kind: "bootstrapLoaded" });
  }

  // Replace the controller's saved liveviews. This goes through the same bootstrap as the ringtone library, for a different reason: replacing a whole collection is ONE
  // atomic transition, and a bootstrap reconciles every slice in a single dispatch, so one push wakes the collection's observer exactly once. Per-id events would reduce
  // the same end state through one dispatch per added and removed record, waking that observer once per record.
  public pushLiveviews(liveviews: ProtectNvrLiveviewConfig[]): void {

    this.store.dispatch({ data: this.bootstrapReplacing({ liveviews }), kind: "bootstrapLoaded" });
  }

  // Remove a camera record outright. Presence-free by design, mirroring the reducer's own tolerance for a removal naming an id it does not hold. The fixture for
  // absence-tolerance tests - a projection's config getter throws once its record is gone, and predicates that must survive that are exercised against exactly this.
  public removeCameraRecord(id: string): void {

    this.store.dispatch({ id, kind: "deviceRemoved", modelKey: "camera" });
  }

  // Add a camera record outright, exactly as the controller's realtime add packet would - the counterpart to removeCameraRecord, so a test can model a record that
  // vanishes and returns within the removal grace and assert what the camera's observers do across the gap.
  public addCameraRecord(config: ProtectCameraConfig): void {

    this.store.dispatch({ data: config, id: config.id, kind: "deviceAdded", modelKey: "camera" });
  }

  // Remove a sensor record outright. Presence-free by design, mirroring the reducer's own tolerance for a removal naming an id it does not hold. The fixture for
  // absence-tolerance tests - a projection's config getter throws once its record is gone, and predicates that must survive that are exercised against exactly this.
  public removeSensorRecord(id: string): void {

    this.store.dispatch({ id, kind: "deviceRemoved", modelKey: "sensor" });
  }

  // Add a sensor record outright, exactly as the controller's realtime add packet would - the counterpart to removeSensorRecord, so a test can model a record that
  // vanishes and returns within the removal grace and assert what the sensor carrier's observers do across the gap.
  public addSensorRecord(config: ProtectSensorConfig): void {

    this.store.dispatch({ data: config, id: config.id, kind: "deviceAdded", modelKey: "sensor" });
  }

  /* Observe a selector over the state. The real store owns the semantics - lazy registration when iteration begins, a baseline seeded at that moment, an unbounded
   * in-order queue, drain-then-close on abort, and deregistration on every exit path - and this wrapper adds only the count. It repeats the store's own already-aborted
   * check first so the count never moves for an iteration the store declines to register, which keeps observerCount equal to real registration rather than merely
   * netting to zero.
   */
  public async *observe<T>(selector: (state: ProtectState) => T, opts: { signal?: AbortSignal } = {}): AsyncGenerator<T> {

    if(opts.signal?.aborted) {

      return;
    }

    this.observers++;

    try {

      yield* this.store.observe(selector, opts);
    } finally {

      this.observers--;
    }
  }

  /* Build the bootstrap that carries one replaced collection and changes nothing else - the write path for both whole-collection helpers. Every modeled collection is
   * rebuilt from the current snapshot, one line per slice with no selectivity, and nvr and authUserId are carried across verbatim, so applyBootstrap's reconciliation is
   * the identity on every slice the caller did not replace: reconcileMap re-keys each collection against its own records, finds no addition, removal, or value change,
   * and returns the very map it was handed, records and all. The nvr line preserves an unchanged record by reference and carries a null through unchanged, and the
   * adoption normalization ahead of it reads the controller MAC off that same nvr, going inert when it is null.
   *
   * The single cast is what lets that work. ProtectNvrBootstrap describes the controller's full bootstrap document: it requires a non-nullable nvr, which the store
   * legitimately holds as null before a controller identity exists, plus the further fields it requires that ProtectState does not model and applyBootstrap never reads -
   * accessKey, lastUpdateId, the group and unmodeled-device collections among them. Fabricating them would be invention, and fabricating the nvr in particular would
   * silently overwrite the null slice these fixtures depend on, so the literal carries exactly the fields the reducer consumes and the cast confines the gap, in the same
   * wire-shape idiom the config builders use.
   */
  private bootstrapReplacing(replacements: { liveviews?: ProtectNvrLiveviewConfig[]; ringtones?: ProtectRingtoneConfig[] }): ProtectNvrBootstrap {

    const state = this.snapshot();

    return {

      authUserId: state.authUserId,
      cameras: [...state.cameras.values()],
      chimes: [...state.chimes.values()],
      fobs: [...state.fobs.values()],
      lights: [...state.lights.values()],
      liveviews: replacements.liveviews ?? [...state.liveviews.values()],
      nvr: state.nvr,
      relays: [...state.relays.values()],
      ringtones: replacements.ringtones ?? [...state.ringtones.values()],
      sensors: [...state.sensors.values()],
      users: [...state.users.values()],
      viewers: [...state.viewers.values()]
    } as unknown as ProtectNvrBootstrap;
  }

  /* Dispatch one device patch. Each per-slice helper above holds a precise Partial of its own record type, but a TypedEvent pairs a model key with a patch typed against
   * the whole record union and the two carry no typed correlation, so the widening lands here once rather than at every helper.
   */
  private patchRecord(modelKey: StateModelKey, id: string, patch: object): void {

    this.store.dispatch({ id, kind: "devicePatched", modelKey, patch: patch as DeepPartial<ProtectStateRecord> });
  }

  // The one presence guard behind every write helper. The reducer no-ops a patch naming an id it does not hold, which would let a mistargeted push silently do nothing;
  // throwing here keeps a test's own mistake loud. The nvr singleton carries no id, so its message names no record.
  private requirePresent<T>(options: { id?: string; label: string; record: T | undefined }): T {

    if(options.record === undefined) {

      throw new Error("The " + options.label + " record to patch is not present in the store double" + ((options.id === undefined) ? "." : ": " + options.id + "."));
    }

    return options.record;
  }
}

// The refresh callback the real store's options require. Constructing the double with refreshIntervalMs false disables the bootstrap-refresh failsafe outright, so the
// loop never starts, nothing here ever runs, and there is no timer or resource for a test to dispose. It throws rather than fabricating a bootstrap so that were the
// failsafe ever enabled by accident, the harness would fail loudly instead of quietly reducing an invented document.
async function disabledRefresh(): Promise<ProtectNvrBootstrap> {

  throw new Error("The store double disables the bootstrap refresh failsafe, so its refresh callback is never called.");
}

/**
 * Build a complete ProtectState for the store double, populated with whichever device-slice records the caller supplies and empty collections everywhere else.
 * Mirrors the real reduced state's shape (unifi-protect's reducer), so the real memoized selectors read it natively. Every slice keys its records by their own id,
 * exactly as the reducer does; the lone nvr slice is a single nullable record rather than a map. Omitting any option yields the empty starting value for that slice
 * (an empty Map, or null for nvr), so a bare makeProtectState() is the empty-everywhere baseline the observe and selector tests seed.
 *
 * @param options - cameras / chimes / fobs / lights / liveviews / relays / ringtones / sensors / viewers: the config records to key into the matching map slice, each
 *                  keyed by its own id; nvr: the single controller config record set on the nvr slice (defaults to null). The users slice is intentionally not exposed:
 *                  no test seeds it (it is not surfaced in HomeKit), so it stays the empty Map the reducer starts from.
 *
 * @returns a full ProtectState ready to seed a TestStateStore.
 */
export function makeProtectState(options: { cameras?: ProtectCameraConfig[]; chimes?: ProtectChimeConfig[]; fobs?: ProtectFobConfig[]; lights?: ProtectLightConfig[];
  liveviews?: ProtectNvrLiveviewConfig[]; nvr?: Nullable<ProtectNvrConfig>; relays?: ProtectRelayConfig[]; ringtones?: ProtectRingtoneConfig[];
  sensors?: ProtectSensorConfig[]; viewers?: ProtectViewerConfig[]; } = {}): ProtectState {

  return {

    authUserId: null,
    bootstrapId: 1,
    cameras: new Map((options.cameras ?? []).map((camera): [string, ProtectCameraConfig] => [ camera.id, camera ])),
    chimes: new Map((options.chimes ?? []).map((chime): [string, ProtectChimeConfig] => [ chime.id, chime ])),
    fobs: new Map((options.fobs ?? []).map((fob): [string, ProtectFobConfig] => [ fob.id, fob ])),
    lights: new Map((options.lights ?? []).map((light): [string, ProtectLightConfig] => [ light.id, light ])),
    liveviews: new Map((options.liveviews ?? []).map((liveview): [string, ProtectNvrLiveviewConfig] => [ liveview.id, liveview ])),
    nvr: options.nvr ?? null,
    relays: new Map((options.relays ?? []).map((relay): [string, ProtectRelayConfig] => [ relay.id, relay ])),
    ringtones: new Map((options.ringtones ?? []).map((ringtone): [string, ProtectRingtoneConfig] => [ ringtone.id, ringtone ])),
    sensors: new Map((options.sensors ?? []).map((sensor): [string, ProtectSensorConfig] => [ sensor.id, sensor ])),
    users: new Map(),
    viewers: new Map((options.viewers ?? []).map((viewer): [string, ProtectViewerConfig] => [ viewer.id, viewer ]))
  };
}

// The steerable recording face of a streaming-delegate double: the narrow HomeKit Secure Video slice the camera family reads off this.stream.hksv - whether a recording
// is open, whether it is actively transmitting, and the recording-off command the delegate teardown issues. Every recording-active command is recorded, so a test can
// assert both that a teardown disabled recording and that a connection-release deliberately did not.
export interface TestRecordingDelegate {

  isRecording: boolean;
  isTransmitting: boolean;
  updateRecordingActive: (isActive: boolean) => void;
  updateRecordingActiveCalls: boolean[];
}

// Build a recording-delegate double in a chosen recording state, defaulting to idle. A test installs it on a TestStreamingDelegate's hksv arrangement point through the
// harness's confined double-to-production cast, exactly as the factory installs the timeshift supervisor double.
export function makeRecordingDelegateDouble(state: { isRecording?: boolean; isTransmitting?: boolean } = {}): TestRecordingDelegate {

  const hksv: TestRecordingDelegate = {

    isRecording: state.isRecording ?? false,
    isTransmitting: state.isTransmitting ?? false,
    updateRecordingActive: (isActive: boolean): void => { hksv.updateRecordingActiveCalls.push(isActive); },
    updateRecordingActiveCalls: []
  };

  return hksv;
}

// The steerable buffer face of the timeshift-supervisor double: the members the session-source and snapshot paths read off the running buffer.
export interface TestTimeshiftBuffer {

  channelProfile: Nullable<ChannelProfile>;
  isStarted: boolean;
  livePreload: (minimumBytes: number, options?: { wholeWindow?: boolean }) => Nullable<Buffer>;
  snapshotSource: () => SnapshotSource;
}

// A steerable timeshift-supervisor double the streaming-delegate factory installs at create time, so the construction-time activation kick and the per-lifecycle-edge
// availability kicks land on a spy rather than an inert stand-in. reconcileCalls tallies every reconcile the camera fires and connectionNotes every connection note it
// hands on; the buffer members are steerable so the session-source and snapshot tests drive the buffer-liveness and empty-read branches.
export interface TestTimeshiftSupervisor {

  readonly buffer: TestTimeshiftBuffer;
  connectionNotes: number;
  noteConnectionChanged: () => void;
  reconcile: () => Promise<void>;
  reconcileCalls: number;
  shutdown: () => void;
  shutdownCalls: number;
}

// Build a fresh timeshift-supervisor double. Every reconcile increments reconcileCalls (the per-edge tally the availability/activation/snapshot kick tests read), and the
// steerable buffer members default to "not running, nothing to give" - the quiet default the construction paths read against.
export function makeTimeshiftSupervisorDouble(): TestTimeshiftSupervisor {

  const buffer: TestTimeshiftBuffer = {

    channelProfile: null,
    isStarted: false,
    livePreload: (): Nullable<Buffer> => null,
    snapshotSource: (): SnapshotSource => ({ kind: "empty" })
  };

  const supervisor: TestTimeshiftSupervisor = {

    buffer,
    connectionNotes: 0,
    noteConnectionChanged: (): void => { supervisor.connectionNotes++; },
    reconcile: (): Promise<void> => {

      supervisor.reconcileCalls++;

      return Promise.resolve();
    },
    reconcileCalls: 0,
    shutdown: (): void => { supervisor.shutdownCalls++; },
    shutdownCalls: 0
  };

  return supervisor;
}

/* The controller a TestStreamingDelegate hands the camera: a stand-in HAP's own configureController and removeController accept, so a camera's controller lifecycle runs
 * through the real accessory. Its id is the real camera controller's, so HAP's one-controller-per-id rule refuses a second configure on an accessory exactly as it
 * refuses a second camera controller. It builds no services. HAP calls its configureServices from inside configureController and its handleControllerRemoved from
 * inside removeController, and each appends to the controller log of the accessory the delegate was built for, so a row reads the configure and remove order across a
 * rebuild through controllerEvents.
 */
class TestStreamingController implements Controller {

  readonly #accessory: Nullable<ProtectAccessory>;

  public constructor(accessory: Nullable<ProtectAccessory>) {

    this.#accessory = accessory;
  }

  public configureServices(): void {

    this.#record("configure");
  }

  public constructServices(): ControllerServiceMap {

    return {};
  }

  public controllerId(): string {

    return "camera";
  }

  public handleControllerRemoved(): void {

    this.#record("remove");
  }

  public initWithServices(): void {

    // Nothing to restore: the stand-in builds no services, so HAP holds no saved service map for it.
  }

  // Append one lifecycle event to the log of the accessory the delegate was built for. A delegate the media suites build for a host takes no accessory, and its
  // controller is never configured, so a configure reaching one is a rig mistake and says so.
  #record(kind: ControllerEvent["kind"]): void {

    if(!this.#accessory) {

      throw new Error("A streaming delegate built without an accessory has no controller log to record a " + kind + " in.");
    }

    const log = controllerLog(this.#accessory);

    log.push({ controller: this, kind, seq: log.length });
  }
}

/* The stub StreamingDelegate, typed as the abstraction and entirely FFmpeg-free. The controller is the stand-in above, which tests identity-match through the
 * accessory's controller log; ffmpegOptions is the one documented cast boundary on this class - the camera family reads maxSourcePixels off it (via
 * selectSubstrateChannel, never at construction) and hardwareEncodes off it (the HKSV acknowledgment marker), with the ceiling injectable and the encoder answer
 * configurable so the substrate-channel pixel cap and the hardware marker are both exercisable, and the timeshift supervisor's hardware decoder check calls
 * resetHardwareDecoderRefusal and videoDecoder on it, the reset counted and clearing a refusal flag a row can raise, each decoder read recorded with the codec it
 * names and whether that flag stood, and the decoder answering the arguments a row sets, by default the empty list of a software decode, which ends the check before
 * it builds a run, and the empty list again while the refusal flag stands. A snapshot's FFmpeg sources read the same decoder, and a cropping camera's the crop
 * filter, an invented one the stub carries. hksv is null, the correct pre-HKSV-configuration state cleanup reads through this.stream?.hksv?.isRecording; shutdown
 * records its calls; and resetProbesizeOverride is a recordable no-op.
 */
export class TestStreamingDelegate implements StreamingDelegate {

  // The controller identity this stub controller was built for, mirroring production's ProtectStreamingDelegate.builtFor so the live capability reconcile's staleness
  // check (rebuild only when a term has appeared since this.stream.builtFor) exercises against the real value the factory recorded at create time.
  public readonly builtFor: ControllerIdentity;
  public controller: CameraController;
  public readonly ffmpegOptions: StreamingDelegate["ffmpegOptions"];
  // Whether the hardware decoder's refusal mark stands on this delegate's FFmpeg options. A row raises it in place of a refusal HBPU's process would read, and the
  // reset clears it, as production's reset clears the mark.
  public hardwareDecoderRefused = false;
  // Whether this stub reports the host running its hardware encoder, read through the ffmpegOptions.hardwareEncodes closure. Defaults false, the software-neutral state
  // that suppresses the HKSV hardware marker, so a marker test opts in by setting it true before the acknowledgment fires.
  public hardwareEncodes = false;
  public hksv: StreamingDelegate["hksv"];
  // How many times production cleared the hardware decoder's refusal mark on this delegate's FFmpeg options - the supervisor's decoder check clears it for each new
  // stream it checks.
  public resetHardwareDecoderRefusalCalls = 0;
  // How many times production wound this delegate's probesize self-tuning back - the controller-reboot recovery walk calls it.
  public resetProbesizeOverrideCalls = 0;
  // How many times production tore this delegate down - cleanup and the NVR disconnect walk both call shutdown.
  public shutdownCalls = 0;
  // The livestream a snapshot over this stub opens, which a row sets to steer the snapshot's livestream source. Null by default, a delegate with no channel to ask
  // for, so a snapshot over the stub opens no livestream.
  public snapshotLivestreamAnswer: Nullable<SnapshotLivestream> = null;
  // How many times production asked this stub for a snapshot's livestream.
  public snapshotLivestreamCalls = 0;
  public timeshift: StreamingDelegate["timeshift"];
  // The arguments each read of the video decoder on this delegate's FFmpeg options answers while the refusal flag is down. Empty by default, the answer of a software
  // decode, which ends the supervisor's hardware decoder check before it builds a run, so a row that drives the check's run, or reads the decoder flags in a
  // snapshot's command, sets them.
  public videoDecoderArgs: string[] = [];
  // Each read production made of the video decoder arguments on this delegate's FFmpeg options, in order: the input codec it named, and whether the refusal mark
  // stood at the read, so a row tells a read the mark would have answered from one it did not.
  public readonly videoDecoderCalls: { inputCodec?: string; refused: boolean }[] = [];

  /**
   * Build a stub delegate.
   *
   * @param options                 - Delegate inputs.
   * @param options.accessory       - The accessory whose controller log the stub's controller records into. Defaults to none, for a host whose controller is never
   *                                  configured.
   * @param options.builtFor        - The controller identity the stub was built for. Defaults to the record with every term false: a delegate built for nothing, so
   *                                  any term a test raises is an appearance.
   * @param options.maxSourcePixels - The hardware pixel ceiling ffmpegOptions reports. Defaults to no ceiling.
   */
  public constructor({ accessory = null, builtFor = { hksvCapable: false, isDoorbell: false, twoWayAudio: false }, maxSourcePixels = Infinity }:
    { accessory?: Nullable<ProtectAccessory>; builtFor?: ControllerIdentity; maxSourcePixels?: number } = {}) {

    this.builtFor = builtFor;

    // The stand-in controller, which HAP configures and removes through its own controller registry. The delegate contract types the field as HAP's camera controller,
    // which the stand-in is not, so the crossing takes this one cast; HAP's configureController and removeController take the stand-in as it is.
    this.controller = new TestStreamingController(accessory) as unknown as CameraController;

    // The confined cast boundary: the camera family reads maxSourcePixels and hardwareEncodes off ffmpegOptions, the supervisor's decoder check calls
    // resetHardwareDecoderRefusal and videoDecoder on it, and a snapshot's FFmpeg sources read videoDecoder and cropFilter. An Infinity ceiling means "no hardware
    // pixel cap" - the pass-everything-through default - while a finite injected ceiling lets the recording-channel cap path select against a real constraint. The
    // hardwareEncodes closure reads the configurable field, which defaults false so the HKSV hardware marker is absent unless a test opts in. The reset is counted
    // and clears the refusal flag, and each videoDecoder read is recorded and answers the arguments videoDecoderArgs holds, empty unless a row sets them, in which
    // case the check runs its FFmpeg through the platform's exec process factory. While the refusal flag stands the read answers the empty list, as HBPU's options
    // answer a software decode once the hardware decoder has refused their stream.
    this.ffmpegOptions = {

      cropFilter: "crop=320:240:16:8",
      hardwareEncodes: (): boolean => this.hardwareEncodes,
      maxSourcePixels: (): number => maxSourcePixels,
      resetHardwareDecoderRefusal: (): void => {

        this.resetHardwareDecoderRefusalCalls++;
        this.hardwareDecoderRefused = false;
      },
      videoDecoder: (options: { inputCodec?: string } = {}): string[] => {

        this.videoDecoderCalls.push({ inputCodec: options.inputCodec, refused: this.hardwareDecoderRefused });

        return this.hardwareDecoderRefused ? [] : [...this.videoDecoderArgs];
      }
    } as unknown as StreamingDelegate["ffmpegOptions"];
    this.hksv = null;
    this.timeshift = null;
  }

  // The snapshot entry point is void fire-and-forget on the paths that reach it; the stub does nothing.
  public handleSnapshotRequest(): void {

    // Nothing to do - the stub takes no snapshots.
  }

  // Whether recording is switched on, answered from the recording-delegate double a row installs on hksv, as production's delegate answers from its own.
  public get isRecordingEnabled(): boolean {

    return this.hksv?.isRecording ?? false;
  }

  // Whether a recording is being sent, answered from the recording-delegate double a row installs on hksv, as production's delegate answers from its own.
  public get isRecordingTransmitting(): boolean {

    return this.hksv?.isTransmitting ?? false;
  }

  // What the newest keyframe comes from, named as production's delegate names its standing buffer.
  public readonly keyframeSource = "timeshift buffer";

  // The newest keyframe, answered from the supervisor double's buffer a row steers, as production's delegate answers from its standing buffer.
  public latestKeyframe(): SnapshotSource {

    return this.timeshift?.buffer.snapshotSource() ?? { kind: "empty" };
  }

  public resetProbesizeOverride(): void {

    // Nothing to reset - the stub holds no probesize override state, so the call is recorded and nothing else happens.
    this.resetProbesizeOverrideCalls++;
  }

  public shutdown(): void {

    // Nothing to tear down beyond the record - the stub holds no FFmpeg sessions.
    this.shutdownCalls++;
  }

  // The livestream a snapshot opens, answered from the field a row steers and counted, as production's delegate answers from the stream its owner asks for.
  public snapshotLivestream(): Nullable<SnapshotLivestream> {

    this.snapshotLivestreamCalls++;

    return this.snapshotLivestreamAnswer;
  }
}

/* Build HAP's own camera controller for a camera, with the arms production's delegate gives one: the recording arm and the motion and occupancy links where the camera
 * can back HomeKit Secure Video, and the streaming arm always. A registration therefore builds exactly the services production's does, and the delegates behind it do
 * nothing, because the rows it serves read those services and no session ever starts.
 *
 * @param camera      - The camera the controller is for.
 * @param resolutions - The resolutions the controller advertises.
 *
 * @returns The controller, ready to configure on the camera's accessory.
 */
function makeRealCameraController(camera: ProtectCameraHost, resolutions: Resolution[]): CameraController {

  const idle = async (): Promise<void> => Promise.resolve();
  const video = { parameters: { levels: [H264Level.LEVEL4_0], profiles: [H264Profile.MAIN] }, resolutions, type: VideoCodecType.H264 };
  const options = {

    delegate: { handleSnapshotRequest: idle, handleStreamRequest: idle, prepareStream: idle },
    ...(camera.isHksvCapable ? {

      recording: {

        delegate: { closeRecordingStream: idle, handleRecordingStreamRequest: idle, updateRecordingActive: idle, updateRecordingConfiguration: idle },
        options: {

          audio: { codecs: [{ audioChannels: 1, samplerate: AudioRecordingSamplerate.KHZ_32, type: AudioRecordingCodecType.AAC_LC }] },
          mediaContainerConfiguration: [{ fragmentLength: 4000, type: MediaContainerType.FRAGMENTED_MP4 }],
          prebufferLength: 4000,
          video
        }
      },
      sensors: { motion: camera.accessory.getService(hap.Service.MotionSensor), occupancy: camera.accessory.getService(hap.Service.OccupancySensor) }
    } : {}),
    streamingOptions: {

      supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: { codec: { levels: [H264Level.LEVEL4_0], profiles: [H264Profile.MAIN] }, resolutions }
    }
  };

  return new hap.CameraController(options as unknown as CameraControllerOptions);
}

// The stub StreamingDelegateFactory satisfying the platform's dependency-inversion interface. Records every create call (the camera identity, the resolutions array,
// the recording audio format and the probe the derivation handed it, the delegate it returned, and whether the accessory carried a MotionSensor service at that moment)
// so tests can assert the interface was exercised exactly once with exactly the advertised resolutions, read what the derivation's probe produced, prove a motion
// sensor stood before the controller that captures it was built, and hand back the recorded delegate's stand-in controller for identity assertions. The
// maxSourcePixels ceiling is forwarded into every delegate it creates - set it before construction to exercise the recording-channel pixel cap with a finite value.
export class TestStreamingDelegateFactory implements StreamingDelegateFactory {

  public readonly createCalls: { audioFormat: AdvertisedStreams["audioFormat"]; camera: ProtectCameraHost; delegate: TestStreamingDelegate; motionSensorPresent: boolean;
    probe: AdvertisedStreams["probe"]; resolutions: Resolution[]; }[] = [];

  public maxSourcePixels = Infinity;

  // Whether each delegate carries HAP's own camera controller rather than the stand-in, for a row that reads the services a real registration gives an accessory. Off by
  // default, since the stand-in builds no services and a row reading the controller log reads the stand-in's. Set it before construction.
  public realControllers = false;

  // The factory each create hands its call to in place of the stub, for a row that reads the delegate production builds for a camera, the single-tier camera stack's
  // delegate or the tier delegate. Unset by default. Each delegate it builds is kept in order, and a create it throws from records nothing. Set it before construction.
  public production: Nullable<StreamingDelegateFactory> = null;
  public readonly productionDelegates: StreamingDelegate[] = [];

  public create(camera: ProtectCameraHost, derived: AdvertisedStreams): StreamingDelegate {

    if(this.production) {

      const built = this.production.create(camera, derived);

      this.productionDelegates.push(built);

      return built;
    }

    // Capture the camera's controller identity through the same derivation production's ProtectStreamingDelegate reads at its own construction. This makes a
    // construction whose capabilities are present yield a delegate already built for the current identity, so the capability reconcile's staleness check is a no-op
    // (zero controller churn), and only a genuine late capability - a delegate built before it appeared - rebuilds. The camera's own accessory is the one production
    // configures the delegate's controller onto, so its controller log is the one the stand-in records into.
    const delegate = new TestStreamingDelegate({ accessory: camera.accessory, builtFor: controllerIdentityOf(camera), maxSourcePixels: this.maxSourcePixels });

    // Install the timeshift-supervisor double at create time - before the camera's construction-time activation kick reads it - so the kick and the per-edge availability
    // kicks land on a spy rather than an inert stand-in. Cast at the confined double->production boundary the harness uses throughout.
    delegate.timeshift = makeTimeshiftSupervisorDouble() as unknown as StreamingDelegate["timeshift"];

    if(this.realControllers) {

      delegate.controller = makeRealCameraController(camera, derived.resolutions);
    }

    this.createCalls.push({ audioFormat: derived.audioFormat, camera, delegate,
      motionSensorPresent: camera.accessory.getService(camera.api.hap.Service.MotionSensor) !== undefined, probe: derived.probe, resolutions: derived.resolutions });

    return delegate;
  }
}

// The multi-tier camera stack's stand-in.

/* One tier's stream as a stand-in controller hands it to the tier delegate when a row raises the tier's demand. It records what the delegate writes, the
 * discontinuities it marks and the reasons it fails the stream with, and it holds what the demand registers on it. The demand's end calls every registration in that
 * one call, the last first and none awaited, and a registration made after the end is released on a later microtask, as HAP-NodeJS's HandleScope releases a demand's
 * scope. A cleanup that needs an earlier one to have finished fails here as it would there. A failure ends the demand on a later microtask, as HAP-NodeJS ends a
 * failed demand once its sessions let go of it, and from the failure on the stream ignores what the delegate writes, as HAP-NodeJS's TierDemand write and
 * discontinuity do once the demand fails or ends, a chunk written then counted rather than recorded.
 */
export class TestTierStream implements TierStream {

  // What the delegate wrote to the stream while the demand stood, in order: each chunk, and each discontinuity it marked ahead of the chunk after it.
  public readonly events: ({ data: Buffer; kind: "write" } | { kind: "discontinuity" })[] = [];

  // Each reason the delegate failed the stream with.
  public readonly failures: string[] = [];

  // Why the stack asked for the tier's stream: a view, a hub's recording of a tier recorded on demand, or the stack keeping the tier running.
  public readonly reason: TierDemandReason;

  // Whether the demand has ended, its registrations released.
  public released = false;
  public readonly tier: TierStream["tier"];

  // The chunks the delegate wrote once the stream had failed or the demand had ended, which HAP-NodeJS ignores alike.
  public writesAfterRelease = 0;

  // What the demand registered on the stream, each called as the demand ends.
  readonly #scope: (() => unknown)[] = [];

  public constructor(tier: TierStream["tier"], reason: TierDemandReason = "view") {

    this.reason = reason;
    this.tier = tier;
  }

  // Whether the stream still takes what the delegate writes: it has neither failed nor ended.
  get #feeds(): boolean {

    return !this.released && (this.failures.length === 0);
  }

  public defer(release: () => unknown): void {

    if(this.released) {

      queueMicrotask(() => void release());

      return;
    }

    this.#scope.push(release);
  }

  public discontinuity(): void {

    if(this.#feeds) {

      this.events.push({ kind: "discontinuity" });
    }
  }

  public fail(reason: string): void {

    this.failures.push(reason);
    queueMicrotask(() => this.release());
  }

  // End the demand, calling what it registered with the last registration first and none awaited. A repeat finds the demand ended and releases nothing.
  public release(): void {

    if(this.released) {

      return;
    }

    this.released = true;

    for(const release of this.#scope.toReversed()) {

      void release();
    }
  }

  // The delegate reads no statistics, and the stand-in keeps none.
  public statistics(): TierStreamStatistics {

    return { bytes: 0, consumers: 0, drops: 0, packets: 0 };
  }

  public use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T {

    const resource: AsyncDisposable | Disposable | null | undefined = value;

    if(resource) {

      this.defer(async () => (Symbol.asyncDispose in resource) ? resource[Symbol.asyncDispose]() : resource[Symbol.dispose]());
    }

    return value;
  }

  public write(chunk: Buffer): void {

    if(!this.#feeds) {

      this.writesAfterRelease++;

      return;
    }

    this.events.push({ data: chunk, kind: "write" });
  }
}

/* One talker as a stand-in controller hands it to the tier delegate when a row starts a talk, or as a row builds one to drive a talk directly. It carries the
 * sensor's UUID and holds what is registered on it, released at the talker's end with the last registration first and none awaited, as HAP-NodeJS's talker releases
 * its scope, and a registration made after that end is released on a later microtask. A row writes the talker's packets through it to the sink the talker was
 * answered, as HAP-NodeJS writes each one, until the talker's end.
 */
export class TestTalker implements Talker {

  // Whether the talker has ended, its registrations released.
  public released = false;
  public readonly sensorUUID: string;

  // The sink the talker's packets are written to, which the answer to the talker's start sets. None for a talker that was declined, or that has ended.
  public sink: Nullable<TalkbackSink> = null;

  // What was registered on the talker, each run as the talker ends.
  readonly #scope: (() => unknown)[] = [];

  public constructor(sensorUUID: string) {

    this.sensorUUID = sensorUUID;
  }

  public defer(release: () => unknown): void {

    if(this.released) {

      queueMicrotask(() => void release());

      return;
    }

    this.#scope.push(release);
  }

  // End the talker, releasing what was registered on it with the last registration first and none awaited. A repeat finds the talker ended and releases nothing.
  public release(): void {

    if(this.released) {

      return;
    }

    this.released = true;
    this.sink = null;

    for(const release of this.#scope.toReversed()) {

      void release();
    }
  }

  public use<T extends AsyncDisposable | Disposable | null | undefined>(value: T): T {

    const resource: AsyncDisposable | Disposable | null | undefined = value;

    if(resource) {

      this.defer(async () => (Symbol.asyncDispose in resource) ? resource[Symbol.asyncDispose]() : resource[Symbol.dispose]());
    }

    return value;
  }

  // Write one of the talker's packets to its sink, as HAP-NodeJS writes each one. A talker that was declined, or that has ended, writes nothing.
  public write(packet: Buffer): void {

    this.sink?.write(packet);
  }
}

// The payload type HAP-NodeJS names TALKBACK_PAYLOAD_TYPE, written as its number, since the released HAP-NodeJS every suite loads carries no such export.
const TALKBACK_PAYLOAD_TYPE_NUMBER = 110;

// An invented Opus packet: a table of contents byte naming one 20 millisecond frame, and two invented bytes of that frame.
const INVENTED_OPUS_PACKET = Buffer.from([ 0x78, 0xa5, 0x5a ]);

/**
 * Build one talkback packet as HAP-NodeJS writes it to a talker's sink: a plain RTP packet of version 2, carrying the payload type of the sensor's audio, an invented
 * sequence number and SSRC, the timestamp a row gives and an invented Opus payload unless a row gives its own.
 *
 * @param options           - The packet's contents.
 * @param options.payload   - The packet's payload. Defaults to an invented 20 millisecond Opus packet.
 * @param options.timestamp - The packet's RTP timestamp.
 *
 * @returns The packet.
 */
export function talkbackPacket({ payload = INVENTED_OPUS_PACKET, timestamp }: { payload?: Buffer; timestamp: number }): Buffer {

  const header = Buffer.alloc(12);

  header.writeUInt8(0x80, 0);
  header.writeUInt8(TALKBACK_PAYLOAD_TYPE_NUMBER, 1);
  header.writeUInt16BE(1, 2);
  header.writeUInt32BE(timestamp, 4);
  header.writeUInt32BE(0x11223344, 8);

  return Buffer.concat([ header, payload ]);
}

// A live view as a row raises one, which the stand-in controller names with its sensor.
export type TestLiveView = { sessionIdentifier: string } & ({ tierId: number; where: "home" } | { where: "away" });

// The words HAP-NodeJS's camera controller takes as a source state. It throws a TypeError for any other.
const TIER_SOURCE_STATES: readonly CameraSourceState[] = [ "available", "recovering", "away" ];

// The settings the stand-in controller stands for at a factory reset, recording, the status light and night vision, each at HAP-NodeJS's default for it and in the
// order HAP-NodeJS's operating-mode policy writes them.
const TIER_RESET_CHANGES: readonly Pick<OperatingModeChange, "field" | "value">[] = [ { field: "recordingActive", value: false },
  { field: "operatingModeIndicator", value: true }, { field: "nightVision", value: false } ];

// The video qualities the stack names, at HAP-NodeJS's own values, which the stand-in HAP carries and its refusals name a quality by.
const TIER_VIDEO_QUALITY = { HIGH: 2, HIGHEST: 1, LOW: 4, MEDIUM: 3 } as const;

// One recording a stand-in controller holds until its end: what its start carried, and the listener its signal holds for it where it was answered with one.
interface StandInRecordingEntry {

  listening?: Disposable;
  readonly start: Omit<CameraRecordingStart, "sensorUUID" | "tierIds">;
}

// The recording a stand-in controller settles from its options: each tier the camera records by its identifier, mapped to whether it is buffered, and the tier a
// hub's recording is served from, none for a camera that records nothing.
interface StandInRecording {

  readonly recorded: ReadonlyMap<number, boolean>;
  readonly served: number | undefined;
}

/* The best of the tiers given, as HAP-NodeJS's bestStreamTier ranks them, which HAP-NodeJS exports nowhere: the one with the most pixels, the higher bitrate deciding
 * between two of one size, and the earlier given between two alike in size and bitrate.
 */
function bestTier(tiers: readonly CameraVideoTierOptions[]): CameraVideoTierOptions | undefined {

  return tiers.reduce<CameraVideoTierOptions | undefined>((best, tier) => {

    if(!best) {

      return tier;
    }

    const pixels = tier.width * tier.height;
    const bestPixels = best.width * best.height;

    return ((pixels > bestPixels) || ((pixels === bestPixels) && (tier.bitrate > best.bitrate))) ? tier : best;
  }, undefined);
}

/* The recording a camera on the stack settles, as HAP-NodeJS's recordedOf settles it from the camera's first sensor and its recording option: none where the option
 * is false, and otherwise each tier of the sensor whose use is 'both' or 'record', a tier stating none taken as 'both', in the sensor's order, each by its identifier
 * and mapped to whether it is buffered, and the served tier. A recorded tier is buffered where the option states a prebuffer and the tier does not state
 * recordOnDemand true, and on demand otherwise. The served tier is the best buffered recorded tier, or the best recorded tier where none is buffered, ranked as
 * bestTier ranks them. Ahead of that, each refusal HAP-NodeJS makes of the sensor throws its TypeError, in the order HAP-NodeJS reads them and in its words: a sensor
 * with no tier, then for each tier in the sensor's order a keepRunning on a tier whose use is 'record' and a recordOnDemand on one whose use is 'view', then a sensor
 * whose every tier's use is 'record', and, where the camera records, a sensor whose every tier's use is 'view' and two recorded tiers of one quality, the first two in
 * the sensor's order.
 */
function settleRecordedTiers(capabilities: CameraControllerCapabilitiesOptions["cameraCapabilities"]): StandInRecording {

  const { recording, videoSensors: [sensor] } = capabilities;

  if(!sensor) {

    return { recorded: new Map(), served: undefined };
  }

  const sensorUUID = sensor.uuid.toLowerCase();

  // Each tier is read through every member a tier states, as HAP-NodeJS reads it, since a tier read as the union narrows to never inside a check of a member its use
  // refuses.
  const tiers: readonly CameraVideoTierOptions[] = sensor.tiers;

  if(tiers.length === 0) {

    throw new TypeError("The tiers of the video sensor \"" + sensorUUID + "\" are missing or empty, but each sensor takes at least one.");
  }

  for(const tier of tiers) {

    if((tier.use === "record") && (tier.keepRunning !== undefined)) {

      throw new TypeError("The tier " + tier.id.toString() + " of the video sensor \"" + sensorUUID + "\" takes no keepRunning, since its use is 'record' and no " +
        "viewer takes it: a prebuffer keeps a recorded tier running.");
    }

    if((tier.use === "view") && (tier.recordOnDemand !== undefined)) {

      throw new TypeError("The tier " + tier.id.toString() + " of the video sensor \"" + sensorUUID + "\" takes no recordOnDemand, since its use is 'view' and the " +
        "camera does not record it.");
    }
  }

  if(tiers.every(({ use }) => use === "record")) {

    throw new TypeError("The video sensor \"" + sensorUUID + "\" offers a viewer no tier, since the use of each of its tiers is 'record', but each sensor offers at " +
      "least one.");
  }

  if(recording === false) {

    return { recorded: new Map(), served: undefined };
  }

  const recordedTiers = tiers.filter(({ use }) => use !== "view");

  if(recordedTiers.length === 0) {

    throw new TypeError("The video sensor \"" + sensorUUID + "\", which the camera records, gives every tier the use 'view', but the camera records at least one: " +
      "give a tier the use 'both' or 'record', or give the recording option as false.");
  }

  const qualities = new Map<number, number>();

  for(const { id, quality } of recordedTiers) {

    const other = qualities.get(quality);

    if(other !== undefined) {

      const name = Object.entries(TIER_VIDEO_QUALITY).find(([ _name, value ]) => value === quality)?.[0] ?? String(quality);

      throw new TypeError("The video sensor \"" + sensorUUID + "\" records the tiers " + other.toString() + " and " + id.toString() + ", which share the quality " +
        "CameraVideoQuality." + name + ", but a camera records no two tiers of one quality: give the use 'view' to a tier it need not record, or drop one.");
    }

    qualities.set(quality, id);
  }

  const prebuffer = recording?.prebuffer;
  const buffers = (prebuffer === true) || ((typeof prebuffer === "number") && (prebuffer > 0));
  const recorded = new Map(recordedTiers.map(({ id, recordOnDemand }) => [ id, buffers && (recordOnDemand !== true) ]));

  return { recorded, served: (bestTier(recordedTiers.filter(({ id }) => recorded.get(id) === true)) ?? bestTier(recordedTiers))?.id };
}

/**
 * The stand-in for HAP-NodeJS's camera controller on the multi-tier camera stack, the class a stand-in host carries as its `CameraController`. It keeps the options
 * it was built with, settles the tiers the camera records from them as HAP-NodeJS does, records each source state stated to it, answers the keyframe and the
 * recording switch a row sets, answers whether HAP-NodeJS would publish the camera's Speaker, and lets a row raise what HAP-NodeJS raises: a tier's demand, a snapshot
 * and its refusal, a recording, a live view, an operating-mode change and a talker. It holds each recording and live view a row starts until its end, and it ends
 * each, and releases each stream it handed out, as the camera leaves service, its source stated away or its accessory unpublished, as HAP-NodeJS does. HAP's
 * accessory configures and removes it as a controller, resetting it as it removes it, and it builds no services. Built from the options of a camera without the
 * stack, it keeps them under `legacy`, the field HAP-NodeJS keeps them in. Built for the stack, its construction throws the refusal a row sets on its host, then each
 * refusal of the sensor settleRecordedTiers makes, and then the refusal of a camera that records without a motion sensor, in that order and in HAP-NodeJS's words,
 * as HAP-NodeJS's does.
 */
export class TestTierController extends EventEmitter implements Controller {

  // The newest keyframe the stack holds for the camera, which a row sets. None by default.
  public keyframe: CameraKeyframe | undefined = undefined;

  // The options a camera without the stack built the controller from, kept as HAP-NodeJS keeps them.
  public readonly legacy: Nullable<CameraControllerOptions>;

  // The options a camera on the stack built the controller from.
  public readonly options: Nullable<CameraControllerCapabilitiesOptions>;

  // HomeKit's recording switch for the camera, as the stack reads it. It reads off until a row turns it on, as HAP-NodeJS's operating-mode policy reads recording off
  // until a restore or a write turns it on. A row that needs recording on turns it on itself.
  public recordingAllowed = false;

  // Whether HAP removed the controller from its accessory.
  public removed = false;

  // Each source state stated to the controller, in order, a repeat among them.
  public readonly sourceStates: CameraSourceState[] = [];

  // Each tier stream a row's demand handed the delegate, in order.
  public readonly streams: TestTierStream[] = [];

  // The live views a row started and has not ended, by their session, and the recordings, by their stream, each of which the camera's leaving service ends. Each
  // recording holds what its start carried and, where it was answered with a signal, the listener the signal holds for it, which its end removes.
  readonly #liveViews = new Map<string, TestLiveView>();
  readonly #recordings = new Map<number, StandInRecordingEntry>();

  // The tiers the camera records, each mapped to whether it is buffered, and the tier a hub's recording is served from, as settleRecordedTiers settles them. None for
  // a camera built without the stack.
  readonly #recorded: ReadonlyMap<number, boolean>;
  readonly #served: number | undefined;

  // Whether the camera's source was last stated away, and whether its accessory has been unpublished, each of which takes the camera out of service.
  #sourceAway = false;
  #unpublished = false;

  public constructor(options: CameraControllerOptions, refusal: Error | undefined) {

    super();

    if(!("cameraCapabilities" in options) || !options.cameraCapabilities) {

      this.legacy = options;
      this.options = null;
      this.#recorded = new Map();
      this.#served = undefined;

      return;
    }

    if(refusal) {

      throw refusal;
    }

    const { recorded, served } = settleRecordedTiers(options.cameraCapabilities);

    this.#recorded = recorded;
    this.#served = served;

    // A hub starts a camera's recordings at motion, which is why HAP-NodeJS refuses a camera with no motion sensor only where it records.
    if((options.cameraCapabilities.recording !== false) && !options.sensors?.motion) {

      throw new TypeError("A camera with the camera capabilities block that records needs a motion sensor in its sensors option, since a hub starts its recordings at " +
        "motion.");
    }

    this.legacy = null;
    this.options = options;
  }

  // The stack's options, which every event a row raises reads.
  get #capabilities(): CameraControllerCapabilitiesOptions["cameraCapabilities"] {

    if(!this.options) {

      throw new Error("A controller built without the multi-tier camera stack raises none of its events.");
    }

    return this.options.cameraCapabilities;
  }

  // The first video sensor's UUID, which every event a row raises names.
  get #sensorUUID(): string {

    return this.#capabilities.videoSensors[0]?.uuid ?? "";
  }

  // The tiers every recording event names, in the order the camera's recorded tiers are settled. A camera that records nothing raises no recording event, and a row
  // that raises one on it is told so.
  get #tierIds(): CameraRecordingTierIds {

    const tierIds: readonly number[] = [...this.#recorded.keys()];

    if(tierIds.length === 0) {

      throw new Error("A camera whose recording option is false records nothing.");
    }

    // The construction refuses two recorded tiers of one quality, which leaves at most one tier of each of HAP-NodeJS's qualities, as many as the type holds.
    return tierIds as CameraRecordingTierIds;
  }

  /* Whether a tier's stream carries the sensor's sound, as HAP-NodeJS's validateVideoSensors settles it from the source the sensor's audio states, 'tier' where it
   * states none: the sound's tier carries it, the served tier under 'shared' on a camera that records and the best tier a viewer is offered otherwise, and under
   * 'tier' each tier whose use is not 'record' and the served tier carry it too.
   */
  #carriesSound(tierId: number, use: CameraTierUse): boolean {

    const sensor = this.#capabilities.videoSensors[0];
    const source = sensor?.audio.source ?? "tier";
    const offered: readonly CameraVideoTierOptions[] = sensor?.tiers.filter((tier) => tier.use !== "record") ?? [];
    const soundTierId = ((source === "shared") && (this.#served !== undefined)) ? this.#served : bestTier(offered)?.id;

    return (tierId === soundTierId) || ((source === "tier") && ((use !== "record") || (tierId === this.#served)));
  }

  // Raise an operating-mode change, the recording switch reading what the row set ahead of it.
  public changeOperatingMode(change: OperatingModeChange): void {

    this.emit("operating-mode-change", change);
  }

  public configureServices(): void {

    // Nothing to configure: the stand-in builds no services.
  }

  public constructServices(): ControllerServiceMap {

    return {};
  }

  public controllerId(): string {

    return "camera";
  }

  /* Raise a tier's demand as the stack raises it for its first consumer, handing the delegate a stream for the sensor's tier of that identifier. The tier carries its
   * use as the camera settled it, the use it states or 'both' on a recorded tier stating none and 'view' on every other, reads recordOnDemand exactly where the
   * camera records it on demand, and carries the sensor's sound exactly where HAP-NodeJS settles it, as HAP-NodeJS settles each. The sound is read from the source
   * the sensor's audio states and the served tier the stand-in settles for itself, never from the plugin's own reading of them.
   */
  public demand(tierId: number): TestTierStream {

    const tier = this.#capabilities.videoSensors[0]?.tiers.find(({ id }) => id === tierId);

    if(!tier) {

      throw new Error("The camera's sensor describes no tier " + tierId.toString() + ".");
    }

    const buffered = this.#recorded.get(tier.id);
    const use = (buffered === undefined) ? "view" : (tier.use ?? "both");

    /* A demand of a tier the camera records on demand reads as a recording's, as HAP-NodeJS's keeper raises it at a hub's open, and one of a tier it buffers, or of a
     * tier marked to keep running, reads as kept running, as the stack keeps each running. Every other demand is a view's. HAP-NodeJS reads a view's demand of any
     * tier as a view's, and a marked tier recorded on demand as kept running at the camera's publish, neither of which the stand-in tells apart, since the delegate
     * reads no demand's reason.
     */
    const stream = new TestTierStream({ keepRunning: false, peakBitrate: tier.bitrate, ...tier, recordOnDemand: buffered === false, sensorUUID: this.#sensorUUID,
      sound: this.#carriesSound(tier.id, use), use }, (buffered === false) ? "recording" : (((buffered === true) || (tier.keepRunning === true)) ? "keepRunning" :
      "view"));

    this.streams.push(stream);
    void this.#capabilities.streaming.delegate.tierDemandStarted(stream, new AbortController().signal);

    return stream;
  }

  public endLiveView(view: TestLiveView): void {

    this.#liveViews.delete(view.sessionIdentifier);
    this.emit("live-view-ended", { ...view, sensorUUID: this.#sensorUUID } satisfies CameraLiveView);
  }

  public endRecording(end: Omit<CameraRecordingEnd, "sensorUUID" | "tierIds">): void {

    this.#recordings.get(end.streamId)?.listening?.[Symbol.dispose]();
    this.#recordings.delete(end.streamId);
    this.emit("recording-ended", { ...end, sensorUUID: this.#sensorUUID, tierIds: this.#tierIds } satisfies CameraRecordingEnd);
  }

  public handleControllerRemoved(): void {

    this.removed = true;
  }

  /* Reset the camera's settings as the operating-mode policy's part of a factory reset does, which HAP's accessory calls ahead of handleControllerRemoved as it
   * removes the controller: recording reads off, and the stack tells one change of reason reset for each setting the stand-in stands for, each at its default, every
   * one stored before the first is told. A camera removed with recording on hears recording turn off here, as it does on HAP-NodeJS. HAP-NodeJS's reset ends an open
   * recording and every session ahead of the policy's part, which the stand-in leaves out: a row that resets a camera with something in flight ends it itself.
   */
  public handleFactoryReset(): void {

    this.recordingAllowed = false;

    for(const change of TIER_RESET_CHANGES) {

      this.changeOperatingMode({ ...change, reason: "reset" });
    }
  }

  public initWithServices(): void {

    // Nothing to restore: the stand-in builds no services.
  }

  public latestKeyframe(): CameraKeyframe | undefined {

    return this.keyframe;
  }

  // Whether HAP-NodeJS would publish the camera's Speaker, which it stands exactly where the delegate's talkbackStarted is a function.
  public get publishesSpeaker(): boolean {

    return typeof this.#capabilities.streaming.delegate.talkbackStarted === "function";
  }

  // Refuse a snapshot before the snapshot function is called, as HAP-NodeJS's snapshot gate raises the refusal inside the request it refuses.
  public refuseSnapshot(refusal: CameraSnapshotRefusal): void {

    this.emit("snapshot-refused", refusal);
  }

  // Ask the snapshot function the stack was built with for an image of the size given, with the reason a row gives.
  public async snapshot(request: Omit<CameraSnapshotRequest, "keyframe" | "sensorUUID">): Promise<Buffer> {

    return this.#capabilities.snapshot({ ...request, sensorUUID: this.#sensorUUID }, new AbortController().signal);
  }

  public startLiveView(view: TestLiveView): void {

    this.#liveViews.set(view.sessionIdentifier, view);
    this.emit("live-view-started", { ...view, sensorUUID: this.#sensorUUID } satisfies CameraLiveView);
  }

  /* Start a recording on the camera's sensor, as a hub's open starts one, naming the tiers the camera records. The recording options' shouldRecord, where they carry
   * one, is asked first with what the recording-started event would carry, and its answer is read as HAP-NodeJS's CameraBufferRecordingOptions documents it: false,
   * or a signal that has aborted already, declines the recording with nothing raised, and a signal that has not records the recording until it aborts, which ends
   * that recording and no other with the outcome aborted in the microtask after the abort, and with no segment, since the stand-in serves none. The listener the
   * signal holds for a recording is removed as the recording ends, however it ends, as HAP-NodeJS disposes its own, which leaves a signal that never aborts holding
   * no listener of a recording that has ended. The plugin's own recording switch decides whether a row's recording starts and how long it runs, as it decides a
   * hub's.
   */
  public startRecording(start: Omit<CameraRecordingStart, "sensorUUID" | "tierIds">): void {

    const event = { ...start, sensorUUID: this.#sensorUUID, tierIds: this.#tierIds } satisfies CameraRecordingStart;
    const { recording } = this.#capabilities;
    const answer = (recording === false) ? undefined : recording?.shouldRecord?.(event);

    if((answer === false) || ((answer instanceof AbortSignal) && answer.aborted)) {

      return;
    }

    // Each recording is held as an entry of its own, which the signal's end checks for: the end reaches the recording the signal answered and none that took its
    // stream later.
    const entry: StandInRecordingEntry = { start: { ...start } };

    this.#recordings.set(start.streamId, entry);

    if(answer instanceof AbortSignal) {

      entry.listening = onAbort(answer, () => queueMicrotask(() => {

        if(this.#recordings.get(start.streamId) === entry) {

          this.endRecording({ ...start, outcome: "aborted", segments: 0 });
        }
      }));
    }

    this.emit("recording-started", event);
  }

  /* Start a talker on the camera's sensor, as a controller's first talkback packet starts one: the delegate's talkbackStarted is handed the talker, and its answer is
   * read as HAP-NodeJS reads it, a sink taking the talker's packets and any other answer declining the talker, which releases what the call registered. A delegate
   * without the member declines every talker. The packet that started the talker, where a row gives one, is then written to the sink the talker was answered, as
   * HAP-NodeJS's SessionTalkback writes the packet its startSink was called for, and a row reads what becomes of a talk's first packet.
   */
  public talk(firstPacket?: Buffer): TestTalker {

    const talker = new TestTalker(this.#sensorUUID);
    const sink = this.#capabilities.streaming.delegate.talkbackStarted?.(talker);

    if(!sink) {

      talker.release();

      return talker;
    }

    talker.sink = sink;

    if(firstPacket) {

      talker.write(firstPacket);
    }

    return talker;
  }

  /* Unpublish the camera's accessory, as Homebridge's shutdown unpublishes every accessory ahead of telling a plugin of it. HAP-NodeJS's accessory hands each
   * controller a context reading not published inside the call, which takes the camera out of service there, and the stand-in ends what is in flight in the same
   * call. It states nothing of the camera's source, and a repeat finds the camera out of service already.
   */
  public unpublish(): void {

    if(this.#unpublished) {

      return;
    }

    this.#unpublished = true;

    // A camera whose source was stated away left service then, and an unpublish finds nothing more to end.
    if(!this.#sourceAway) {

      this.#leaveService();
    }
  }

  /* State the camera's source, as HAP-NodeJS's CameraController.updateSourceState takes it. A word that is none of the stack's source states throws a TypeError
   * before anything else, as the real controller throws one, and every other statement is recorded, a repeat among them. A move to away takes the camera out of
   * service inside the call, which ends what is in flight there, a repeat moves nothing, and recovering stated while away brings the source back as available does.
   * The stand-in holds nothing through a recovering source.
   */
  public updateSourceState(state: CameraSourceState): void {

    if(!TIER_SOURCE_STATES.includes(state)) {

      throw new TypeError("The source state " + state + " is none of 'available', 'recovering' and 'away'.");
    }

    this.sourceStates.push(state);

    if((state === "recovering") && !this.#sourceAway) {

      return;
    }

    const away = state === "away";

    if(away === this.#sourceAway) {

      return;
    }

    this.#sourceAway = away;

    // The camera is in service while its accessory is published and its source is not stated away, and a published camera stated away leaves it.
    if(away && !this.#unpublished) {

      this.#leaveService();
    }
  }

  /* End what is in flight as the camera leaves service, inside the call that takes it out: each recording ends with the outcome cancelled, as HAP-NodeJS's
   * BufferRecorder stops it, and then each live view ends, the order of HAP-NodeJS's operating-mode policy, which tells the recordings' derivation ahead of each
   * stream service's. Each stream not yet released is released last, which is the stand-in's own order: HAP-NodeJS ends a tier it keeps running ahead of the
   * recordings, and a tier a view held as that view's session closes. The stand-in serves no segment, and each recording ends with none.
   */
  #leaveService(): void {

    for(const { start } of [...this.#recordings.values()]) {

      this.endRecording({ ...start, outcome: "cancelled", segments: 0 });
    }

    for(const view of [...this.#liveViews.values()]) {

      this.endLiveView(view);
    }

    for(const stream of this.streams) {

      stream.release();
    }
  }
}

/**
 * A stand-in host whose HAP-NodeJS carries the multi-tier camera stack, for the suites CI runs on a released HAP-NodeJS.
 *
 * @property api                - An API double whose `hap` is the stand-in, which a row hands `makeTestNvr` through `sharedPlatform` before anything is built, since
 *                                every owner copies `api.hap` as it is constructed.
 * @property controllers        - Every controller the stand-in's `CameraController` built, in order.
 * @property hap                - The stand-in HAP object: the released one's exports, with the stack's enumerations, its problems channel, its controller events and
 *                                the stand-in controller class.
 * @property problemSubscribers - The subscriptions standing on the problems channel for an accessory.
 * @property raiseProblem       - Deliver a problem to the subscribers of its accessory on a later microtask, as HAP-NodeJS's channel delivers one.
 * @property refusal            - What a construction of the stand-in controller for the stack throws while it is set, as HAP-NodeJS refuses a description it
 *                                cannot take. Unset by default.
 */
export interface TestTierHost {

  readonly api: TestHomebridgeApi;
  readonly controllers: readonly TestTierController[];
  readonly hap: HAP;
  problemSubscribers(accessoryUUID: string): number;
  raiseProblem(problem: CameraProblem): void;
  refusal: Error | undefined;
}

/**
 * Build a stand-in host carrying the multi-tier camera stack over the released HAP-NodeJS every suite loads. Its HAP object passes the platform's host check, and its
 * accessories, services and characteristics are the released HAP-NodeJS's own.
 *
 * @returns The stand-in host.
 */
export function makeTierHost(): TestTierHost {

  const api = makeTestApi();
  const controllers: TestTierController[] = [];
  const subscribers = new Map<string, Set<(problem: CameraProblem) => void>>();
  let refusal: Error | undefined = undefined;

  // The class the stand-in HAP carries, which takes the options alone, as HAP-NodeJS's does, and joins the host's list as it is built.
  const CameraController = class extends TestTierController {

    public constructor(options: CameraControllerOptions) {

      super(options, refusal);
      controllers.push(this);
    }
  };

  // The enumerations and events the stack adds, at HAP-NodeJS's own values, and its problems channel. The HAP type carries them already, since the plugin builds
  // against a HAP-NodeJS that carries the stack, and the stand-in takes its one cast where they join the released exports.
  const hap = {

    ...runtime.hap,
    CameraController,
    CameraControllerEvents: { ...runtime.hap.CameraControllerEvents, LIVE_VIEW_ENDED: "live-view-ended", LIVE_VIEW_STARTED: "live-view-started",
      OPERATING_MODE_CHANGED: "operating-mode-change", RECORDING_ENDED: "recording-ended", RECORDING_STARTED: "recording-started",
      SNAPSHOT_REFUSED: "snapshot-refused", STREAMING_ENABLED_CHANGED: "streaming-enabled-change" },
    CameraSensorIntent: { GENERIC: 255, MAIN: 1, PACKAGE: 2, UNKNOWN: 0 },
    CameraVideoQuality: TIER_VIDEO_QUALITY,
    onCameraProblem: (accessoryUUID: string, subscriber: (problem: CameraProblem) => void): Disposable => {

      const subscriptions = subscribers.get(accessoryUUID) ?? new Set();

      subscriptions.add(subscriber);
      subscribers.set(accessoryUUID, subscriptions);

      return { [Symbol.dispose]: (): void => void subscriptions.delete(subscriber) };
    }
  } as unknown as HAP;

  // The API double carries the stand-in from before any owner reads it, which is why the host builds its own double rather than taking one.
  Object.defineProperty(api, "hap", { value: hap });

  return {

    api,
    controllers,
    hap,
    problemSubscribers: (accessoryUUID: string): number => subscribers.get(accessoryUUID)?.size ?? 0,
    raiseProblem: (problem: CameraProblem): void => queueMicrotask(() => {

      for(const subscriber of subscribers.get(problem.accessoryUUID) ?? []) {

        subscriber(problem);
      }
    }),
    get refusal(): Error | undefined {

      return refusal;
    },
    set refusal(value: Error | undefined) {

      refusal = value;
    }
  };
}

/**
 * Build a released host, whose HAP-NodeJS carries no multi-tier camera stack, for the rows that read one whichever HAP-NodeJS the suites load: an API double whose HAP
 * object is the loaded one without the stack's enumerations, which the platform's host check reads as a host without the stack. Every other export is the loaded
 * HAP-NodeJS's own, its accessories, services, characteristics and camera controller among them, and the API double carries it from before any owner reads it, as the
 * stand-in host's does.
 *
 * @returns The API double, to hand `makeTestNvr` through `sharedPlatform` or the platform as its API, and its HAP object.
 */
export function makeReleasedHost(): { api: TestHomebridgeApi; hap: HAP } {

  const api = makeTestApi();
  const { CameraSensorIntent: _intent, CameraVideoQuality: _quality, ...released } = runtime.hap;
  const hap = released as unknown as HAP;

  Object.defineProperty(api, "hap", { value: hap });

  return { api, hap };
}
