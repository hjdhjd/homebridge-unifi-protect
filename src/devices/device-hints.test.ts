/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * device-hints.test.ts: The base-capability concern net for the shared ProtectDevice feature-option hints derivation, netted once family-agnostically.
 *
 * configureHints (device.ts) is a BASE ProtectDevice behavior every family runs at construction: it derives its hints from feature options (enabled, logMotion,
 * motionDuration, nameOverride, nameOwned, occupancyDuration, smartOccupancy, standalone), clamps the durations to their floors (motionDuration >= 2,
 * occupancyDuration >= 60), and logs deviations from the defaults. Per the two-layer test architecture the base derivation/clamp/log logic is netted ONCE here
 * against the shared minimal TestBaseDevice vehicle (the all-quiet makeSensorConfig carrier) rather than re-asserted inside each family suite: every concern test
 * builds the device with a userOptions set, calls the test-only configureHintsFor window, and asserts the resulting hints + the deviation logs.
 *
 * configureHints's PRODUCT is the hints object - a PUBLIC field (device.ts) consumed across the class hierarchy, the same field doorbell-construction.test.ts
 * reads directly - plus the user-visible deviation logs. So this suite reads device.hints DIRECTLY (typed Readonly<ProtectHints> at the read site for read-only intent)
 * with no harness window and no harness change; it captures the deviation logs through the NVR double's logEntries. The wider ProtectHints fields (crop,
 * hardwareDecoding, hardwareTranscoding, highResSnapshots, and the rest) are set by the CAMERA family's configureHints OVERRIDE - family-owned and out of scope here;
 * this nets the hints the BASE sets and the clamps.
 *
 * The value-option override syntax (these duration assertions depend on it staying correct, verified against homebridge-plugin-utils featureOptions.js): Motion.Duration
 * and Motion.OccupancySensor.Duration are
 * value-centric options (default: true, defaultValue 10 / 300). The global value override is Enable.<Option>.<N> - a single trailing numeric segment parsed as the value
 * - so Enable.Motion.Duration.20 sets the value to 20 and Enable.Motion.Duration.1 sets it to 1 (then the clamp raises it to 2). Each duration / clamp test asserts the
 * EXACT resulting device.hints value, so a no-op override (the value staying at its default) fails loudly rather than passing vacuously.
 *
 * The name-sync line comes from the level that set the option, through the real engine's logFeature: the plugin's logger for a global entry, the controller's for a
 * controller entry and the device's for a device entry, once at each level. The rows read every line off the one recorder the double hands every logger, so the
 * prefix each logger writes is what tells them apart, and makeTestNvr's controllerPrefix gives the controller's logger one to write.
 *
 * The isolation model is per-test-fresh: each test calls buildHintsDevice with its own userOptions, and an afterEach unwinds the device's per-accessory abort.
 * configureHints is synchronous and observer-free (no observeState, no services, no commands, no MQTT), so there is no observer-wake subscription and no settle() here -
 * the hints are read and the logs are asserted immediately after the synchronous configureHintsFor call.
 */
import { TestBaseDevice, TestSensorProjection, makeSensorConfig } from "./testing.helpers.ts";
import { TestStateStore, makeProtectState, makeTestAccessory } from "../testing.helpers.ts";
import { afterEach, describe, test } from "node:test";
import { formatLogEntry, loggedAt } from "homebridge-plugin-utils/testing";
import type { ProtectHints } from "./device.ts";
import type { ProtectNvr } from "../nvr/nvr.ts";
import type { Sensor } from "unifi-protect";
import type { TestLogEntry } from "homebridge-plugin-utils/testing";
import type { TestProtectAccessory } from "../testing.helpers.ts";
import assert from "node:assert/strict";
import { formatSeconds } from "homebridge-plugin-utils";
import { makeTestNvr } from "../nvr/testing.helpers.ts";

// Every harness controller this suite opens, drained in afterEach so the controller lifetime signal bounds each test's constructions rather than the file's. The builder
// is the single push site, so a construction inside a test body is captured exactly as the fixture's is.
const controllers: AbortController[] = [];

