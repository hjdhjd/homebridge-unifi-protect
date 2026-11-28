/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * platform.ts: homebridge-unifi-protect platform class.
 */
import type { API, DynamicPlatformPlugin, Logging } from "homebridge";
import { APIEvent, AccessoryPersistence, FeatureOptions, FfmpegCodecs, Perms, RtpPortAllocator, addressListingForm, createMqttClient, debugGatedLog, execProcessFactory,
  formatErrorMessage, livestreamProcessFactory, notResponding, recordingProcessFactory, rtpDemuxerFactory, streamingProcessFactory,
  systemClock } from "homebridge-plugin-utils";
import type { Clock, ExecProcessFactory, HomebridgePluginLogging, LivestreamProcessFactory, Nullable, RecordingProcessFactory, RetiredTranslation, RtpDemuxerFactory,
  StreamingProcessFactory } from "homebridge-plugin-utils";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings.ts";
import type { ProtectAccessory, ProtectPlatformConfig } from "./types.ts";
import { featureOptionCategories, featureOptions } from "./options.ts";
import type { ProtectBase } from "./devices/device-base.ts";
import { ProtectNvr } from "./nvr/nvr.ts";
import type { ProtectOptions } from "./options.ts";
import type { StreamingDelegateFactory } from "./media/stream-delegate.ts";
import { carriesTierStack } from "./media/stream-tier-policy.ts";
import ffmpegPath from "ffmpeg-for-homebridge";
import { streamingDelegateFactory } from "./media/stream.ts";
import { translateRetiredOptions } from "./options-retired.ts";

// Whether a configured entry is an object, which an entry has to be before anything in it can be read. A hand edit can leave anything in the list, and the type the
// configuration is read through cannot say so, so the check takes the entry as unknown.
function isObject(entry: unknown): entry is object {

  return (typeof entry === "object") && (entry !== null);
}

// What an accessory's claim holds: the owner whose verdict answers for it.
type ProtectAccessoryOwner = Pick<ProtectBase, "isAvailable">;

// The Homebridge dynamic platform plugin for UniFi Protect. Owns FFmpeg capability detection, the RTP port allocator, and the per-controller ProtectNvr
// instances the plugin manages.
export class ProtectPlatform implements DynamicPlatformPlugin {

  public accessories: ProtectAccessory[];
  public readonly api: API;

  // Whether the host's HAP-NodeJS carries the multi-tier camera stack, read once at construction, since the host's HAP-NodeJS cannot change while the plugin runs.
  public readonly carriesTierStack: boolean;
  // The owner standing behind each accessory, keyed by accessory UUID, held from the end of the owner's configure until the accessory is removed. A restored accessory
  // with no entry has nothing maintaining its values.
  readonly #claims = new Map<string, ProtectAccessoryOwner>();
  public readonly clock: Clock;
  private _codecSupport: Nullable<FfmpegCodecs> = null;
  public readonly config: ProtectOptions;
  private readonly controllers: ProtectNvr[];
  public readonly execProcessFactory: ExecProcessFactory;
  public readonly featureOptions: FeatureOptions;
  public readonly livestreamProcessFactory: LivestreamProcessFactory;
  public readonly log: Logging;
  public readonly mqttFactory: typeof createMqttClient;
  public readonly persistence: AccessoryPersistence;
  public readonly pluginLog: HomebridgePluginLogging;
  public readonly recordingProcessFactory: RecordingProcessFactory;
  public readonly retiredTranslation: RetiredTranslation;
  public readonly rtpDemuxerFactory: RtpDemuxerFactory;
  public readonly rtpPorts: RtpPortAllocator;
  public readonly streamingDelegateFactory: StreamingDelegateFactory;
  public readonly streamingProcessFactory: StreamingProcessFactory;