// The identifiers the carrier and its controller resolve feature options at, named here so a scoped fixture below addresses the very device the read runs against.
const CONTROLLER_MAC = "74ACB9FFFFFF";
const SENSOR_MAC = "74ACB9000401";
const SECOND_SENSOR_MAC = "74ACB9000402";

// The log prefix the carrier's own logger writes.
const DEVICE_PREFIX = "Test Sensor [Test Sensor Model]";

// The reusable construction helper: build a REAL TestBaseDevice (a concrete ProtectDevice leaf whose ctor only super()s) against the harness doubles, seeded with the
// all-quiet sensor carrier, then run the production base configureHints through the configureHintsFor window. The casts are confined to the point of construction exactly
// as the device-motion / device-statusled suites do; the instance under test is the production base, running its real configureHints derivation / clamp / log paths. The
// userOptions thread into the REAL FeatureOptions engine, so the supplied Enable.* / Disable.* strings - and only those - move the hints off their defaults. There is no
// projection recorder, no MQTT, and no observer wiring: configureHints reads only feature options (resolved against the carrier's MAC), so a plain TestSensorProjection
// supplies the read-through identity and nothing more.
function buildHintsDevice(harnessOptions: { userOptions?: string[] } = {}):
{ accessory: TestProtectAccessory; device: TestBaseDevice; logEntries: readonly TestLogEntry[] } {

  const sensorConfig = makeSensorConfig();
  const store = new TestStateStore(makeProtectState({ sensors: [sensorConfig] }));
  const { controller, logEntries, nvr } = makeTestNvr({ mqtt: true, store, userOptions: harnessOptions.userOptions });

  controllers.push(controller);

  const accessory = makeTestAccessory("Test Sensor", sensorConfig.mac);
  const projection = new TestSensorProjection(sensorConfig.id, store);
  const device = new TestBaseDevice(nvr as unknown as ProtectNvr, accessory, projection as unknown as Sensor);

  // Run the base hints derivation the way a family leaf does at construction: a single synchronous configureHintsFor. Whether each hint moves off its default is then
  // governed entirely by the userOptions threaded into the REAL FeatureOptions engine.
  device.configureHintsFor();

  return { accessory, device, logEntries };
}