  // Homebridge constructs the platform with three arguments. The fourth is a suite's, handing over the factory every controller builds its MQTT client through.
  constructor(log: Logging, config: ProtectPlatformConfig | undefined, api: API, { mqttFactory = createMqttClient }: { mqttFactory?: typeof createMqttClient } = {}) {

    this.accessories = [];
    this.api = api;
    this.carriesTierStack = carriesTierStack(api.hap);
    this.clock = systemClock;
    this.controllers = [];

    // Every change to what Homebridge's accessory cache holds for our accessories is reported here, and the changes each save window gathers reach the cache in one
    // write. It is built ahead of the controllers, whose devices report through it from their first configure pass.
    this.persistence = new AccessoryPersistence({ api, clock: this.clock, platformName: PLATFORM_NAME, pluginIdentifier: PLUGIN_NAME });

    /* The configured options as the engine should see them. A configuration written for an earlier version of this plugin can name options the current catalog does not
     * declare, and several of those shapes are not merely stale - read through that catalog they decompose into values of the very options that supersede them. The
     * translation rewrites each such shape into the current grammar before the engine is built, and carries the runtime overlay that gives each family still needing
     * it its exact historic meaning. The overlay reads the translation it was built with, not this.config.options, which keeps the raw entries as they were written.
     */
    const retiredTranslation = translateRetiredOptions(config?.options ?? []);

    this.execProcessFactory = execProcessFactory;
    this.featureOptions = new FeatureOptions(featureOptionCategories, featureOptions, [...retiredTranslation.configuredOptions]);
    this.livestreamProcessFactory = livestreamProcessFactory;
    this.log = log;
    this.mqttFactory = mqttFactory;

    // Say once that a translation happened, and where the permanent fix is. It is a warning rather than an informational line because the translation is exact but
    // in-memory: the configuration on disk still speaks the older grammar until a settings save rewrites it.
    if(retiredTranslation.translated.length) {

      this.log.warn("Feature option entries from an earlier version of this plugin were translated automatically at startup. Open the plugin settings in the " +
        "Homebridge UI to migrate your configuration permanently.", { entries: retiredTranslation.translated });
    }

    // Say once that this Homebridge carries native HomeKit streaming, which every camera it suits then uses with nothing for the user to set.
    if(this.carriesTierStack) {

      this.log.info("Homebridge supports native HomeKit streaming. HEVC cameras will use it.");
    }

    // The plugin-side logging root. Debug is gated at global scope and emitted through warn; the other levels route to the Homebridge logger, which formats each
    // line once at the sink. Per-device and per-controller loggers derive from this root through prefixedLog with scope predicates of their own, so the sink wiring
    // lives here and nowhere else; this.log stays the raw Homebridge logger for direct platform-level output.
    this.pluginLog = debugGatedLog(this.log, () => this.testDebug({}));
    this.recordingProcessFactory = recordingProcessFactory;
    this.retiredTranslation = retiredTranslation;
    this.rtpDemuxerFactory = rtpDemuxerFactory;
    this.rtpPorts = new RtpPortAllocator();
    this.streamingDelegateFactory = streamingDelegateFactory;
    this.streamingProcessFactory = streamingProcessFactory;

    // The FFmpeg path, resolved from the feature option with the legacy configuration property as the transition fallback. An option that is enabled but left empty
    // counts as absent, so an emptied field falls through to the bundled build rather than launching an empty executable name.
    const ffmpegExec = this.featureOptions.value("Video.FFmpeg.Path");

    // Plugin options into our config variables.
    this.config = {

      // A hand edit can leave anything under controllers, and a value that is not a list names no controller at all.
      controllers: Array.isArray(config?.controllers) ? config.controllers : [],
      debugAll: config?.debug === true,
      options: config?.options ?? [],
      ringDelay: config?.ringDelay ?? 0,
      verboseFfmpeg: config?.verboseFfmpeg === true,
      videoProcessor: (ffmpegExec?.length ? ffmpegExec : undefined) ?? config?.videoProcessor ?? ffmpegPath ?? "ffmpeg"
    };

    // We need a UniFi Protect controller configured to do anything.
    if(!this.config.controllers.length) {

      this.log.info("No UniFi Protect controllers have been configured.");

      return;
    }

    // Debugging - most people shouldn't enable this.
    this.pluginLog.debug("Debug logging on. Expect a lot of data.");

    // Debug FFmpeg.
    if(this.config.verboseFfmpeg || this.featureOptions.test("Log.FFmpeg")) {

      this.log.info("Verbose logging of video streaming sessions enabled. Expect a lot of data.");
    }

    /* The first entry at each listed address, keyed by its listing form, and whether a later entry repeating it has been reported. A controller is reached by its
     * address, so the first entry at an address is the one we read, and every later entry there is skipped ahead of the checks below, with one warning per address
     * however many entries repeat it. The listing form is HBPU's listed-address rule, the one the settings page reads its controller list through, so the page and
     * the plugin agree on which entry at an address is the first. An address the rule gives no form never repeats another.
     *
     * An address is read trimmed. The rule already compares addresses that way while unifi-protect refuses an address with spaces around it, so an entry padded by
     * hand is the controller its trimmed address names, and the listing form, the repeat warning, the connection, the request-health match and the log prefix all
     * read that one form. The entry is read as a copy carrying the trimmed address, because the entry itself is Homebridge's own configuration object.
     */
    const firstEntries = new Map<string, { address: string; warned: boolean }>();

    // Loop through each configured NVR and instantiate it.
    for(const entry of this.config.controllers) {

      // An entry that is not an object carries nothing to start.
      if(!isObject(entry)) {

        continue;
      }

      // The type cannot say that a hand edit left the address something other than a string, so the trim asks before it reads one.
      const controllerConfig = (typeof entry.address === "string") ? { ...entry, address: entry.address.trim() } : entry;
      const form = addressListingForm(controllerConfig.address);

      if(form !== null) {

        const first = firstEntries.get(form);

        if(first) {

          if(!first.warned) {

            first.warned = true;
            this.log.warn("The controller %s is listed more than once in the plugin configuration. Only its first entry is used. Saving that controller in the plugin " +
              "settings removes the extra entries.", first.address);
          }

          continue;
        }

        firstEntries.set(form, { address: controllerConfig.address, warned: false });
      }

      // We need an address, or there's nothing to do. A hand edit can leave the field any type, and a value that is not a string is no address at all.
      if((typeof controllerConfig.address !== "string") || !controllerConfig.address) {

        this.log.info("No host or IP address has been configured.");

        continue;
      }

      // We need login credentials or we're skipping this one.
      if(!controllerConfig.username || !controllerConfig.password) {

        this.log.info("No UniFi Protect login credentials have been configured.");

        continue;
      }

      this.controllers.push(new ProtectNvr(this, controllerConfig));
    }

    // Avoid a prospective race condition by waiting to configure our controllers until Homebridge is done loading all the cached accessories it knows about, and calling
    // configureAccessory() on each.
    api.on(APIEvent.DID_FINISH_LAUNCHING, () => void this.launchControllers());
  }

  // The host's probed FFmpeg capabilities. Established exactly once, when launchControllers() completes a successful probe, and read-only thereafter. Every consumer
  // (streaming, recording, snapshots) runs only after a controller has logged in - which happens after the probe - so the value is always present by the time it is read;
  // the guard narrows the nullable backing and turns a would-be access-before-probe into a clear error rather than an undefined-property dereference.
  public get codecSupport(): FfmpegCodecs {

    if(!this._codecSupport) {

      throw new Error("The FFmpeg codec capabilities were accessed before they were probed.");
    }

    return this._codecSupport;
  }

  // This gets called when homebridge restores cached accessories at startup. Device discovery does the significant work, and all this does beyond tracking the accessory
  // is tell HomeKit the truth until then: whatever the feature options read, so a plugin disabled globally leaves its restored accessories refusing and registered.
  public configureAccessory(accessory: ProtectAccessory): void {

    // Add this to the accessory array so we can track it.
    this.accessories.push(accessory);

    this.answerUnclaimed(accessory);
  }

  /* Record the owner that has taken over an accessory, whose verdict answers for it from here on. Each owner claims at the end of its configure, so an accessory goes on
   * refusing until the setup behind it has finished. A later owner built on the same accessory replaces the earlier one.
   */
  public claimAccessory(accessory: ProtectAccessory, owner: ProtectAccessoryOwner): void {

    this.#claims.set(accessory.UUID, owner);
  }

  // Whether an owner has taken an accessory over, which a controller reads to tell an accessory it serves from one restored with nothing behind it.
  public isAccessoryClaimed(accessory: ProtectAccessory): boolean {

    return this.#claims.has(accessory.UUID);
  }

  // Let go of a removed accessory's owner, so its claim cannot answer for an accessory of the same identity added later in this run.
  public releaseAccessory(accessory: ProtectAccessory): void {

    this.#claims.delete(accessory.UUID);
  }