describe("base ProtectDevice feature-option hints derivation (device-hints concern net)", () => {

  // The per-test handle, torn down in afterEach so each test's per-accessory abort unwinds.
  let device: TestBaseDevice | undefined;

  afterEach(() => {

    device?.cleanup();
    device = undefined;

    for(const controller of controllers) {

      controller.abort();
    }

    controllers.length = 0;
  });

  describe("the defaults (no userOptions)", () => {

    test("the base hints take their option defaults and no deviation log fires", () => {

      const built = buildHintsDevice();

      device = built.device;

      // Read the public hints field directly, typed read-only to mark the read-only intent (the field is the product configureHints derives).
      const hints: Readonly<ProtectHints> = device.hints;

      // The Device option defaults TRUE (the empty-name option under the Device category composed to "Device"), so enabled is true at no userOptions; the
      // remaining boolean-backed hints take their false / unset defaults, and the durations take their registered defaultValues (10 / 300).
      assert.equal(hints.enabled, true, "enabled defaults to true (the Device option defaults true)");
      assert.equal(hints.logMotion, false, "logMotion defaults to false (Log.Motion defaults false)");
      assert.equal(hints.motionDuration, 10, "motionDuration defaults to PROTECT_MOTION_DURATION (10)");
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration defaults to PROTECT_OCCUPANCY_DURATION (300)");
      assert.deepEqual(hints.smartOccupancy, [], "smartOccupancy seeds to an empty array (the base sets [], the camera family populates it)");
      assert.equal(hints.standalone, false, "standalone defaults to false (Device.Standalone defaults false)");
      assert.equal(hints.nameOwned, false, "nameOwned defaults to false (no custom name, and Device.SyncName defaults false)");

      // No hint deviated from its default, so none of the deviation logs fire.
      assert.equal(loggedAt(built.logEntries, "info", "Motion event duration set to"), false, "no motion-duration deviation log at the defaults");
      assert.equal(loggedAt(built.logEntries, "info", "Occupancy event duration set to"), false, "no occupancy-duration deviation log at the defaults");
      assert.equal(loggedAt(built.logEntries, "info", "Protect name sync"), false, "no name-sync line at the defaults");
      assert.equal(loggedAt(built.logEntries, "info", "Custom HomeKit name set to"), false, "no custom-name log at the defaults");
    });
  });

  describe("the boolean toggles (each moved off its default, so a hard-coded derivation fails)", () => {

    test("Disable.Device drives enabled false while the other hints stay at their defaults", () => {

      // The Device option defaults TRUE, so the discriminating toggle is the off-the-default Disable.Device direction (Enable.Device would be vacuous).
      const built = buildHintsDevice({ userOptions: ["Disable.Device"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      assert.equal(hints.enabled, false, "Disable.Device drives enabled false");

      // The remaining asserted hints stay at their defaults, so the toggle is discriminating - a derivation that hard-coded or mis-sourced one of them would be caught.
      assert.equal(hints.logMotion, false, "logMotion stays at its default");
      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
      assert.equal(hints.standalone, false, "standalone stays at its default");
      assert.equal(hints.nameOwned, false, "nameOwned stays at its default");
    });

    test("Enable.Log.Motion drives logMotion true while the other hints stay at their defaults", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Log.Motion"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      assert.equal(hints.logMotion, true, "Enable.Log.Motion drives logMotion true");

      assert.equal(hints.enabled, true, "enabled stays at its default (true)");
      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
      assert.equal(hints.standalone, false, "standalone stays at its default");
      assert.equal(hints.nameOwned, false, "nameOwned stays at its default");
    });

    test("Enable.Device.Standalone drives standalone true while the other hints stay at their defaults", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Device.Standalone"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      assert.equal(hints.standalone, true, "Enable.Device.Standalone drives standalone true");

      assert.equal(hints.enabled, true, "enabled stays at its default (true)");
      assert.equal(hints.logMotion, false, "logMotion stays at its default");
      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
      assert.equal(hints.nameOwned, false, "nameOwned stays at its default");
    });

    test("Enable.Device.SyncName drives nameOwned true while the other hints stay at their defaults", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Device.SyncName"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // The robust core, asserted independently of the log path: the global userOption hands the plugin the device's name with no custom name set.
      assert.equal(hints.nameOwned, true, "Enable.Device.SyncName drives nameOwned true");

      assert.equal(hints.enabled, true, "enabled stays at its default (true)");
      assert.equal(hints.logMotion, false, "logMotion stays at its default");
      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
      assert.equal(hints.standalone, false, "standalone stays at its default");
    });
  });

  describe("the name-sync line (Device.SyncName)", () => {

    // Stand devices on one controller double, whose logger carries a prefix over the one recorder, and read the name-sync lines each logger wrote.
    const nameSyncLines = (userOptions: string[], macs: string[] = [SENSOR_MAC]): string[] => {

      const store = new TestStateStore(makeProtectState({ sensors: macs.map((mac) => makeSensorConfig({ id: "sensor-" + mac, mac })) }));
      const { controller, logEntries, nvr } = makeTestNvr({ controllerPrefix: "Test Controller", mqtt: true, store, userOptions });

      controllers.push(controller);

      for(const mac of macs) {

        new TestBaseDevice(nvr as unknown as ProtectNvr, makeTestAccessory("Test Sensor", mac),
          new TestSensorProjection("sensor-" + mac, store) as unknown as Sensor).configureHintsFor();
      }

      return logEntries.filter(({ level }) => level === "info").map(formatLogEntry).filter((line) => line.includes("name sync"));
    };

    test("the defaults write no line", () => {

      assert.deepEqual(nameSyncLines([]), [], "no level differs from the catalog default");
    });

    test("a global entry writes the plugin's line, once across devices, and no other", () => {

      assert.deepEqual(nameSyncLines(["Enable.Device.SyncName"], [ SENSOR_MAC, SECOND_SENSOR_MAC ]), ["Protect name sync enabled."]);
    });

    test("a controller entry writes the controller's line, once across devices", () => {

      assert.deepEqual(nameSyncLines(["Enable.Device.SyncName." + CONTROLLER_MAC], [ SENSOR_MAC, SECOND_SENSOR_MAC ]), ["Test Controller: Protect name sync enabled."]);
    });

    test("a device entry writes that device's line", () => {

      assert.deepEqual(nameSyncLines(["Enable.Device.SyncName." + SENSOR_MAC]), [DEVICE_PREFIX + ": Protect name sync enabled."]);
    });

    test("a device entry disabling beneath a global enable writes the device's disabled line", () => {

      assert.deepEqual(nameSyncLines([ "Enable.Device.SyncName", "Disable.Device.SyncName." + SENSOR_MAC ]), [DEVICE_PREFIX + ": Protect name sync disabled."]);
    });
  });

  describe("the custom name (Device.Name)", () => {

    // The option is scoped to the device alone, so each fixture addresses the carrier's own MAC, and the engine hands the hint the value it stored, trimmed at its edges.
    test("a custom name set on the device resolves into nameOverride", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Device.Name." + SENSOR_MAC + "=  Kitchen Sensor  "] });

      device = built.device;

      assert.equal(device.hints.nameOverride, "Kitchen Sensor", "the custom name resolves into the hint");
    });

    // An emoji alone is a name HomeKit's naming rules leave nothing of, so HBPU's custom-name rule counts it as no custom name and the device keeps its own name.
    test("a custom name HomeKit can carry nothing of resolves to no custom name", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Device.Name." + SENSOR_MAC + "=🙂"] });

      device = built.device;

      assert.equal(device.hints.nameOverride, null, "an emoji-only custom name resolves to null");
      assert.equal(loggedAt(built.logEntries, "info", "Custom HomeKit name set to"), false, "and no custom-name log fires for it");
    });

    test("an unset custom name resolves to no custom name", () => {

      const built = buildHintsDevice();

      device = built.device;

      assert.equal(device.hints.nameOverride, null, "no custom name resolves to null");
    });
  });

  describe("the duration overrides", () => {

    test("Enable.Motion.Duration.20 sets motionDuration to 20 and logs the deviation", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.Duration.20"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // The exact value is asserted so a no-op override (motionDuration staying at the default 10) fails loudly rather than passing vacuously.
      assert.equal(hints.motionDuration, 20, "the value-option override set motionDuration to 20");
      assert.ok(loggedAt(built.logEntries, "info", "Motion event duration set to 20 s."), "the motion-duration deviation log fired with the override value");

      // The sibling duration stays at its default, so the override is scoped to the one option.
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
    });

    test("Enable.Motion.OccupancySensor.Duration.120 sets occupancyDuration to 120 and logs the deviation", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor.Duration.120"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      assert.equal(hints.occupancyDuration, 120, "the value-option override set occupancyDuration to 120");
      assert.ok(loggedAt(built.logEntries, "info", "Occupancy event duration set to " + formatSeconds(120) + "."),
        "the occupancy-duration deviation log fired with the override value");

      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
    });
  });

  describe("the duration clamps", () => {

    test("Enable.Motion.Duration.1 clamps motionDuration up to 2 and logs the clamped value", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.Duration.1"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // The override sets the raw value to 1; the clamp floor (motionDuration >= 2) raises it to 2, and the deviation log (2 !== 10) reports the clamped value.
      assert.equal(hints.motionDuration, 2, "the sub-floor override clamped motionDuration up to 2");
      assert.ok(loggedAt(built.logEntries, "info", "Motion event duration set to 2 s."), "the deviation log reported the clamped value (2)");
    });

    test("Enable.Motion.OccupancySensor.Duration.1 clamps occupancyDuration up to 60 and logs the clamped value", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor.Duration.1"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // The override sets the raw value to 1; the clamp floor (occupancyDuration >= 60) raises it to 60, and the deviation log (60 !== 300) reports the clamped value.
      assert.equal(hints.occupancyDuration, 60, "the sub-floor override clamped occupancyDuration up to 60");
      assert.ok(loggedAt(built.logEntries, "info", "Occupancy event duration set to 1 min."), "the deviation log reported the clamped value (60)");
    });
  });

  describe("the constant fallback when the option is disabled", () => {

    // These cases exercise the `?? PROTECT_MOTION_DURATION` / `?? PROTECT_OCCUPANCY_DURATION` constant fallbacks (in configureHints, device.ts) distinctly from the
    // value-option-defaultValue path the defaults case covers. A value-centric duration option defaults true with a registered defaultValue, so at no userOptions
    // getFeatureNumber returns that defaultValue (10 / 300) DIRECTLY and the `??` fallback is never reached. Disabling the option makes getFeatureNumber return null
    // (verified: Disable.Motion.Duration and Disable.Motion.OccupancySensor.Duration both resolve getInteger to null), so the `??` falls through to the PROTECT_*
    // constant - which happens to equal the same default value, so no deviation log fires (the resolved duration equals PROTECT_*_DURATION). Asserting the exact value
    // here keeps the constant-fallback branch non-vacuous: a swap of the fallback constant would change the resolved value and fail loudly.

    test("Disable.Motion.Duration falls back to PROTECT_MOTION_DURATION (10) and fires no deviation log", () => {

      const built = buildHintsDevice({ userOptions: ["Disable.Motion.Duration"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // getFeatureNumber returns null for the disabled option, so the `?? PROTECT_MOTION_DURATION` fallback resolves to 10; 10 equals the default, so no deviation log
      // fires.
      assert.equal(hints.motionDuration, 10, "the disabled-option path falls back to PROTECT_MOTION_DURATION (10)");
      assert.equal(loggedAt(built.logEntries, "info", "Motion event duration set to"), false, "no motion-duration deviation log (the fallback equals the default)");

      // The sibling duration stays at its own (value-option-defaultValue) default, so the disable is scoped to the one option.
      assert.equal(hints.occupancyDuration, 300, "occupancyDuration stays at its default");
    });

    test("Disable.Motion.OccupancySensor.Duration falls back to PROTECT_OCCUPANCY_DURATION (300) and fires no deviation log", () => {

      const built = buildHintsDevice({ userOptions: ["Disable.Motion.OccupancySensor.Duration"] });

      device = built.device;

      const hints: Readonly<ProtectHints> = device.hints;

      // getFeatureNumber returns null for the disabled option, so the `?? PROTECT_OCCUPANCY_DURATION` fallback resolves to 300; 300 === the default, so no log fires.
      assert.equal(hints.occupancyDuration, 300, "the disabled-option path falls back to PROTECT_OCCUPANCY_DURATION (300)");
      assert.equal(loggedAt(built.logEntries, "info", "Occupancy event duration set to"), false,
        "no occupancy-duration deviation log (the constant fallback equals the default)");

      assert.equal(hints.motionDuration, 10, "motionDuration stays at its default");
    });
  });
  /* The list-read wrapper (getFeatureList), which every picker-shaped option resolves through. Four readings have to stay apart from one another, and only the last two
   * of them are the engine's own: an option DISABLED anywhere in the hierarchy selects nothing; an option enabled with NO stored value keeps the meaning a bare enable
   * has always had and resolves the registered default; an option carrying an EXPLICIT EMPTY payload is the selection the user emptied on purpose and resolves to
   * nothing at all; and a stored value the device does not offer drops rather than falling back to anything. Collapsing any pair of those would either lose a user's
   * deliberate choice or invent one they never made.
   */
  describe("the multiple-choice list read (getFeatureList)", () => {

    // The types the carrier offers these reads, in the wire casing the controller reports them in.
    const DOMAIN = [ "face", "person", "vehicle" ];

    test("a disabled option selects nothing", () => {

      const built = buildHintsDevice({ userOptions: ["Disable.Motion.OccupancySensor"] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [], "an option turned off selects nothing at all");
    });

    // The unconfigured case belongs to the ENGINE's own resolution rather than to the wrapper's fallback, and it lands on the disabled reading here because this option
    // is off by default: a camera nobody asked for an occupancy sensor on carries no selection at all, and the registered default is the pre-fill for when they do.
    test("an unconfigured option selects nothing, because it is off by default", () => {

      const built = buildHintsDevice();

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [], "an option nobody enabled resolves through the engine as disabled");
    });

    test("an option enabled with no stored value resolves the registered default", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor"] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [ "face", "person" ], "a bare enable keeps the meaning it has always had");
    });

    test("an explicit empty payload resolves the empty selection rather than the default", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor="] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [], "the user emptied the selection, so nothing is selected");
    });

    test("a stored value matches the domain without regard to casing and answers in the domain's spelling", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor=PERSON,Vehicle"] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [ "person", "vehicle" ], "both entries match and come back in the domain's casing");
    });

    test("a stored value the domain does not carry drops rather than falling back", () => {

      const built = buildHintsDevice({ userOptions: ["Enable.Motion.OccupancySensor=package"] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [], "an unoffered value selects nothing, and the default does not stand in for it");
    });

    /* The overlay branch, asserted with a SCOPE-DIVERGENT fixture written in the retired per-type grammar. The controller subtracts
     * face and the camera adds vehicle, so the overlay's answer and the engine's
     * post-translation reading of the same configuration genuinely differ - a rewrite composed without topology reads each scope against the global level alone. A
     * wrapper that quietly fell through to the engine's reading would answer the camera's own composition and fail this row; a single-scope fixture resolves the same
     * way down either path and could not tell them apart.
     */
    test("the overlay answers a controller-plus-device retired composition, where the engine's own reading differs", () => {

      const built = buildHintsDevice({ userOptions: [ "Enable.Motion.OccupancySensor." + CONTROLLER_MAC, "Disable.Motion.OccupancySensor.Face." + CONTROLLER_MAC,
        "Enable.Motion.OccupancySensor.Vehicle." + SENSOR_MAC ] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [ "person", "vehicle" ],
        "the overlay composes the controller's subtraction with the device's addition");
      assert.equal(device.getFeatureValue("Motion.OccupancySensor"), "person",
        "the engine's own post-translation reading of the same configuration inherits the controller's composition alone, missing the camera's own addition - which " +
        "is what makes this row tell the two paths apart");
    });

    /* The overlay's empty answer, asserted with a fixture in the same retired per-type grammar, where the engine's own reading selects something. The controller
     * enables the option and subtracts face, and the device subtracts person, so the overlay composes the empty selection while the engine's post-translation reading
     * inherits the controller's composition alone and answers person. A wrapper that fell through to the engine on an empty overlay answer would select person here
     * and fail this row.
     */
    test("an overlaid empty selection stays empty, where the engine's own reading selects something", () => {

      const built = buildHintsDevice({ userOptions: [ "Enable.Motion.OccupancySensor." + CONTROLLER_MAC, "Disable.Motion.OccupancySensor.Face." + CONTROLLER_MAC,
        "Disable.Motion.OccupancySensor.Person." + SENSOR_MAC ] });

      device = built.device;

      assert.deepEqual(device.getFeatureList("Motion.OccupancySensor", DOMAIN), [],
        "the overlay composes the device's subtraction over the controller's, leaving nothing selected");
      assert.equal(device.getFeatureValue("Motion.OccupancySensor"), "person",
        "the engine's own post-translation reading inherits the controller's composition alone, which is what tells the kept empty selection from a fallback");
    });
  });
});