  /* Answer for a restored accessory until an owner takes it over. A value restored from the cache is one nobody can vouch for yet and a write has nothing behind it to
   * reach, so every characteristic refuses a read and every one HomeKit can write refuses the write until its accessory is claimed. From then on each follows its owner's
   * verdict, answering the value it holds and taking the value written. Following the owner is what makes this right rather than merely cautious: a characteristic an
   * owner binds late, or only ever writes, stays on these handlers after the claim, and a handler that only refused would leave it refusing forever. Where an owner binds
   * a handler of its own, that one replaces this and nothing here is consulted again.
   *
   * What stays out: the information service's values are static identity, and so are the names HomeKit reads and the user edits, which stay answerable and writable
   * whatever else is true. HAP serves the characteristics of the services a camera controller owns through handlers of its own, which a handler here would displace,
   * leaving a restored controller unable to answer them once registered; the exception is StreamingStatus, which HAP only ever writes, and which is how a restored camera
   * with nothing else to refuse shows No Response before its controller is registered. A characteristic HomeKit cannot write takes no write handler, because HAP's own
   * writes to one, StatusActive on a camera's sensors among them, arrive through the same entry point and must land whatever the accessory is answering.
   *
   * The services the multi-tier camera stack's controller owns stay out by the same rule, each named only where the host's HAP-NodeJS carries it, since a released
   * HAP-NodeJS carries none of them. The operating-mode services stay out for a reason of their own: HAP-NodeJS serves the camera-wide operating-mode service through no
   * handler of its own, as it serves the camera's own operating-mode service, and a handler here would refuse a write of HomeKit Camera Active while the owner reads
   * unavailable, leaving the camera unable to be switched on or off while it is away.
   */
  private answerUnclaimed(accessory: ProtectAccessory): void {

    const { Characteristic: { ConfiguredName, Name, StreamingStatus }, HapStatusError, Service } = this.api.hap;
    const answering = notResponding({ errorClass: HapStatusError, unavailable: () => !this.#claims.get(accessory.UUID)?.isAvailable });
    const tierServices = [ "CameraBufferManagement", "CameraCapabilities", "CameraClientCertificateManagement", "CameraGlobalOperatingMode", "CameraKeyManagement",
      "CameraMotionZones", "CameraMultiTierRTPStreamManagement", "CameraWebRTCStreamManagement" ] as const;
    const controllerServices = [ Service.CameraRecordingManagement, Service.CameraRTPStreamManagement, Service.CameraOperatingMode, Service.DataStreamTransportManagement,
      Service.Microphone, Service.Speaker, ...tierServices.filter((name) => name in Service).map((name) => Service[name]) ].map(({ UUID }) => UUID);

    for(const service of accessory.services.filter(({ UUID }) => UUID !== Service.AccessoryInformation.UUID)) {

      const ownedByController = controllerServices.includes(service.UUID);

      for(const characteristic of service.characteristics) {

        if([ ConfiguredName.UUID, Name.UUID ].includes(characteristic.UUID) || (ownedByController && (characteristic.UUID !== StreamingStatus.UUID))) {

          continue;
        }

        characteristic.onGet(answering(() => characteristic.value));

        if(characteristic.props.perms.includes(Perms.PAIRED_WRITE)) {

          characteristic.onSet(answering(() => undefined));
        }
      }
    }
  }

  // Launch our configured controllers once all accessories have been loaded. Once we do, they will sustain themselves.
  private async launchControllers(): Promise<void> {

    // First things first - ensure we've got a working video processor before we do anything else. The probe runs the full FFmpeg capability detection and returns a
    // populated, immutable FfmpegCodecs value object on success, or null when probing fails. We run it without a cancellation signal: the platform has no shutdown
    // controller, and probing happens once at launch, before any controller is brought up.
    const codecs = await FfmpegCodecs.probe({ clock: this.clock, ffmpegExec: this.config.videoProcessor, log: this.log,
      verbose: this.featureOptions.test("Log.FFmpeg") || this.config.verboseFfmpeg });

    if(!codecs) {

      this.log.error("This plugin requires a working version of FFmpeg. " +
        "If you need to specify a path to your FFmpeg, you can do so under 'Settings | Additional Settings' in the plugin configuration webUI.");

      return;
    }

    this._codecSupport = codecs;

    // Iterate through all our controllers and startup.
    for(const controller of this.controllers) {

      /* Login to the Protect controller. A rejection that floats ends Homebridge, or a child bridge, for everyone, so each controller's login answers for itself here. A
       * login rejected past connect stops this controller until a restart, because what login had already stood up would otherwise run on half-started: every loop, timer
       * and connection ends through the sequence Homebridge's own shutdown runs, and the accessories stay and refuse. The line comes first, so it stands on the log
       * however long the stop takes. A rejection once the controller's signal has aborted is our own teardown rather than something to report. The stop says its own
       * failure and never rejects, so it costs this controller alone.
       */
      void controller.login().catch(async (error: unknown): Promise<void> => {

        if(controller.signal.aborted) {

          return;
        }

        controller.log.error("Unable to finish starting the Protect controller: %s. Stopping it until Homebridge is restarted.", formatErrorMessage(error));

        await controller.shutdown();
      });
    }
  }

  /* The one debug gate. Whether a debug line speaks is resolved per call at the caller's own scope - a device-suffixed Log.Debug entry turns on one camera, a
   * controller-suffixed entry one controller and everything it manages, a bare entry everything - with the hand-edited legacy debug property honored as the global
   * fallback. Emission belongs to the composed loggers, which route a gated debug line through warn rather than debug so plugin-level debug output stays visible
   * regardless of whether Homebridge itself runs with its own debug flag.
   */
  public testDebug(context: { controller?: string; device?: string }): boolean {

    return this.config.debugAll || this.featureOptions.test("Log.Debug", context.device, context.controller);
  }
}
