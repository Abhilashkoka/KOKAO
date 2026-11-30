import { isFreeVideoTenant, isStockOnlyVideo, FreeVideoPolicyError } from "../freeVideoPolicy";
import { applyPromoTextOverlays } from "./promoOverlays";
import {
  db,
  isPromptVariantKey,
  videoGenerationsTable,
  assetProvenanceTable,
  charactersTable,
  characterOutfitsTable,
  tenantsTable,
  type AssetProvenance,
  type VideoGeneration,
  type VideoJobOptions,
  type VideoStoryboard,
  type VideoStoryboardScene,
  type VideoGenerationErrorHistoryEntry,
  type LocalizedDubResult,
  type VideoPriceCriteria,
} from "@workspace/db";
import { createHash } from "node:crypto";
import { mkdtemp, readFile as readLocalFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { ObjectStorageService, ObjectNotFoundError } from "../objectStorage";
import { validateGuidedFootageReuse } from "./guidedFootageReuse";
import { applyGuidedFinishing, planGuidedFinishing } from "./guidedAudioMix";
import { getUsage, recordUsage } from "../usage";
import {
  usageAccountingParams,
  computeVideoCostPaise,
  computeImageCostPaise,
  isVideoModelPriced,
  elevenLabsCreditReservationCeiling,
  elevenLabsCreditsToPaise,
  getAiCostConfig,
} from "../aiCost";
import { computeDisplayPaise, getAiSpendConfig } from "../aiSpend";
import { refundCredits, spendCredit } from "../credits";
import {
  actualChargePaise,
  exactChargePaise,
  executeWalletProviderOperation,
  getVideoJobWalletChargesPaise,
  isWalletFunded,
  reconcileVideoJobWalletCost,
  refundFailedVideoJobWallet,
  refundWallet,
  reservationFromRow,
  reserveWallet,
  reserveVideoJobWalletTopUp,
  videoJobWalletReservations,
  settleWalletDurably,
  settleWalletProviderOperationDurably,
  buildVideoDeliveryBillingItems,
  reconcileVideoDeliveryBillingManifest,
  finalizeVideoDeliveryBillingAndSuccess,
  allVideoBillingChainReservationIds,
  type WalletReservation,
} from "../wallet";
import { logger } from "../logger";
import { recordServerEvent } from "../analytics";
import {
  recordStudioLipSyncEvent,
  studioLipSyncWorkflow,
} from "./studioLipSyncAnalytics";
import { ImageGenProviderError } from "../imageGen";
import {
  generateVideo,
  hasNativeSynchronizedAudio,
  getVideoGenProviderDef,
  getVideoGenSelection,
  resolveVideoGenApiKey,
  resolveLipSyncModelRef,
  VideoGenNotConfiguredError,
  VideoGenProviderError,
  VideoModelResolutionError,
} from "./index";
import {
  withVideoProviderTaskStore,
  type VideoProviderTaskStore,
} from "./providerTaskContext";
import { generateLipSyncWithReplicate } from "./providers/replicate";
import { prepareLipSyncSource, MIN_USABLE_HEIGHT } from "./lipSyncSource";
import { synthesizeNarration, splitIntoSentences } from "./topicVideo/narration";
import { buildWav, parseWav } from "./topicVideo/narration";
import {
  conservativeSpeechDurationSeconds,
  audioDurationReservationSeconds,
  speechDurationReservationSeconds,
  probeAudioDurationSeconds,
  wavDurationSeconds,
} from "../audioDuration";
import { composeTopicVideo } from "./topicVideo/compose";
import {
  generateBrollStills,
  animateBrollStills,
  privacySafeGeneratedVisualPrompt,
} from "./topicVideo/aiBroll";
import {
  OPENROUTER_INPUT_IMAGE_PRIVACY_CODE,
  OpenRouterInputImagePrivacyError,
} from "./providers/openrouter";
import {
  isAtlasReferenceModel,
  isAtlasWanReferenceModel,
} from "./providers/atlascloud";
import {
  createAtlasAsset,
  deleteAtlasAsset,
  isAtlasPredictionTerminal,
  resolveAtlasAssetsKey,
  waitForAtlasAsset,
} from "../atlascloud/assets";
import { approvedGuidedReferenceUrls } from "../characterAssets";
import { assertHybridStoryBeatPlan, planHybridStoryBeats } from "./hybridStory";
import {
  appendEndCard,
  fitScreenDemoClip,
  renderEndCard,
  resolveScreenDemoScript,
  ScreenDemoInputError,
} from "./screenDemo";
import { renderSlideshow, extractPosterFrame, expectedSlideshowDurationSec } from "./slideshow";
import {
  normalizeVideo,
  mixMusicIntoVideo,
  fitImageToAspect,
  applyAppWatermarkToVideo,
  loopVideoPlateToDuration,
  concatClips,
} from "./postprocess";
import { composeApprovedStillAudioClip, composeCharacterDialogue, probeNarrationWavDurationSec, trimCharacterDialogueClipStrict } from "./characterDialogueCompose";
import { planAudioFit } from "../localization/dub";
import { probeDurationSec, runFfmpeg } from "./slideshow";
import { actualClipDuration, preserveLipSyncTail, measuredSceneTimeline } from "./renderTimeline";
import {
  characterDialogueStoryboard,
  lipSyncSourcePlatePrompt,
} from "./characterDialogue";
import { getPlan, getPlanLimits } from "../plans";
import { generateMusicBed, MUSICGEN_MODEL, musicGenDurationSec } from "./musicGen";
import { loadVideoBranding } from "./branding";
import { applyBrandOutro, verifyFrozenBrandOutro, type BrandOutroSnapshot } from "./brandOutro";
import { loadStyleGuidance } from "./referenceAnalyzer";
import { isFeatureEnabled, videoModeFeature } from "../featureFlags";
import { verifyRenderedVideo, verifyRepairedVideo, type VideoQaExpectations } from "./qaGate";
import {
  generateTopicVideo,
  planTopicStoryboard,
  prepareCharacterStoryStoryboard,
  renderTopicStoryboard,
  refreshEditedNarration,
  regenerateStoryboardPreview,
  guidedContinuityImages,
  rememberGuidedContinuityImage,
  synthesizeGuidedNarration,
  NARRATION_VOICES,
  type NarrationVoice,
  resolveNarrationVoice,
  type StockSourceChoice,
} from "./topicVideo";
import { loadFrozenReference } from "./topicVideo/referenceImages";
import { isSuppliedPlan } from "./topicVideo/suppliedPlan";
import { generateCharacterClip } from "./characterClip";
import {
  clipShotCount,
  clipStoryboardSource,
  clipStoryboardTotalSec,
  planClipStoryboard,
  polishStoryboardPrompts,
  renderClipStoryboard,
} from "./clipStoryboard";
import { hybridNarrationIsAggregateOwned, hybridRequiredUnits, videoJobUnits } from "./units";
import { motionPresetClause } from "./motionPrompt";
import {
  GUIDED_CAST_APPROVAL_REQUIRED_MESSAGE,
  guidedCastApprovalsMatch,
  guidedStorySceneImmutableInputsMatch,
  guidedBackdropFingerprint,
  guidedBackdropCoversEveryScriptScene,
  guidedStoryBackdropsAreApproved,
  guidedStoryStoryboard,
  effectiveGuidedBackdrop,
} from "./guidedStory";
import { guidedStoryboardReferenceError } from "./guidedReferencePrerequisites";
import {
  verifyFrozenAssetProvenance,
  type ImmutableProvenanceProof,
} from "../provenance";
import {
  requiresStrictFictionalProvenance,
} from "../provenancePolicy";
import {
  assertFrozenPersonalWanVideoConsent,
  isFrozenPersonalWanGuidedCast,
  PersonalLikenessVideoError,
} from "./personalLikenessVideo";
import { resolveModelOptions, videoModelMultiplier } from "./modelCatalog";
import {
  LATENT_SYNC,
  SYNC_LIPSYNC_2,
  lipSyncModelForQuality,
  portraitLipSyncModel,
  ALLOWED_LIP_SYNC_AUDIO_TYPES,
  ALLOWED_LIP_SYNC_IMAGE_TYPES,
  MAX_LIP_SYNC_AUDIO_BYTES,
} from "./lipSyncModels";
import type { SourceImage, VideoAspect } from "./types";
import { ASPECT_DIMENSIONS } from "./types";
import {
  orchestrateLocalizedDubFull,
  CueOverrunError,
  extractVoiceSampleWav,
  LocalizedDubInputError,
  type ApprovedDubCue,
} from "../localization/dub";
import { normalizeLocalizedNarrationSelection } from "./topicVideo/tts";
import {
  buildBrandVoiceTtsOperationKey,
  elevenLabsDubSourceVoice,
  resolveElevenLabsSpeechLanguage,
  isConfirmedVoiceCloneFailure,
  resolveVoiceCloneApiKey,
  getVoiceCloneProviderDef,
  speakWithClonedVoiceReceipt,
  type ClonedVoiceRef,
} from "../voiceClone";
import { getTextGenClient } from "../textGen";
import { parseModelJsonObject } from "../modelJson";
import {
  characterStoryPresenterBroll,
  presenterStoryboard,
  renderPresenterBroll,
  resolvePresenterBrollAssets,
  syncReviewedPresenterBroll,
  unaccountedPresenterBrollEvents,
} from "./presenterBroll";
import { compileCreativeBrief, lintStoryboardCreativeBrief } from "./creativeBrief";
import { storyboardComplianceError, complianceReportFor } from "../compliance/gates";
import { withComplianceVisual, withComplianceVoice } from "../compliance/prompt";
import { checkCompliance, derivedPromptTexts, describeFindings, type ComplianceText } from "../compliance/check";
import { thawCompliance } from "../compliance/profile";
import { regulatorShortName } from "../compliance/jurisdiction";
import { ComplianceConfigError, ComplianceUnavailableError } from "../compliance/errors";
import { runSemanticReview } from "../compliance/semantic";
import { videoPriceCriteria } from "./pricing";
import { atlasAssetRefsForOutfit } from "../characterAssets";
import { transcribeAudio } from "../asr";
import { meter, isDefinitiveProviderRejection, type MeterContext } from "../meter";
import type { MeterFundingSnapshot } from "../meterFunding";
import { refundFailedGuidedVideoCredits, settleVideoCredits } from "../videoCreditSettlement";
import { videoFundingSnapshot } from "./funding";
import {
  assessNativeAudioTranscript,
  guidedSpokenPhoneticText,
  guidedSpokenText,
  nativeAudioTranscriptDiagnostics,
  NativeAudioQualityError,
} from "./nativeAudioGate";

const NATIVE_AUDIO_VERIFICATION_ONLY_REASONS = new Set([
  "indic_cross_script_asr_recheck",
] as const);

function isNativeAudioVerificationOnlyRecovery(
  options: VideoJobOptions | null | undefined,
): boolean {
  const marker = options?.recovery?.verificationOnly;
  return marker?.version === 1 &&
    NATIVE_AUDIO_VERIFICATION_ONLY_REASONS.has(marker.reason);
}

/**
 * Executes one queued video_generations row to completion. Runs inside an
 * in-process background job (lib/backgroundJobs.ts) after the enqueue request
 * has already responded, so it persists every outcome — success or failure —
 * to its own row; clients poll GET /ai/video-jobs/{id}.
 *
 * Funding was reserved by the route BEFORE enqueueing (quota check or an
 * atomic credit debit), so this runner only settles: a usage row on success,
 * a credit refund on failure.
 */

/** Source images must fit provider payloads; same cap as reference images. */
const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
/** Music uploads: cap matches the audio transcription route's limit. */
const MAX_MUSIC_BYTES = 15 * 1024 * 1024;
/** Lip-sync base videos: big enough for a ~1 minute phone clip, small enough
 * to upload to the provider without minutes of dead transfer time. */
const MAX_SOURCE_VIDEO_BYTES = 100 * 1024 * 1024;
const ALLOWED_SOURCE_VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm"]);

/** Stable billing identity for a paid lip-sync dispatch in a durable video job. */
function lipSyncMeterContext(
  job: Pick<VideoGeneration, "id" | "tenantId" | "funding" | "options">,
  operation: string,
): MeterContext {
  return {
    tenantId: job.tenantId,
    refKind: "videoJob",
    refId: String(job.id),
    // Video jobs are legacy-funded (quota, wallet, or the old credit rail).
    // Older rows predate the persisted rail; quota is the historical default.
    funding: videoFundingSnapshot(job),
    operationKey: `videoJob:${job.id}:${operation}`,
  };
}

function videoMeterContext(
  job: Pick<VideoGeneration, "id" | "tenantId" | "funding" | "options">,
  operation: string,
): MeterContext {
  return {
    tenantId: job.tenantId,
    refKind: "videoJob",
    refId: String(job.id),
    // Video jobs are legacy-funded (quota, wallet, or the old credit rail).
    // Older rows predate the persisted rail; quota is the historical default.
    funding: videoFundingSnapshot(job),
    operationKey: `videoJob:${job.id}:${operation}`,
  };
}
/** Narration WAV parked between planning and approval; a few minutes of 24kHz
 * mono is well under this, and it is our own file rather than an upload. */
const MAX_NARRATION_BYTES = 60 * 1024 * 1024;
/** How long an unreviewed storyboard is held before it is swept and refunded.
 * A day is long enough to come back to tomorrow and short enough that reserved
 * credits are not parked indefinitely. */
export const STORYBOARD_TTL_MS = 24 * 60 * 60 * 1000;
/** Free preview re-rolls per storyboard, expressed per scene. Previews are not
 * billed, so this is the abuse ceiling on authenticated image generation — two
 * tries per scene is enough to fix a bad prompt without being an open tap. */
export const STORYBOARD_REGENERATIONS_PER_SCENE = 2;

/** Final output bytes only. A final checkpoint already contains its outro. */
export async function appendFrozenBrandOutro(
  buffer: Buffer,
  snapshot: BrandOutroSnapshot | null | undefined,
  tenantId: number,
  alreadyFinal: boolean,
): Promise<Buffer> {
  if (alreadyFinal || !snapshot?.enabled) return buffer;
  return applyBrandOutro(buffer, snapshot, tenantId);
}

function frozenBrandOutro(options: VideoJobOptions | null | undefined): BrandOutroSnapshot | undefined {
  return (options as (VideoJobOptions & { brandOutro?: BrandOutroSnapshot }) | null | undefined)?.brandOutro;
}

const objectStorageService = new ObjectStorageService();

export function imageProviderFailureMessage(
  error: ImageGenProviderError,
  storyboard: VideoStoryboard | null | undefined,
): string {
  const total = storyboard?.scenes.length ?? 0;
  const saved = storyboard?.scenes.filter((scene) => Boolean(scene.previewPath)).length ?? 0;
  const progress =
    total > 0 && saved > 0
      ? ` ${saved} of ${total} storyboard images were saved and will be reused when you retry.`
      : "";
  if (error.status === 402) {
    return `AI provider failure: the backup image provider could not fund the remaining image requests.${progress}`;
  }
  if (error.status === 429 || error.status === 503 || /\bE003\b|high demand|rate limit/i.test(error.message)) {
    return `AI provider failure: the image provider is temporarily overloaded.${progress}`;
  }
  return `AI provider failure: an image provider could not complete the remaining storyboard images.${progress}`;
}

class VideoJobInputError extends Error {}

interface VideoProviderEvent {
  eventId?: string;
  provider: string;
  model: string;
  durationSec: number | null;
  requestBytes: number;
  label: string;
  costPaise: number | null;
  /** Request identity frozen with the provider receipt for retry settlement. */
  criteria?: VideoPriceCriteria;
  accounted?: boolean;
  /** Deferred-template units consumed by this operation. Absent keeps legacy event-count semantics. */
  unitWeight?: number;
  /** Sanitized async provider diagnostics; never output URLs or credentials. */
  providerTaskId?: string;
  providerRequestId?: string;
  providerReportedActualUsd?: number;
  videoTokens?: number;
}

export function normalizeLiveVideoProviderEvents(events: VideoProviderEvent[]): {
  deliveryEvents: VideoProviderEvent[];
  meteredEvents: VideoProviderEvent[];
} {
  const seen = new Set<string>();
  return {
    deliveryEvents: [...events],
    meteredEvents: events.filter((event) => {
      if (event.accounted) return false;
      const id = event.eventId?.trim();
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  };
}

function canonicalNoIdVideoEvent(event: VideoProviderEvent): string {
  return JSON.stringify([
    event.provider, event.model, event.durationSec, event.requestBytes,
    event.label, event.costPaise,
  ]);
}

function canonicalImmutableValue(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, normalize(child)]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function immutableVideoReceiptEqual(a: VideoProviderEvent, b: VideoProviderEvent): boolean {
  return a.provider === b.provider &&
    a.model === b.model &&
    a.durationSec === b.durationSec &&
    a.requestBytes === b.requestBytes &&
    a.label === b.label &&
    canonicalImmutableValue(a.criteria ?? null) === canonicalImmutableValue(b.criteria ?? null) &&
    a.costPaise === b.costPaise &&
    a.providerReportedActualUsd === b.providerReportedActualUsd &&
    a.videoTokens === b.videoTokens;
}

/**
 * Combines source-aware receipts before billing. A live result owns the
 * current attempt; unaccounted checkpoint copies of that result are stale
 * persistence evidence, while accounted recovery receipts are separate work.
 */
export function mergeLiveAndCheckpointProviderEvents(
  liveEvents: VideoProviderEvent[],
  checkpointEvents: VideoProviderEvent[],
): VideoProviderEvent[] {
  if (liveEvents.length === 0) return [...checkpointEvents];
  const liveById = new Map<string, VideoProviderEvent[]>();
  for (const event of liveEvents) {
    const id = event.eventId?.trim();
    if (id) liveById.set(id, [...(liveById.get(id) ?? []), event]);
  }
  const liveNoIds = new Set(liveEvents
    .filter((event) => !event.eventId?.trim())
    .map(canonicalNoIdVideoEvent));
  return [
    ...liveEvents,
    ...checkpointEvents.filter((event) => {
      if (event.accounted) return true;
      const id = event.eventId?.trim();
      return id
        ? !(liveById.get(id) ?? []).some((live) => immutableVideoReceiptEqual(live, event))
        : !liveNoIds.has(canonicalNoIdVideoEvent(event));
    }),
  ];
}

export function applyNormalizedVideoEventCosts(
  deliveryEvents: VideoProviderEvent[],
  meteredEvents: VideoProviderEvent[],
  costs: Array<number | null>,
): VideoProviderEvent[] {
  const computedById = new Map(meteredEvents.flatMap((event, index) =>
    event.eventId?.trim() ? [[event.eventId.trim(), costs[index] ?? null] as const] : []));
  const groups = new Map<string, VideoProviderEvent[]>();
  for (const event of deliveryEvents) {
    const id = event.eventId?.trim();
    if (id) groups.set(id, [...(groups.get(id) ?? []), event]);
  }
  return deliveryEvents.map((event) => {
    const id = event.eventId?.trim();
    const meteredIndex = meteredEvents.indexOf(event);
    const exactGroup = id && (groups.get(id) ?? []).every((candidate) =>
      candidate.provider === event.provider &&
      candidate.model === event.model &&
      candidate.durationSec === event.durationSec &&
      candidate.costPaise === event.costPaise);
    return {
      ...event,
      costPaise: id
        ? exactGroup && (event.costPaise === null || event.costPaise <= 0) && computedById.has(id)
          ? computedById.get(id)!
          : event.costPaise
        : meteredIndex >= 0 ? costs[meteredIndex]! : event.costPaise,
    };
  });
}

function jobVideoPriceCriteria(job: VideoGeneration, hasReferenceVideo = false): VideoPriceCriteria {
  // Provider dispatch reads these fields from the immutable snapshot. Receipt
  // pricing must do the same: a default-resolved job has modelId=null, so
  // re-resolving mutable catalog options here can select a generic price row.
  const frozen = job.options?.resolvedVideoModel;
  const model = frozen ?? resolveModelOptions(job.options, 5);
  return videoPriceCriteria({
    resolution: model.resolution,
    quality: model.quality,
    generateAudio: model.generateAudio,
    hasReferenceVideo,
  });
}

function durableCheckpointEvents(options: VideoGeneration["options"]): VideoProviderEvent[] {
  return [
    ...(options?.renderCheckpoint?.providerEvents ?? []),
    ...(options?.recovery?.rendered?.providerEvents ?? []),
    ...(options?.musicCheckpoint?.event ? [options.musicCheckpoint.event] : []),
    ...(options?.studioLipSync?.checkpoint?.event &&
    !options.studioLipSync.checkpoint.scenes?.length
      ? [options.studioLipSync.checkpoint.event]
      : []),
    ...(options?.studioLipSync?.checkpoint?.scenes?.flatMap((scene) =>
      scene.event ? [scene.event] : [],
    ) ?? []),
    ...(options?.guidedStoryIntrinsicLipSync?.checkpoint?.scenes.flatMap((scene) =>
      [scene.animationEvent, scene.lipSyncEvent].filter(
        (event): event is VideoProviderEvent => Boolean(event),
      )
    ) ?? []),
  ];
}

/** Mark only settled intrinsic receipts before a failed job can be recovered. */
export function markGuidedStoryIntrinsicEventsAccounted(
  options: VideoJobOptions,
  eventIds: ReadonlySet<string>,
): void {
  for (const scene of options.guidedStoryIntrinsicLipSync?.checkpoint?.scenes ?? []) {
    if (scene.animationEvent &&
        eventIds.has(scene.animationEvent.eventId?.trim() || scene.animationEvent.label)) {
      scene.animationEvent.accounted = true;
    }
    if (scene.lipSyncEvent &&
        eventIds.has(scene.lipSyncEvent.eventId?.trim() || scene.lipSyncEvent.label)) {
      scene.lipSyncEvent.accounted = true;
    }
  }
}

function previewCheckpointEvents(
  checkpoint: VideoStoryboardScene["previewCheckpoint"],
): VideoProviderEvent[] {
  if (!checkpoint) return [];
  const multi = checkpoint as typeof checkpoint & { events?: VideoProviderEvent[] };
  const events = [...(multi.events ?? [])];
  if (
    checkpoint.event &&
    !events.some((candidate) =>
      candidate.eventId === checkpoint.event!.eventId &&
      candidate.label === checkpoint.event!.label)
  ) {
    events.push(checkpoint.event);
  }
  return events;
}

function videoProviderEventId(job: VideoGeneration, label: string): string {
  const chainId =
    job.options?.recovery?.chainId ??
    job.options?.characterDialogue?.retry?.sourceJobId ??
    job.id;
  // A provider call made by a later child is a distinct paid operation. Reused
  // checkpoints carry their original event id and therefore still deduplicate.
  return `video-chain:${chainId}:${label}:job:${job.id}`;
}

async function requirePricedVideoCall(
  provider: string,
  model: string,
  durationSec: number,
  criteria: VideoPriceCriteria = videoPriceCriteria({}),
): Promise<void> {
  if (
    !(await isVideoModelPriced({
      provider,
      model,
      durationSec: Math.max(0.1, durationSec),
      variantCriteria: criteria,
    }).catch(() => false))
  ) {
    throw new VideoGenNotConfiguredError(
      `Video model ${provider}/${model} has no authoritative price. Configure its catalog price before generating.`,
    );
  }
}

/** A paid provider stage completed, but a later stage in the same job failed. */
class PartialVideoProviderWorkError extends Error {
  constructor(
    readonly providerEvents: VideoProviderEvent[],
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "Video generation failed after provider work.");
    this.name = "PartialVideoProviderWorkError";
  }
}

const VIDEO_MODE_DISABLED_MESSAGES = {
  videoTextToVideo: "Text to Video is currently turned off.",
  videoAnimatePhoto: "Animate Photo is currently turned off.",
  videoSlideshow: "Photo Slideshow is currently turned off.",
  videoTopicToVideo: "Topic to Video is currently turned off.",
} as const;

/** Topic mode's reviewable sub-modes. Stock footage is searched rather than
 * prompted, so it has no prompt to review; the other three engines get their
 * plan kind from clipStoryboardSource instead. */
export function topicStoryboardEligible(
  job: VideoGeneration,
): "character" | "ai" | "ai_video" | null {
  if (job.engine !== "topic_to_video") return null;
  // Guided Story is always cast-aware even though its final scene clips are
  // animated image-to-video. Do not let a stale/miscombined source option send
  // it down a stock or generic b-roll branch.
  if (job.options?.guidedStory) return "character";
  const source = job.options?.visualsSource;
  return source === "character" || source === "ai" || source === "ai_video" ? source : null;
}

export function hasDeferredTemplateFunding(job: VideoGeneration): boolean {
  // Guided Story reserves its full immutable scene workload at enqueue rather
  // than using the native-template planning slice. It still defers preview
  // calls until the board exists so each paid image has the same durable
  // prepared → provider_succeeded → complete recovery boundary.
  return Boolean(
    job.engine === "topic_to_video" &&
      (job.options?.guidedStory || job.options?.storyboardFunding != null),
  );
}

export function plannedTemplateUnits(job: VideoGeneration, storyboard: VideoStoryboard): number {
  const options = job.options!;
  const scenes = storyboard.scenes.length;
  const privacyRecoveryUnits = storyboard.scenes.reduce(
    (sum, scene) => sum + (scene.privacyRecovery ? 1 : 0),
    0,
  );
  if (options.hybridStory && storyboard.mode === "hybrid_character_story") {
    return hybridRequiredUnits({
      options,
      beatKinds: storyboard.scenes.map((scene) =>
        scene.beatType === "story_animation" || scene.beatType === "screen_demo"
          ? scene.beatType
          : "character_speaking",
      ),
      narrationAccountingMode: storyboard.narration?.event?.accountingMode,
      ignoreFrozen: true,
    }) + privacyRecoveryUnits;
  }
  const visualUnits =
    storyboard.visualsSource === "ai_video" ? scenes * 2 :
      storyboard.visualsSource === "ai" || storyboard.visualsSource === "character" ? scenes : 0;
  const multiplier = videoModelMultiplier(options.modelId);
  const total =
    // Review-added scenes are already in the immutable board's scene count.
    // Deferred funding advances its snapshot at insertion time, so counting
    // options.addedScenes here would charge every inserted scene twice.
    visualUnits * multiplier +
    (!options.musicPath && options.musicPrompt?.trim() ? 1 : 0);
  // Planning is an advance slice of this total, never an extra charge.
  return Math.max(options.storyboardFunding?.planningUnits ?? 1, total + privacyRecoveryUnits);
}

function formatRupees(paise: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.max(0, paise) / 100);
}

/** Fund the immutable template board's visual calls after its one-unit plan. */
export async function fundPlannedTemplateVisualWork(
  job: VideoGeneration,
  storyboard: VideoStoryboard,
): Promise<{ funded: boolean; job: VideoGeneration; error: string | null }> {
  // The provider meter reserves each actual call; no quota/wallet top-up.
  if (job.funding === "credits") {
    videoFundingSnapshot(job);
    return { funded: true, job, error: null };
  }
  if (!hasDeferredTemplateFunding(job)) return { funded: true, job, error: null };
  const options = job.options!;
  // Guided Story's complete preview + animation workload was reserved from its
  // immutable script at enqueue. Its deferred flag is a checkpointing concern,
  // not a second funding rail.
  if (options.guidedStory) return { funded: true, job, error: null };
  const target = plannedTemplateUnits(job, storyboard);
  // A wallet reserve can commit before its aggregate/job-options write. On a
  // retry, the aggregate is therefore the durable indication of held funds;
  // charging from only the stale planning snapshot would double-reserve.
  let current = Math.max(
    0,
    Math.trunc(options.storyboardFunding?.fundedUnits ?? 1),
    Math.trunc(job.walletReservedUnits ?? 0),
  );
  let missing = Math.max(0, target - current);
  let creditFundedJob: VideoGeneration | null = null;
  let walletShortfall:
    | { requiredPaise: number; balancePaise: number }
    | null = null;
  if (!missing && job.funding !== "wallet") {
    const nextOptions = {
      ...options,
      storyboardFunding: {
        version: 1 as const,
        sceneCount: storyboard.scenes.length,
        requiredUnits: target,
        fundedUnits: current,
        planningUnits: options.storyboardFunding?.planningUnits ?? 1,
      },
    };
    const updated = (await db.update(videoGenerationsTable).set({ options: nextOptions })
      .where(eq(videoGenerationsTable.id, job.id)).returning())[0]!;
    return { funded: true, job: updated, error: null };
  }
  let funded = false;
  if (job.funding === "wallet") {
    const topUp = await reserveVideoJobWalletTopUp(job.id, target);
    current = topUp.heldUnits;
    missing = Math.max(0, target - current);
    funded = topUp.funded;
    if (!funded) {
      walletShortfall = {
        requiredPaise: topUp.requiredPaise,
        balancePaise: topUp.balancePaise,
      };
    }
  } else {
    const tenant = (await db.select({ plan: tenantsTable.plan }).from(tenantsTable)
      .where(eq(tenantsTable.id, job.tenantId)).limit(1))[0];
    const limits = await getPlanLimits(tenant?.plan ?? "free");
    const usage = await getUsage(job.tenantId);
    // Keep the enqueue rail intact. A quota-funded planning slice never
    // silently falls through to credits; a credit-funded slice spends only
    // credits. This avoids a hybrid job whose refund/usage semantics differ
    // from the route's all-quota-or-all-credit decision.
    funded = job.funding === "quota"
      // Quota reservations are represented by the queued/paused job rather
      // than a usage event, so include its already-held planning slice here.
      ? limits.videos === -1 || usage.videos + current + missing <= limits.videos
      : job.funding === "credit"
        ? await db.transaction(async (tx) => {
            // Lock the job and debit in one transaction. Approval has already
            // conditionally claimed the status, but this also protects retries
            // after a process crash between debit and options persistence.
            const locked = (await tx.select().from(videoGenerationsTable)
              .where(eq(videoGenerationsTable.id, job.id)).for("update"))[0];
            if (!locked) return false;
            const lockedOptions = locked.options ?? options;
            const held = Math.max(0, Math.trunc(lockedOptions.storyboardFunding?.fundedUnits ?? 1));
            const lockedMissing = Math.max(0, target - held);
            if (!(await spendCredit(job.tenantId, "video", lockedMissing, tx))) return false;
            const nextOptions = {
              ...lockedOptions,
              storyboardFunding: {
                version: 1 as const,
                sceneCount: storyboard.scenes.length,
                requiredUnits: target,
                fundedUnits: target,
                planningUnits: lockedOptions.storyboardFunding?.planningUnits ?? 1,
              },
            };
            creditFundedJob = (await tx.update(videoGenerationsTable).set({ options: nextOptions })
              .where(eq(videoGenerationsTable.id, job.id)).returning())[0]!;
            return true;
          })
        : false;
  }
  if (!funded) {
    const nextOptions = {
      ...options,
      storyboardFunding: {
        version: 1 as const,
        sceneCount: storyboard.scenes.length,
        requiredUnits: target,
        fundedUnits: current,
        planningUnits: options.storyboardFunding?.planningUnits ?? 1,
      },
    };
    const persisted = (await db.update(videoGenerationsTable).set({ options: nextOptions })
      .where(eq(videoGenerationsTable.id, job.id)).returning())[0]!;
    return {
      funded: false,
      job: persisted,
      error: walletShortfall
        ? `Your storyboard needs ${target} total video units and ${missing} remain unfunded. Your wallet has ${formatRupees(walletShortfall.balancePaise)} available, but ${formatRupees(walletShortfall.requiredPaise)} is needed. Recharge at least ${formatRupees(walletShortfall.requiredPaise - walletShortfall.balancePaise)}, then approve again.`
        : `Your storyboard needs ${target} total video units, but ${missing} units remain unfunded. Add enough video credits or wait for quota to renew, then approve again.`,
    };
  }
  if (creditFundedJob) return { funded: true, job: creditFundedJob, error: null };
  const nextOptions = {
    ...options,
    storyboardFunding: {
      version: 1 as const,
      sceneCount: storyboard.scenes.length,
      requiredUnits: target,
      fundedUnits: target,
      planningUnits: options.storyboardFunding?.planningUnits ?? 1,
    },
  };
  const updated = (await db.update(videoGenerationsTable).set({ options: nextOptions })
    .where(eq(videoGenerationsTable.id, job.id)).returning())[0]!;
  return { funded: true, job: updated, error: null };
}

async function recoverGeneratedStoryboardKeyframe(params: {
  job: VideoGeneration;
  storyboard: VideoStoryboard;
  scene: VideoStoryboardScene;
  aspectRatio: VideoAspect;
  error: OpenRouterInputImagePrivacyError;
}): Promise<{ still: Buffer; event: VideoProviderEvent }> {
  const { job, storyboard, scene, error } = params;
  if (storyboard.mode === "guided_story") {
    throw new VideoJobInputError(
      `Guided Story scene ${scene.id} was rejected while animating its approved cast frame. The approved frame was kept unchanged and no replacement was generated. Start a new Guided Story attempt after adjusting the cast or visual direction.`,
    );
  }
  const preclaimedLegacyRecovery =
    job.options?.recovery?.privacyRecovery?.code === OPENROUTER_INPUT_IMAGE_PRIVACY_CODE &&
    job.options.recovery.privacyRecovery.sceneId === scene.id &&
    scene.privacyRecovery?.status === "pending";
  const generatedStoryScene =
    storyboard.visualsSource === "ai_video" &&
    (storyboard.mode !== "hybrid_character_story" || scene.beatType === "story_animation");
  if (!generatedStoryScene) {
    throw new VideoJobInputError(
      `Scene ${scene.id} uses an identity-backed or user-supplied image. It was not changed automatically. Edit or replace that scene image, then retry.`,
    );
  }
  if (scene.privacyRecovery && !preclaimedLegacyRecovery) {
    throw new VideoJobInputError(
      `Scene ${scene.id} was still rejected after its one privacy-safe recovery. Edit the scene to use an anonymous fictional or more stylized subject, then retry.`,
    );
  }
  if (!hasDeferredTemplateFunding(job)) {
    throw new VideoJobInputError(
      `Scene ${scene.id} needs a new privacy-safe keyframe, but this older job has no safe reservation path for an extra provider operation. Regenerate that scene before retrying.`,
    );
  }

  if (!preclaimedLegacyRecovery) {
    scene.privacyRecovery = {
      code: OPENROUTER_INPUT_IMAGE_PRIVACY_CODE,
      status: "attempting",
      inputIndex: error.inputIndex,
      originalPreviewPath: scene.previewPath,
    };
    // Claim the one allowed attempt before funding/provider work. If the process
    // dies after this write, a restart fails closed instead of calling again.
    await setJob(job.id, { storyboard });

    const funded = await fundPlannedTemplateVisualWork(job, storyboard);
    if (!funded.funded) {
      throw new VideoJobInputError(
        funded.error ??
          `Scene ${scene.id} could not reserve the additional unit needed for privacy-safe recovery.`,
      );
    }
    // Success/refund paths later in this execution must use the increased held
    // unit count and current wallet aggregate returned by the funding rail.
    Object.assign(job, funded.job);
  } else {
    // The route's pending marker means funding was reserved but no provider
    // call began. Flip it before the call so a worker restart fails closed
    // rather than purchasing a second replacement image.
    scene.privacyRecovery!.status = "attempting";
    await setJob(job.id, { storyboard });
  }
  const recovery = scene.privacyRecovery;
  if (!recovery) {
    throw new VideoJobInputError(`Scene ${scene.id} has no durable privacy-recovery claim.`);
  }

  const recoveryPrompt = privacySafeGeneratedVisualPrompt(scene.visual, true);
  const generated = await generateBrollStills({
    prompts: [recoveryPrompt],
    aspectRatio: params.aspectRatio,
    meterContext: videoMeterContext(job, `privacy_keyframe:${scene.id}`),
  });
  const result = generated.results[0]!;
  const event: VideoProviderEvent = {
    eventId: videoProviderEventId(job, `privacy_keyframe:${scene.id}`),
    provider: result.provider,
    model: result.model,
    durationSec: null,
    requestBytes: Buffer.byteLength(recoveryPrompt),
    label: `privacy_keyframe:${scene.id}`,
    costPaise: await computeImageCostPaise({
      provider: result.provider,
      model: result.model,
      inputTokens: result.usage?.inputTokens,
      outputTokens: result.usage?.outputTokens,
      inputTokenDetails: result.usage?.inputTokenDetails,
    }).catch(() => null),
    unitWeight: 1,
  };
  const retainedEvents = previewCheckpointEvents(scene.previewCheckpoint);
  recovery.status = "provider_succeeded";
  scene.previewCheckpoint = {
    targetPath: "",
    status: "provider_succeeded",
    selectedEventId: event.eventId,
    events: [...retainedEvents, event],
  };
  // A successful provider call is a billable receipt even if the following
  // object upload fails, so persist it before touching storage.
  await setJob(job.id, { storyboard });

  scene.previewPath = await uploadToStorage(job.tenantId, result.buffer, "image/png");
  scene.previewCheckpoint = {
    ...scene.previewCheckpoint,
    targetPath: scene.previewPath,
    status: "complete",
  };
  recovery.status = "complete";
  await setJob(job.id, { storyboard });
  return { still: result.buffer, event };
}

export function allowsGeneratedStoryboardPrivacyRecovery(
  storyboard: Pick<VideoStoryboard, "mode" | "visualsSource">,
): boolean {
  // A Guided Story preview is the exact cast/outfit frame the user approved.
  // Replacing it after approval would bypass identity checks and spend work that
  // was not part of the immutable attempt's reservation.
  return storyboard.visualsSource === "ai_video" &&
    storyboard.mode !== "guided_story";
}

async function loadTenantObject(
  objectPath: string,
  tenantId: number,
  maxBytes: number,
  label: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  let file;
  try {
    file = await objectStorageService.getObjectEntityFile(objectPath, tenantId);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      throw new VideoJobInputError(`${label} not found.`);
    }
    throw err;
  }
  const [metadata] = await file.getMetadata();
  const size = Number(metadata.size ?? 0);
  if (size > maxBytes) {
    throw new VideoJobInputError(
      `${label} is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`,
    );
  }
  const rawType = String(metadata.contentType ?? "").toLowerCase().split(";")[0].trim();
  const mimeType = rawType === "image/jpg" ? "image/jpeg" : rawType;
  const [buffer] = await file.download();
  return { buffer, mimeType };
}

type FrozenCharacterOptions = VideoJobOptions & {
  characterProvenanceVersion?: number;
};

type FrozenCharacterProof = {
  proof: ImmutableProvenanceProof;
  characterId?: number | null;
  outfitId?: number;
  expectedPath: string;
  expectedSha256?: string | null;
};

function asImmutableProof(
  value: NonNullable<
    NonNullable<VideoJobOptions["characterSnapshot"]>["character"]["provenanceEvidence"]
  >,
): ImmutableProvenanceProof | null {
  if (
    !Number.isSafeInteger(value.provenanceRecordId) ||
    value.provenanceRecordId <= 0 ||
    !value.operationIdentity?.trim() ||
    !value.artifactPath?.trim() ||
    !/^[a-f0-9]{64}$/i.test(value.artifactSha256)
  ) {
    return null;
  }
  return {
    provenanceRecordId: value.provenanceRecordId,
    assetKind: value.assetKind,
    operationIdentity: value.operationIdentity,
    artifactPath: value.artifactPath,
    artifactSha256: value.artifactSha256,
    parentPath: value.parentPath ?? null,
    parentSha256: value.parentSha256 ?? null,
    sourceKind: value.sourceKind,
    provider: value.provider,
    model: value.model,
    providerRequestId: value.providerRequestId,
    providerOperationId: value.providerOperationId,
    inputAncestry: value.inputAncestry,
  };
}

/**
 * Verify all immutable character inputs immediately before produceVideo.  The
 * route freezes IDs and proof refs before funding; this worker-side check is
 * intentionally independent, because a queued job can outlive a mutable
 * character row or an object replacement.
 */
export async function verifyFrozenCharacterSnapshotProvenance(
  job: Pick<VideoGeneration, "tenantId" | "options">,
): Promise<void> {
  const options = job.options as FrozenCharacterOptions | null | undefined;
  if (options?.characterProvenanceVersion !== 1) return;
  const strict = requiresStrictFictionalProvenance(options);

  const pending: FrozenCharacterProof[] = [];
  const addProof = (
    evidence: NonNullable<VideoJobOptions["characterSnapshot"]>["character"]["provenanceEvidence"] |
      undefined,
    characterId: number | null | undefined,
    expectedPath: string | null | undefined,
    expectedSha256?: string | null,
    outfitId?: number,
    required = strict,
  ): void => {
    if (!evidence || !expectedPath) {
      if (!required) return;
      throw new VideoJobInputError(
        "Frozen character provenance is missing an approved asset proof.",
      );
    }
    const proof = asImmutableProof(evidence);
    if (
      !proof ||
      proof.artifactPath !== expectedPath ||
      (expectedSha256 && proof.artifactSha256 !== expectedSha256)
    ) {
      throw new VideoJobInputError(
        "Frozen character provenance does not match the approved asset.",
      );
    }
    pending.push({
      proof,
      characterId,
      outfitId,
      expectedPath,
      expectedSha256,
    });
  };
  const addRefs = (
    refs: NonNullable<VideoJobOptions["characterSnapshot"]>["character"]["provenanceEvidenceRefs"] | undefined,
    characterId: number | null | undefined,
    outfitId: number | null | undefined,
    characterPath: string | null | undefined,
    outfitPath: string | null | undefined,
    sheetPath: string | null | undefined,
    sheetSha256: string | null,
  ): void => {
    const characterEvidence = refs?.find(
      (item) => item.assetKind === "character_reference",
    );
    const outfitEvidence = refs?.find(
      (item) => item.assetKind === "character_outfit",
    );
    const sheetEvidence = refs?.find(
      (item) => item.assetKind === "reference_sheet",
    );
    addProof(characterEvidence, characterId, characterPath, undefined, undefined, strict);
    addProof(outfitEvidence, characterId, outfitPath, undefined, outfitId ?? undefined, strict);
    addProof(sheetEvidence, characterId, sheetPath, sheetSha256, undefined, strict);
  };

  const snapshot = options.characterSnapshot;
  const snapshotRefs = snapshot?.character.provenanceEvidenceRefs ?? [];
  const guidedRefs = options.guidedStory?.cast.flatMap(
    (member) => member.provenanceEvidenceRefs ?? [],
  ) ?? [];
  if (!strict && snapshotRefs.length === 0 && guidedRefs.length === 0) return;
  if (
    (options.characterId != null || options.hybridStory != null) &&
    !snapshot &&
    strict
  ) {
    throw new VideoJobInputError(
      "Frozen character snapshot is missing for this provenance-versioned job.",
    );
  }
  if (
    strict &&
    snapshot &&
    (options.characterId == null || options.outfitId == null)
  ) {
    throw new VideoJobInputError(
      "Frozen character snapshot has no selected character or outfit.",
    );
  }
  if (strict && !snapshot && !options.guidedStory) {
    throw new VideoJobInputError(
      "Frozen character snapshot is missing for this provenance-versioned job.",
    );
  }
  if (snapshot && options.characterId != null && options.outfitId != null) {
    if (snapshot.character.id !== options.characterId) {
      throw new VideoJobInputError(
        "Frozen character provenance is linked to a different character.",
      );
    }
    const [character] = await db
      .select()
      .from(charactersTable)
      .where(
        and(
          eq(charactersTable.id, options.characterId),
          eq(charactersTable.tenantId, job.tenantId),
        ),
      )
      .limit(1);
    const [outfit] = await db
      .select()
      .from(characterOutfitsTable)
      .where(
        and(
          eq(characterOutfitsTable.id, options.outfitId),
          eq(characterOutfitsTable.characterId, options.characterId),
          eq(characterOutfitsTable.tenantId, job.tenantId),
        ),
      )
      .limit(1);
    const selectedOutfit = snapshot.outfits.find(
      (candidate) => candidate.id === options.outfitId,
    );
    if (
      !character ||
      !outfit ||
      !selectedOutfit ||
      snapshot.character.referenceImagePath !== character.referenceImagePath ||
      snapshot.character.referenceSource !== character.referenceSource ||
      (strict && (
        character.referenceSource !== "generated" ||
        character.bytePlusIdentityId !== null
      )) ||
      selectedOutfit.referenceImagePath !== outfit.referenceImagePath ||
      (strict && (
        !character.referenceSheetImagePath ||
        !character.referenceSheetApprovedSha256 ||
        character.referenceSheetStatus !== "approved" ||
        outfit.status !== "approved" ||
        outfit.identityVerified !== true
      ))
    ) {
      throw new VideoJobInputError(
        "The approved character, outfit, or reference sheet changed after enqueue.",
      );
    }
    addRefs(
      snapshot.character.provenanceEvidenceRefs,
      options.characterId,
      options.outfitId,
      character.referenceImagePath,
      outfit.referenceImagePath,
      character.referenceSheetImagePath,
      character.referenceSheetApprovedSha256,
    );
  }

  if (options.guidedStory) {
    const participating = new Set(
      options.guidedStory.script.scenes.flatMap((scene) => scene.roleIds),
    );
    for (const member of options.guidedStory.cast) {
      if (!participating.has(member.roleId)) continue;
      const personalWan = isFrozenPersonalWanGuidedCast({
        provider: options.resolvedVideoModel?.provider,
        model: options.resolvedVideoModel?.model,
        member,
      });
      const memberRefs = member.provenanceEvidenceRefs ?? [];
      if (member.characterId == null || member.outfitId == null) {
        if (strict) {
          throw new VideoJobInputError(
            `Guided Story role ${member.roleId} has no immutable character proof.`,
          );
        }
        // Inline approved references need not have library rows. Their real
        // ledger records and bytes must still be verified when present.
        if (memberRefs.length > 0) {
          addRefs(
            memberRefs,
            member.characterId,
            member.outfitId,
            member.character.referenceImagePath,
            member.outfit?.referenceImagePath ?? member.character.referenceImagePath,
            member.atlasApprovedReferenceSheetPath,
            member.atlasApprovedReferenceSheetSha256 ?? null,
          );
        }
        continue;
      }
      const [character] = await db
        .select()
        .from(charactersTable)
        .where(
          and(
            eq(charactersTable.id, member.characterId),
            eq(charactersTable.tenantId, job.tenantId),
          ),
        )
        .limit(1);
      const [outfit] = await db
        .select()
        .from(characterOutfitsTable)
        .where(
          and(
            eq(characterOutfitsTable.id, member.outfitId),
            eq(characterOutfitsTable.characterId, member.characterId),
            eq(characterOutfitsTable.tenantId, job.tenantId),
          ),
        )
        .limit(1);
      if (
        !character ||
        !outfit ||
        (strict && !personalWan && (
          character.referenceSource !== "generated" ||
          character.bytePlusIdentityId !== null ||
          !character.referenceSheetImagePath ||
          !character.referenceSheetApprovedSha256 ||
          character.referenceSheetStatus !== "approved" ||
          outfit.status !== "approved" ||
          outfit.identityVerified !== true
        )) ||
        member.character.referenceImagePath !== character.referenceImagePath ||
        member.referenceSource !== character.referenceSource ||
        (strict && !personalWan && member.referenceSource !== "generated") ||
        member.outfit?.referenceImagePath !== outfit.referenceImagePath ||
        (member.atlasApprovedReferenceSheetPath &&
          member.atlasApprovedReferenceSheetPath !== character.referenceSheetImagePath)
      ) {
        throw new VideoJobInputError(
          `Guided Story role ${member.roleId}'s approved identity changed after enqueue.`,
        );
      }
      addRefs(
        member.provenanceEvidenceRefs,
        member.characterId,
        member.outfitId,
        character.referenceImagePath,
        outfit.referenceImagePath,
        character.referenceSheetImagePath,
        character.referenceSheetApprovedSha256,
      );
    }
  }

  const objectCache = new Map<string, Buffer>();
  const readFrozenObject = async (
    path: string,
    tenantId: number,
  ): Promise<Buffer> => {
    if (
      path.includes("..") ||
      path.includes("\\") ||
      path.includes("?") ||
      path.includes("#") ||
      !new RegExp(
        `^/objects/${tenantId}/uploads/[A-Za-z0-9][A-Za-z0-9._-]*$`,
      ).test(path)
    ) {
      throw new VideoJobInputError(
        "Frozen character provenance path is not tenant-owned.",
      );
    }
    const cached = objectCache.get(path);
    if (cached) return cached;
    const loaded = (
      await loadTenantObject(
        path,
        tenantId,
        MAX_SOURCE_IMAGE_BYTES,
        "Frozen character provenance asset",
      )
    ).buffer;
    objectCache.set(path, loaded);
    return loaded;
  };
  const recordCache = new Map<number, AssetProvenance | null>();
  const verificationCache = new Map<number, boolean>();
  for (const item of pending) {
    const id = item.proof.provenanceRecordId;
    let record = recordCache.get(id);
    if (record === undefined) {
      const [loaded] = await db
        .select()
        .from(assetProvenanceTable)
        .where(
          and(
            eq(assetProvenanceTable.id, id),
            eq(assetProvenanceTable.tenantId, job.tenantId),
          ),
        )
        .limit(1);
      record = loaded ?? null;
      recordCache.set(id, record);
    }
    if (
      !record ||
      record.id !== id ||
      record.assetKind !== item.proof.assetKind ||
      (item.characterId != null && record.characterId !== item.characterId) ||
      (item.outfitId != null && record.outfitId !== item.outfitId) ||
      record.artifactPath !== item.expectedPath ||
      (item.expectedSha256 && record.artifactSha256 !== item.expectedSha256)
    ) {
      throw new VideoJobInputError(
        "Frozen character provenance record is missing or belongs to another tenant or asset.",
      );
    }
    let valid = verificationCache.get(id);
    if (valid === undefined) {
      valid = await verifyFrozenAssetProvenance(
        job.tenantId,
        item.proof,
        readFrozenObject,
      );
      verificationCache.set(id, valid);
    }
    if (!valid) {
      throw new VideoJobInputError(
        "Frozen character provenance bytes no longer match the approved ledger record.",
      );
    }
    if (item.proof.parentPath) {
      const parent = await readFrozenObject(item.proof.parentPath, job.tenantId);
      const parentHash = createHash("sha256").update(parent).digest("hex");
      if (parentHash !== item.proof.parentSha256?.toLowerCase()) {
        throw new VideoJobInputError(
          "Frozen character provenance parent bytes no longer match the approved ledger record.",
        );
      }
    }
  }
}

async function loadSourceImage(
  objectPath: string,
  tenantId: number,
): Promise<SourceImage> {
  const { buffer, mimeType } = await loadTenantObject(
    objectPath,
    tenantId,
    MAX_SOURCE_IMAGE_BYTES,
    "Source image",
  );
  if (!ALLOWED_IMAGE_TYPES.has(mimeType)) {
    throw new VideoJobInputError(
      "Unsupported source image type. Please use PNG, JPEG, or WebP images.",
    );
  }
  return { buffer, mimeType };
}

/**
 * Canonical backdrops are immutable provider inputs: validate their retained
 * bytes immediately before any final pipeline can call a provider. Legacy
 * plates predate byte receipts, so rows without a retained hash remain
 * metadata-only; rows that do retain one are checked too. Final animation
 * still uses the already-approved scene preview as its image-to-video input;
 * the plate is bound while that preview is made.
 */
async function verifyGuidedBackdropBytesBeforeRender(
  snapshot: NonNullable<VideoJobOptions["guidedStory"]>,
  tenantId: number,
): Promise<void> {
  if (!snapshot.backdrops) {
    const legacy = snapshot.backdropReference;
    const legacyImageSha256 =
      legacy && "imageSha256" in legacy
        ? (legacy as { imageSha256?: string }).imageSha256
        : undefined;
    // Old legacy plates predate byte receipts and remain metadata-only. When
    // a legacy row does retain a hash, however, it is an immutable input just
    // like a canonical backdrop and must be checked before rendering.
    if (!legacy?.imagePath || !legacyImageSha256) return;
    const { buffer } = await loadTenantObject(
      legacy.imagePath,
      tenantId,
      MAX_SOURCE_IMAGE_BYTES,
      "Approved shared backdrop",
    );
    const actual = createHash("sha256").update(buffer).digest("hex");
    if (actual !== legacyImageSha256) {
      throw new VideoJobInputError(
        "Guided Story approved shared backdrop bytes no longer match their approval.",
      );
    }
    return;
  }
  const seen = new Set<string>();
  for (const scene of snapshot.script.scenes) {
    const effective = effectiveGuidedBackdrop(snapshot, scene.id);
    const reference = effective?.reference;
    if (!reference?.imageSha256 || seen.has(reference.imagePath)) continue;
    seen.add(reference.imagePath);
    const { buffer } = await loadTenantObject(
      reference.imagePath,
      tenantId,
      MAX_SOURCE_IMAGE_BYTES,
      `Approved ${effective!.source} backdrop`,
    );
    const actual = createHash("sha256").update(buffer).digest("hex");
    if (actual !== reference.imageSha256) {
      throw new VideoJobInputError(
        `Guided Story ${effective!.source} backdrop bytes no longer match their approval.`,
      );
    }
  }
}

/** PUT bytes to a fresh presigned upload URL and return the /objects/... path. */
async function uploadToStorage(
  tenantId: number,
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  const uploadURL = await objectStorageService.getObjectEntityUploadURL(tenantId);
  const putRes = await fetch(uploadURL, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(120_000),
  });
  if (!putRes.ok) {
    throw new Error(`Video upload failed with status ${putRes.status}`);
  }
  return objectStorageService.normalizeObjectEntityPath(uploadURL);
}

async function uploadToPreparedStorage(uploadURL: string, bytes: Buffer, contentType: string): Promise<void> {
  const putRes = await fetch(uploadURL, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(120_000),
  });
  if (!putRes.ok) {
    const error = new Error(`Video upload failed with status ${putRes.status}`);
    Object.assign(error, { status: putRes.status });
    throw error;
  }
}

/**
 * Prepared URLs can expire while a large storyboard waits on slow providers.
 * The provider result is still in memory, so renew only the storage target and
 * upload the same selected bytes rather than repeating paid generation.
 */
export async function uploadToPreparedOrFreshStorage(
  tenantId: number,
  preparedURL: string,
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  try {
    await uploadToPreparedStorage(preparedURL, bytes, contentType);
    return objectStorageService.normalizeObjectEntityPath(preparedURL);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status !== 400 && status !== 403) throw err;
    const freshURL = await objectStorageService.getObjectEntityUploadURL(tenantId);
    await uploadToPreparedStorage(freshURL, bytes, contentType);
    return objectStorageService.normalizeObjectEntityPath(freshURL);
  }
}

async function objectExists(objectPath: string, tenantId: number): Promise<boolean> {
  try {
    const file = await objectStorageService.getObjectEntityFile(objectPath, tenantId);
    await file.getMetadata();
    return true;
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return false;
    throw err;
  }
}

export async function setJob(
  jobId: number,
  values: Partial<typeof videoGenerationsTable.$inferInsert>,
): Promise<void> {
  if (values.status === "failed") {
    await db.transaction(async tx => {
      const [job] = await tx.select().from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId)).for("update");
      if (!job || job.options?.storyboardRejection) return;
      await settleVideoCredits(tx, job, null);
      await tx.update(videoGenerationsTable).set(values).where(eq(videoGenerationsTable.id, jobId));
    });
    return;
  }
  await db
    .update(videoGenerationsTable)
    .set(values)
    .where(and(eq(videoGenerationsTable.id, jobId),
      sql`(${videoGenerationsTable.options}->'storyboardRejection' IS NULL OR ${videoGenerationsTable.options}->'storyboardRejection' = 'null'::jsonb)`));
}

export function providerTaskStoreForJob(jobId: number): VideoProviderTaskStore {
  return {
    async load(operationKey, provider, model) {
      const [row] = await db.select({ options: videoGenerationsTable.options })
        .from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId))
        .limit(1);
      const saved = row?.options?.providerTasks?.[operationKey];
      return saved?.provider === provider && saved.model === model
        ? { taskId: saved.taskId, requestId: saved.requestId }
        : null;
    },
    async save(operationKey, provider, model, receipt) {
      await db.transaction(async (tx) => {
        const [row] = await tx.select({ options: videoGenerationsTable.options })
          .from(videoGenerationsTable)
          .where(eq(videoGenerationsTable.id, jobId))
          .for("update")
          .limit(1);
        if (!row?.options) {
          throw new Error(`Video job ${jobId} disappeared while saving its provider task.`);
        }
        const options = structuredClone(row.options);
        options.providerTasks = {
          ...(options.providerTasks ?? {}),
          [operationKey]: {
            provider,
            model,
            taskId: receipt.taskId,
            requestId: receipt.requestId,
            acceptedAt: new Date().toISOString(),
          },
        };
        await tx.update(videoGenerationsTable).set({
          options,
          providerTaskId: receipt.taskId,
          ...(receipt.requestId ? { providerRequestId: receipt.requestId } : {}),
        }).where(eq(videoGenerationsTable.id, jobId));
      });
    },
    async markSubmitStarted(operationKey, provider, model) {
      await db.transaction(async (tx) => {
        const [row] = await tx.select({
          options: videoGenerationsTable.options,
          status: videoGenerationsTable.status,
        })
          .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
        if (!row?.options) throw new Error("Video job disappeared before Atlas Cloud submit.");
        if (row.options.storyboardRejection || row.status !== "processing") {
          throw new Error("Video job is no longer running before provider submission.");
        }
        const cleanupClaimed = Object.values(row.options.guidedAtlasBackdropAssets ?? {}).some(
          (asset) =>
            asset.cleanupStartedAt &&
            asset.dependentOperationKeys.includes(operationKey),
        ) || row.options.guidedAtlasBackdropCleanupFences?.includes(operationKey);
        if (cleanupClaimed) {
          throw new Error("Atlas backdrop cleanup already claimed this scene before provider submission.");
        }
        const options = structuredClone(row.options);
        options.providerTasks = {
          ...(options.providerTasks ?? {}),
          [operationKey]: { provider, model, taskId: "", requestId: null, acceptedAt: "", submitStartedAt: new Date().toISOString() },
        };
        await tx.update(videoGenerationsTable).set({ options }).where(eq(videoGenerationsTable.id, jobId));
      });
    },
    async clearSubmitStarted(operationKey, provider, model) {
      await db.transaction(async (tx) => {
        const [row] = await tx.select({ options: videoGenerationsTable.options })
          .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
        if (!row?.options) throw new Error("Video job disappeared after Atlas Cloud rejected its submit.");
        const options = structuredClone(row.options);
        const saved = options.providerTasks?.[operationKey];
        if (saved?.provider === provider && saved.model === model && !saved.taskId) {
          delete options.providerTasks?.[operationKey];
          await tx.update(videoGenerationsTable).set({ options }).where(eq(videoGenerationsTable.id, jobId));
        }
      });
    },
    async isSubmitUncertain(operationKey, provider, model) {
      const [row] = await db.select({ options: videoGenerationsTable.options })
        .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).limit(1);
      const saved = row?.options?.providerTasks?.[operationKey];
      return saved?.provider === provider && saved.model === model &&
        Boolean(saved.submitStartedAt) && !saved.taskId;
    },
  };
}

export async function cleanupGuidedAtlasBackdropAssets(
  jobId: number,
  cleanupOptions: { allowUnsubmitted?: boolean } = {},
): Promise<number> {
  const apiKey = await resolveAtlasAssetsKey();
  if (!apiKey) return 0;
  const [row] = await db.select({
    options: videoGenerationsTable.options,
    status: videoGenerationsTable.status,
  })
    .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).limit(1);
  const assets = row?.options?.guidedAtlasBackdropAssets ?? {};
  let cleaned = 0;
  for (const assetKey of Object.keys(assets)) {
    const snapshot = (await db.select({
      options: videoGenerationsTable.options,
      status: videoGenerationsTable.status,
    })
      .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).limit(1))[0];
    const current = snapshot?.options?.guidedAtlasBackdropAssets?.[assetKey];
    if (!current) continue;
    const terminalTasks = new Set<string>();
    for (const operationKey of current.dependentOperationKeys) {
      const task = snapshot?.options?.providerTasks?.[operationKey];
      if (task?.taskId && await isAtlasPredictionTerminal(task.taskId, apiKey).catch(() => false)) {
        terminalTasks.add(task.taskId);
      }
    }
    const claimed = await db.transaction(async (tx) => {
      const [locked] = await tx.select({
        options: videoGenerationsTable.options,
        status: videoGenerationsTable.status,
      })
        .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
      const asset = locked?.options?.guidedAtlasBackdropAssets?.[assetKey];
      if (!locked?.options || !asset) return null;
      const lockedOptions = locked.options;
      const allowUnsubmitted =
        cleanupOptions.allowUnsubmitted === true ||
        ["succeeded", "failed", "cancelled"].includes(locked.status);
      const safe = asset.dependentOperationKeys.every((operationKey) => {
        const task = lockedOptions.providerTasks?.[operationKey];
        if (!task?.submitStartedAt && !task?.taskId) return allowUnsubmitted;
        return Boolean(task?.taskId && terminalTasks.has(task.taskId));
      });
      if (!safe) return null;
      const existingFences = lockedOptions.guidedAtlasBackdropCleanupFences ?? [];
      const missingFence = asset.dependentOperationKeys.some(
        (operationKey) => !existingFences.includes(operationKey),
      );
      if (!asset.cleanupStartedAt || missingFence) {
        const options = structuredClone(locked.options);
        options.guidedAtlasBackdropAssets![assetKey] = {
          ...asset,
          cleanupStartedAt: asset.cleanupStartedAt ?? new Date().toISOString(),
        };
        options.guidedAtlasBackdropCleanupFences = [
          ...new Set([...existingFences, ...asset.dependentOperationKeys]),
        ];
        await tx.update(videoGenerationsTable).set({ options })
          .where(eq(videoGenerationsTable.id, jobId));
      }
      return asset.libraryRecordId;
    });
    if (!claimed) continue;
    try {
      await deleteAtlasAsset(claimed, apiKey);
    } catch (cleanupError) {
      logger.warn({ cleanupError, jobId, libraryRecordId: claimed },
        "failed to delete owned Atlas backdrop asset");
      continue;
    }
    await db.transaction(async (tx) => {
      const [locked] = await tx.select({ options: videoGenerationsTable.options })
        .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
      if (!locked?.options?.guidedAtlasBackdropAssets?.[assetKey]) return;
      const options = structuredClone(locked.options);
      delete options.guidedAtlasBackdropAssets![assetKey];
      if (Object.keys(options.guidedAtlasBackdropAssets!).length === 0) {
        options.guidedAtlasBackdropAssets = null;
      }
      await tx.update(videoGenerationsTable).set({ options })
        .where(eq(videoGenerationsTable.id, jobId));
    });
    cleaned += 1;
  }
  return cleaned;
}
/** Never persist arbitrary provider payloads/tokens in the customer-visible audit. */
const SAFE_VIDEO_INPUT_HISTORY_MESSAGE =
  "The saved video inputs are no longer valid. Review the approved references, frozen storyboard, and provider settings, then retry.";

function safeVideoErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof VideoJobInputError) {
    // This error is raised by application-authored, fail-closed input checks.
    // Preserve their actionable guidance unless a future check accidentally
    // embeds a path, prompt, or other user/provider detail.
    const authoredMessage = error.message;
    if (
      /https?:\/\/|\/objects\/|signed[_ -]?url|(?:password|secret|token)\s*[:=]/i.test(
        authoredMessage,
      ) ||
      /creative brief issues.*["']/i.test(authoredMessage)
    ) {
      return SAFE_VIDEO_INPUT_HISTORY_MESSAGE;
    }
    return authoredMessage;
  }
  if (error instanceof VideoGenNotConfiguredError) {
    // This class is created only from application-authored configuration
    // checks, never from arbitrary provider response bodies.
    return error.message;
  }
  if (error instanceof NativeAudioQualityError) {
    return error.message;
  }
  if (
    error instanceof OpenRouterInputImagePrivacyError ||
    (error as { code?: unknown } | null)?.code === OPENROUTER_INPUT_IMAGE_PRIVACY_CODE
  ) {
    const inputIndex = error instanceof OpenRouterInputImagePrivacyError
      ? error.inputIndex
      : null;
    return `OpenRouter rejected${inputIndex == null ? " an input image" : ` input image ${inputIndex}`} because it may depict an identifiable real person. Use a fictional or more stylized generated scene, or choose a different image.`;
  }
  if (error instanceof VideoGenProviderError && error.failureCategory) {
    const acceptedTask = Boolean(error.providerTaskId);
    switch (error.failureCategory) {
      case "submit":
        return error.status != null &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408
          ? "Atlas Cloud rejected this scene before a task was accepted. Review the saved inputs or provider account, then start a fresh attempt."
          : "Atlas Cloud could not confirm the submit outcome. Do not submit this scene again automatically; reconcile the provider state before starting a fresh attempt.";
      case "billing_rejection":
        return acceptedTask
          ? "Atlas Cloud billing rejected a status request for an already accepted task. Verify Atlas provider credits, then retry this job to continue the saved task; no new paid task will be submitted."
          : "Atlas Cloud could not start this scene because the configured provider account has insufficient credits or unavailable billing. No Atlas task was accepted. Add Atlas provider credits or select another video provider, then start a fresh attempt.";
      case "polling":
        return acceptedTask
          ? "Atlas Cloud could not read the status of the accepted task. Retry this job to continue polling the saved task; no new paid task will be submitted."
          : "Atlas Cloud could not read the provider prediction status. Retry after checking the provider state; no new paid submission will be made automatically.";
      case "timeout":
        return acceptedTask
          ? "Atlas Cloud is still processing an accepted scene. Retry this job to continue polling the saved provider task; KOKAO will not submit that scene again."
          : "Atlas Cloud did not complete the scene before the polling deadline. Review the provider state before starting a fresh attempt.";
      case "checkpoint":
        return "Atlas Cloud accepted this scene, but its recovery checkpoint could not be saved. Do not submit it again; reconcile the accepted provider task before retrying.";
      case "prediction":
        return acceptedTask
          ? "Atlas Cloud reported that the accepted scene task failed. Review the provider task, then start a fresh attempt only after confirming the failed task is terminal."
          : "Atlas Cloud reported an unsuccessful prediction. Review the provider state before starting a fresh attempt.";
      case "prediction_unknown":
        return acceptedTask
          ? "Atlas Cloud returned an unknown status for the accepted scene task. Retry this job to continue polling the saved task; no new paid task will be submitted."
          : "Atlas Cloud returned an unknown prediction status. Review the provider state before starting a fresh attempt.";
      case "output_download":
        return acceptedTask
          ? "Atlas Cloud accepted this scene, but its output could not be downloaded. Retry this job to reuse the saved task; no new paid task will be submitted."
          : "Atlas Cloud produced an unusable output. Review the provider state before starting a fresh attempt.";
    }
  }
  if (error instanceof VideoGenProviderError && error.status === 402) {
    return "Atlas Cloud could not start this scene because the configured provider account has insufficient credits or unavailable billing. No Atlas task was accepted. Add Atlas provider credits or select another video provider, then start a fresh attempt.";
  }
  if (
    error instanceof VideoGenProviderError &&
    error.providerTaskId &&
    error.message === "Atlas Cloud generation timed out before completion."
  ) {
    return "Atlas Cloud is still processing an accepted scene. Retry this job to continue polling the saved provider task; KOKAO will not submit that scene again.";
  }
  // Provider messages routinely contain request bodies, signed URLs and
  // echoed prompts. Customer-visible history is deliberately allow-list-only.
  return fallback;
}

function safeVideoHistoryMessage(error: unknown, fallback: string): string {
  // There are many application-authored input checks, some of which include
  // persisted IDs or user-authored terms. Keep history fixed and redact-proof
  // rather than relying on a denylist that can drift as checks are added.
  if (error instanceof VideoJobInputError) return SAFE_VIDEO_INPUT_HISTORY_MESSAGE;
  return safeVideoErrorMessage(error, fallback);
}

function normalizedRequestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/.test(trimmed) ? trimmed : null;
}

function providerRequestIdFromError(error: unknown): string | null {
  // Atlas adapter errors expose only the validated response correlation id.
  // Never mine their sanitized/fallback message for a token: provider bodies
  // can echo arbitrary request-looking text that is not authoritative.
  if (error instanceof VideoGenProviderError && error.failureCategory) {
    return normalizedRequestId(error.requestId);
  }
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if (current instanceof VideoGenProviderError && current.failureCategory) {
      return normalizedRequestId(current.requestId);
    }
    const record = current as Record<string, unknown>;
    const value = record.providerRequestId ?? record.requestId ?? record.request_id ?? record.traceId ??
      (record.response as Record<string, unknown> | undefined)?.requestId;
    const normalized = normalizedRequestId(value);
    if (normalized) return normalized;
    current = record.cause;
  }
  // Some provider SDKs preserve request ids only in the (otherwise safe)
  // message. Keep just that correlation token, never the raw provider body.
  const text = error instanceof Error ? error.message : "";
  return normalizedRequestId(
    text.match(/\b(?:request[_ -]?id|x-request-id|trace[_ -]?id)\s*[:=]\s*([A-Za-z0-9._-]{4,128})/i)?.[1],
  );
}

function safeFailureCode(error: unknown): string | null {
  if (error instanceof VideoJobInputError) {
    return "video_input_invalid";
  }
  if (error instanceof VideoModelResolutionError) {
    return error.code;
  }
  if (error instanceof NativeAudioQualityError) {
    return error.code;
  }
  if (
    (error as { code?: unknown } | null)?.code ===
    OPENROUTER_INPUT_IMAGE_PRIVACY_CODE
  ) {
    return OPENROUTER_INPUT_IMAGE_PRIVACY_CODE;
  }
  if (error instanceof VideoGenNotConfiguredError) {
    return "provider_not_configured";
  }
  if (error instanceof VideoGenProviderError && error.failureCategory) {
    switch (error.failureCategory) {
      case "submit":
        return "atlas_submit_failed";
      case "billing_rejection":
        return "atlas_billing_rejected";
      case "polling":
        return "atlas_polling_failed";
      case "timeout":
        return "atlas_timeout";
      case "checkpoint":
        return "atlas_checkpoint_failed";
      case "prediction":
        return "atlas_prediction_failed";
      case "prediction_unknown":
        return "atlas_prediction_unknown";
      case "output_download":
        return "atlas_output_download_failed";
    }
  }
  if (
    error instanceof VideoGenProviderError &&
    /^Atlas Cloud video (?:download|output)/i.test(error.message)
  ) {
    return "atlas_output_download_failed";
  }
  const status =
    error instanceof VideoGenProviderError ||
    error instanceof ImageGenProviderError
      ? error.status
      : undefined;
  if (status === 408 || status === 429 || (status != null && status >= 500)) {
    return "provider_transient_error";
  }
  if (status != null && status >= 400 && status < 500) {
    return "provider_rejected";
  }
  return "provider_error";
}

function safeProviderIdentifier(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,${maxLength - 1}}$`).test(
    trimmed,
  )
    ? trimmed
    : null;
}

function failureAttempt(
  history: VideoGenerationErrorHistoryEntry[] | null | undefined,
  params: {
    scope: "scene" | "job";
    sceneId: string | null;
    operation: string;
    outcome: VideoGenerationErrorHistoryEntry["outcome"];
    error: unknown;
  },
): number {
  const relevant = (history ?? []).filter((entry) =>
    entry.scope === params.scope &&
    entry.sceneId === params.sceneId &&
    entry.operation === params.operation &&
    entry.outcome === params.outcome
  );
  const requestId = providerRequestIdFromError(params.error);
  const code = safeFailureCode(params.error);
  if (requestId) {
    const replay = relevant.find((entry) =>
      entry.providerRequestId === requestId && entry.code === code
    );
    if (replay) return replay.attempt;
  }
  return relevant.reduce((max, entry) => Math.max(max, entry.attempt), 0) + 1;
}

function appendFailureHistory(
  existing: VideoGenerationErrorHistoryEntry[] | null | undefined,
  entry: VideoGenerationErrorHistoryEntry,
): VideoGenerationErrorHistoryEntry[] {
  // A process can re-enter finalization after a persistence retry.  Do not
  // duplicate the same durable failure fingerprint.
  const history = existing ?? [];
  return history.some((item) => item.fingerprint === entry.fingerprint)
    ? history
    : [...history, entry];
}

function failureEntry(params: {
  job: VideoGeneration; scope: "scene" | "job"; scene?: VideoStoryboardScene | null;
  operation: string; error: unknown; outcome: VideoGenerationErrorHistoryEntry["outcome"];
  provider?: string | null; model?: string | null; attempt?: number;
}): VideoGenerationErrorHistoryEntry {
  const scene = params.scene ?? null;
  const attempt = params.attempt ?? 1;
  const recoveryAttempt = scene?.privacyRecovery ? 1 : 0;
  const notAttempted = params.outcome === "not_attempted";
  const code = notAttempted ? null : safeFailureCode(params.error);
  const requestId = notAttempted
    ? null
    : providerRequestIdFromError(params.error);
  const errorRecord =
    params.error && typeof params.error === "object"
      ? (params.error as Record<string, unknown>)
      : null;
  const provider =
    notAttempted
      ? null
      : safeProviderIdentifier(
          params.provider ?? errorRecord?.provider,
          64,
        );
  const model =
    notAttempted
      ? null
      : safeProviderIdentifier(params.model ?? errorRecord?.model, 128);
  const fingerprint = [
    params.job.id, params.scope, scene?.id ?? "job", params.operation,
    attempt, recoveryAttempt, params.outcome, code ?? "", requestId ?? "",
  ].join(":");
  return {
    jobId: params.job.id, jobNumber: params.job.id, scope: params.scope,
    sceneId: scene?.id ?? null,
    sceneNumber: scene ? (params.job.storyboard?.scenes.findIndex((item) => item.id === scene.id) ?? -1) + 1 : null,
    displayNumber: scene ? (params.job.storyboard?.scenes.findIndex((item) => item.id === scene.id) ?? -1) + 1 : null,
    operation: params.operation, provider, model,
    providerRequestId: requestId, code,
    message: notAttempted
      ? `Not attempted because an earlier scene stopped Job #${params.job.id}.`
      : safeVideoHistoryMessage(
          params.error,
          "Video generation failed. Please try again.",
        ),
    occurredAt: new Date().toISOString(), attempt, recoveryAttempt, outcome: params.outcome, fingerprint,
  };
}

async function recordSceneFailure(job: VideoGeneration, scene: VideoStoryboardScene, operation: string, error: unknown, provider?: string | null, model?: string | null): Promise<void> {
  const latest = (await db.select({ errorHistory: videoGenerationsTable.errorHistory })
    .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id)).limit(1))[0];
  const attempt = failureAttempt(latest?.errorHistory, {
    scope: "scene", sceneId: scene.id, operation, outcome: "stopped", error,
  });
  const entry = failureEntry({ job, scope: "scene", scene, operation, error, provider, model, outcome: "stopped", attempt });
  await setJob(job.id, { errorHistory: appendFailureHistory(latest?.errorHistory, entry), providerRequestId: entry.providerRequestId });
}

async function recordPreviewFailureBoundary(
  job: VideoGeneration,
  scenes: VideoStoryboardScene[],
  sceneIndex: number,
  error: unknown,
  operation = "storyboard_preview",
): Promise<void> {
  const latest = (await db.select({ errorHistory: videoGenerationsTable.errorHistory })
    .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id)).limit(1))[0];
  const boardJob = {
    ...job,
    storyboard: {
      version: 1, visualsSource: "ai", timelineLocked: false, model: null,
      provider: null, regenerations: 0, narration: null, scenes,
    } as VideoStoryboard,
  };
  const scene = scenes[sceneIndex]!;
  const attempt = failureAttempt(latest?.errorHistory, {
    scope: "scene", sceneId: scene.id, operation, outcome: "stopped", error,
  });
  let history = appendFailureHistory(latest?.errorHistory, failureEntry({
    job: boardJob, scope: "scene", scene, operation, error, outcome: "stopped", attempt,
  }));
  for (const untouched of scenes.slice(sceneIndex + 1)) {
    history = appendFailureHistory(history, failureEntry({
      job: boardJob, scope: "scene", scene: untouched, operation,
      error, outcome: "not_attempted", attempt,
    }));
  }
  await setJob(job.id, {
    errorHistory: history,
    providerRequestId: providerRequestIdFromError(error),
  });
}

/** Bill one cloned localized-dub cue behind its own durable receipt. */
async function speakLocalizedBrandVoiceCue(args: {
  tenantId: number;
  jobId: number;
  cueIndex: number;
  /** Stable workflow stage, kept in the provider operation identity. */
  operationStage?: string;
  /** Frozen funding rail from the owning video job when no cue wallet exists. */
  funding?: MeterFundingSnapshot;
  voice: ClonedVoiceRef;
  text: string;
  modelId?: "eleven_multilingual_v2" | "eleven_v3";
  languageCode?: string;
  onReceipt?: (receipt: {
    rawProviderCostPaise: number | null;
    reservationId: number;
    provider: string;
    model: string;
  }) => void;
}): Promise<Buffer> {
  const modelId = args.modelId ?? "eleven_multilingual_v2";
  // Do this before balance checks or reservations. A capability mismatch is
  // user-correctable and must never create a wallet operation.
  const elevenLabsLanguage = args.voice.provider === "elevenlabs"
    ? resolveElevenLabsSpeechLanguage(modelId, args.languageCode)
    : { modelId, languageCode: args.languageCode };
  const walletFunded = args.funding?.rail !== "credits" && await isWalletFunded(args.tenantId);
  const rateSnapshot =
    args.voice.provider === "elevenlabs"
      ? (await getAiCostConfig()).elevenLabsInrPerCredit
      : null;
  if (walletFunded && !rateSnapshot) {
    throw new VideoGenNotConfiguredError(
      "ElevenLabs credit billing is not configured. Ask an administrator to set the ₹-per-credit rate before retrying.",
    );
  }
  if (!walletFunded) {
    return (
      await speakWithClonedVoiceReceipt(
        args.voice,
        args.text,
        {
          tenantId: args.tenantId,
          refKind: "videoJob",
          refId: `${args.jobId}:${args.cueIndex}`,
          // No independent wallet reservation exists on this path. Preserve
          // the owning job's frozen rail instead of silently relabeling a
          // credit-funded job as quota-funded (or bypassing metering).
          funding: args.funding ?? Object.freeze({
            tenantId: args.tenantId,
            rail: "quota" as const,
            mode: "shadow" as const,
          }),
          operationKey: buildBrandVoiceTtsOperationKey(
            args.voice.voiceId,
            elevenLabsLanguage.modelId,
            args.text,
            {
              jobId: args.jobId,
              cueIndex: args.cueIndex,
              stage: args.operationStage,
            },
            args.languageCode,
          ),
        },
        undefined,
        elevenLabsLanguage.modelId,
        elevenLabsLanguage.languageCode,
      )
    ).audio;
  }
  const ceilingPaise = elevenLabsCreditsToPaise(
    elevenLabsCreditReservationCeiling(args.text),
    rateSnapshot!,
  );
  if (ceilingPaise === null || ceilingPaise <= 0) {
    throw new VideoGenNotConfiguredError(
      "ElevenLabs credit billing is not configured. Ask an administrator to set the ₹-per-credit rate before retrying.",
    );
  }
  const reservation = await reserveWallet(
    args.tenantId,
    "caption",
    { provider: args.voice.provider, model: modelId },
    1,
    ceilingPaise,
  );
  if (!reservation) {
    throw new VideoGenProviderError("The wallet does not have enough balance for cloned narration.");
  }
  let providerCostPaise: number | null = null;
  try {
    const operation = await executeWalletProviderOperation(
      {
        tenantId: args.tenantId,
        reservation,
        operationKind: "brand_voice_tts",
        operationKey: buildBrandVoiceTtsOperationKey(
          args.voice.voiceId,
          elevenLabsLanguage.modelId,
          args.text,
          { jobId: args.jobId, cueIndex: args.cueIndex, stage: args.operationStage },
          args.languageCode,
        ),
        settlement: {
          kind: "caption",
          costPaise: ceilingPaise,
          provider: args.voice.provider,
          model: modelId,
          refKind: "videoJob",
          refId: `${args.jobId}:${args.cueIndex}`,
        },
      },
      async (confirmSuccess, recordReceipt) =>
        speakWithClonedVoiceReceipt(args.voice, args.text, {
          tenantId: args.tenantId,
          refKind: "videoJob",
          refId: `${args.jobId}:${args.cueIndex}`,
          // This cue owns an independent wallet reservation, so its provider
          // meter must carry the wallet rail even when the parent video job
          // was funded by quota or the legacy credit rail.
          funding: Object.freeze({
            tenantId: args.tenantId,
            rail: "wallet" as const,
            mode: "shadow" as const,
          }),
          operationKey: buildBrandVoiceTtsOperationKey(
            args.voice.voiceId,
            elevenLabsLanguage.modelId,
            args.text,
            { jobId: args.jobId, cueIndex: args.cueIndex, stage: args.operationStage },
            args.languageCode,
          ),
        }, async (receipt) => {
          await recordReceipt({
            provider: args.voice.provider,
            model: modelId,
            providerCredits: receipt.providerCredits,
            providerRequestId: receipt.requestId ?? receipt.traceId,
            providerResultId: receipt.requestId ?? receipt.traceId,
          });
          if (!receipt.providerCredits) return;
          providerCostPaise = elevenLabsCreditsToPaise(receipt.providerCredits, rateSnapshot!);
          if (providerCostPaise === null) return;
          await confirmSuccess({
            provider: args.voice.provider,
            model: modelId,
            costPaise: providerCostPaise,
            providerCredits: receipt.providerCredits,
            providerRequestId: receipt.requestId ?? receipt.traceId,
            providerResultId: receipt.requestId ?? receipt.traceId,
          });
        }, elevenLabsLanguage.modelId, elevenLabsLanguage.languageCode),
      () => ({}),
      {
        isFailureConfirmed: isConfirmedVoiceCloneFailure,
        // A response without credits is acknowledged work, but its exact
        // price is unknown: leave it pending for recovery, never refund it.
        requireExplicitSuccessConfirmation: true,
      },
    );
    if (operation.confirmed) {
      await settleWalletProviderOperationDurably(operation.operationId).catch((error) =>
        logger.error(
          { err: error, operationId: operation.operationId },
          "Localized Brand Voice settlement failed after provider success",
        ),
      );
    }
    args.onReceipt?.({
      rawProviderCostPaise: providerCostPaise,
      reservationId: reservation.id,
      provider: args.voice.provider,
      model: modelId,
    });
    void recordUsage(args.tenantId, "caption", {
      funding: "wallet",
      provider: args.voice.provider,
      model: modelId,
      inputCharacters: args.text.length,
      ...(providerCostPaise !== null ? { costPaise: providerCostPaise } : {}),
    }).catch(() => {});
    return operation.value.audio;
  } catch (error) {
    // A downstream compositor failure happens after this helper returns and
    // never reaches here; only a confirmed provider rejection can refund.
    if (isConfirmedVoiceCloneFailure(error)) {
      await refundWallet(args.tenantId, reservation, "Localized Brand Voice provider call failed").catch(
        () => {},
      );
    }
    throw error;
  }
}

/** The video's music bed: an uploaded track wins; otherwise an AI-composed
 * bed when a musicPrompt was given (already funded as +1 unit). */
async function resolveMusic(
  job: VideoGeneration,
  options: NonNullable<VideoGeneration["options"]>,
  approxDurationSec: number,
  onStage: (stage: string) => void,
): Promise<Buffer | null> {
  if (options.musicPath) {
    return (
      await loadTenantObject(options.musicPath, job.tenantId, MAX_MUSIC_BYTES, "Music track")
    ).buffer;
  }
  if (options.musicCheckpoint?.path) {
    return (
      await loadTenantObject(options.musicCheckpoint.path, job.tenantId, MAX_MUSIC_BYTES, "Saved music track")
    ).buffer;
  }
  if (options.musicPrompt?.trim()) {
    onStage("Composing the music");
    const durationSec = musicGenDurationSec(approxDurationSec);
    const criteria = videoPriceCriteria({});
    await requirePricedVideoCall("replicate", MUSICGEN_MODEL, durationSec, criteria);
    const music = await generateMusicBed(
      options.musicPrompt,
      approxDurationSec,
      videoMeterContext(job, "music"),
    );
    const event: VideoProviderEvent = {
      eventId: videoProviderEventId(job, "music"),
      provider: "replicate",
      model: MUSICGEN_MODEL,
      durationSec,
      requestBytes: Buffer.byteLength(options.musicPrompt),
      label: "music",
      unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
      criteria,
      costPaise: await computeVideoCostPaise({
        provider: "replicate",
        model: MUSICGEN_MODEL,
        durationSec,
        variantCriteria: criteria,
      }).catch(() => null),
    };
    const saved = structuredClone(options);
    saved.musicCheckpoint = {
      path: "",
      provider: event.provider,
      model: event.model,
      durationSec,
      event,
    };
    await db.update(videoGenerationsTable).set({ options: saved }).where(eq(videoGenerationsTable.id, job.id));
    const path = await uploadToStorage(job.tenantId, music, "audio/mpeg");
    saved.musicCheckpoint.path = path;
    await db.update(videoGenerationsTable).set({ options: saved }).where(eq(videoGenerationsTable.id, job.id));
    return music;
  }
  return null;
}

/** Write paid provider output before downstream ffmpeg/QA/final upload work. */
async function checkpointProviderRender(
  job: VideoGeneration,
  result: {
    buffer: Buffer;
    provider: string;
    model: string;
    providerTaskId?: string;
    providerRequestId?: string;
    providerReportedActualUsd?: number;
    videoTokens?: number;
  },
  label: string,
  durationSec: number,
  criteria = jobVideoPriceCriteria(
    job,
    job.engine === "lip_sync" || job.engine === "dialogue_lip_sync",
  ),
): Promise<VideoProviderEvent> {
  const event: VideoProviderEvent = {
    eventId: videoProviderEventId(job, label),
    provider: result.provider,
    model: result.model,
    durationSec,
    requestBytes: job.prompt ? Buffer.byteLength(job.prompt) : 0,
    label,
    criteria,
    costPaise: await computeVideoCostPaise({
      provider: result.provider,
      model: result.model,
      durationSec,
      variantCriteria: criteria,
      providerReportedActualUsd: result.providerReportedActualUsd,
      videoTokens: result.videoTokens,
    }).catch(() => null),
    ...(result.providerTaskId ? { providerTaskId: result.providerTaskId } : {}),
    ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}),
    ...(result.providerReportedActualUsd !== undefined
      ? { providerReportedActualUsd: result.providerReportedActualUsd }
      : {}),
    ...(result.videoTokens !== undefined ? { videoTokens: result.videoTokens } : {}),
  };
  const latest = (
    await db.select({ options: videoGenerationsTable.options })
      .from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, job.id))
      .limit(1)
  )[0];
  const options = structuredClone(latest?.options ?? job.options ?? { aspectRatio: "9:16" as const });
  options.renderCheckpoint = {
    stage: "provider_raw",
    path: "",
    provider: result.provider,
    model: result.model,
    durationSec: 0,
    providerEvents: [event],
  };
  await db.update(videoGenerationsTable).set({ options }).where(eq(videoGenerationsTable.id, job.id));
  const path = await uploadToStorage(job.tenantId, result.buffer, "video/mp4");
  options.renderCheckpoint.path = path;
  await db.update(videoGenerationsTable).set({ options }).where(eq(videoGenerationsTable.id, job.id));
  if (result.providerTaskId || result.providerRequestId) {
    await db.update(videoGenerationsTable).set({
      ...(result.providerTaskId ? { providerTaskId: result.providerTaskId } : {}),
      ...(result.providerRequestId ? { providerRequestId: result.providerRequestId } : {}),
    }).where(eq(videoGenerationsTable.id, job.id));
  }
  return event;
}

type ProduceResult =
  | { paused: true; storyboard: VideoStoryboard; fundingError?: string | null }
  | {
      paused?: false;
      buffer: Buffer;
      provider: string | null;
      model: string | null;
      qa: VideoQaExpectations;
      /** Only populated for localized_dub jobs; null otherwise. */
      localizedResult?: LocalizedDubResult | null;
      providerEvents?: VideoProviderEvent[];
      renderedTimeline?: NonNullable<VideoGeneration["options"]>["renderedTimeline"];
    };

/** Render a non-topic plan: resolve its music bed against the length the plan
 * actually promises, then hand it to the clip renderer. */
async function renderApprovedClipStoryboard(
  job: VideoGeneration,
  options: NonNullable<VideoGeneration["options"]>,
  storyboard: VideoStoryboard,
  aspectRatio: NonNullable<VideoJobAspect>,
  onStage: (stage: string) => void,
): Promise<ProduceResult> {
  assertStoryboardRenderCompliance(storyboard, options);
  const sceneEvents: VideoProviderEvent[] = storyboard.scenes.flatMap((scene) =>
    scene.providerCheckpoint?.event ? [scene.providerCheckpoint.event] : [],
  );
  // Post-approval art-direction pass ("prompt" plans only): the second governed
  // prompt (video_scene_image) polishes the approved shot texts into final
  // generation prompts. Persisted before rendering, so a retry of this approved
  // plan renders from the SAME prompts instead of re-polishing differently.
  if (storyboard.visualsSource === "prompt") {
    onStage("Polishing your shot prompts");
    if (
      await polishStoryboardPrompts(
        job.tenantId,
        storyboard,
        videoMeterContext(job, "clip-storyboard-polish"),
      )
    ) {
      await db
        .update(videoGenerationsTable)
        .set({ storyboard })
        .where(eq(videoGenerationsTable.id, job.id));
    }
  }
  await assertGeneratedPromptCompliance(
    job,
    options,
    derivedPromptTexts({
      ...storyboard,
      scenes: storyboard.scenes.filter((scene) => !scene.providerCheckpoint?.event),
    }),
    "polished-prompts",
  );
  const music = await resolveMusic(
    job,
    options,
    Math.max(1, Math.round(clipStoryboardTotalSec(storyboard))),
    onStage,
  );
  let result: Awaited<ReturnType<typeof renderClipStoryboard>>;
  try {
    result = await renderClipStoryboard({
      job,
      storyboard,
      aspectRatio,
      meterContext: videoMeterContext(job, "clip-storyboard-render"),
      music,
      // Previews are tenant objects, so they go through the same size and type
      // validation as a freshly uploaded source image.
      load: (objectPath) => loadSourceImage(objectPath, job.tenantId),
      onStage,
      onCheckpoint: async ({
        sceneIndex, buffer, provider, model, durationSec, providerReportedActualUsd, videoTokens,
      }) => {
        const scene = storyboard.scenes[sceneIndex]!;
        const event: VideoProviderEvent = {
          eventId: videoProviderEventId(job, `storyboard_scene:${scene.id}`),
          provider,
          model,
          durationSec,
          requestBytes: Buffer.byteLength(scene.renderVisual ?? scene.visual),
          label: `storyboard_scene:${scene.id}`,
          criteria: jobVideoPriceCriteria(job),
          costPaise: await computeVideoCostPaise({
            provider,
            model,
            durationSec,
            variantCriteria: jobVideoPriceCriteria(job),
            providerReportedActualUsd,
            videoTokens,
          }).catch(() => null),
          ...(providerReportedActualUsd !== undefined ? { providerReportedActualUsd } : {}),
          ...(videoTokens !== undefined ? { videoTokens } : {}),
        };
        const path = await uploadToStorage(job.tenantId, buffer, "video/mp4");
        scene.providerCheckpoint = { path, provider, model, durationSec, event };
        sceneEvents.push(event);
        await db.update(videoGenerationsTable).set({ storyboard }).where(eq(videoGenerationsTable.id, job.id));
      },
    });
  } catch (error) {
    const failedScene = storyboard.scenes.find(
      (scene) => !scene.providerCheckpoint?.path,
    );
    if (failedScene) {
      await recordSceneFailure(
        job,
        failedScene,
        storyboard.visualsSource === "photo"
          ? "image_to_video_animation"
          : "scene_render",
        error,
      );
    }
    throw error;
  }
  return {
    buffer: result.buffer,
    ...(result.renderedSceneDurations ? { renderedTimeline: measuredSceneTimeline(storyboard.scenes.map((scene) => scene.id), result.renderedSceneDurations) } : {}),
    provider: result.provider,
    model: result.model,
    qa:
      storyboard.visualsSource === "slide"
        ? { expectedDurationSec: result.totalSec, label: "slideshow" }
        : // Clip lengths are held per shot but fail-soft, so the join can drift
          // further than the QA gate's tolerance; only emptiness is a failure.
          { minDurationSec: 0.5, label: "storyboard video" },
    providerEvents: sceneEvents,
  };
}

type VideoJobAspect = NonNullable<VideoGeneration["options"]>["aspectRatio"];

/** Extract an exact cue-aligned section of the single persisted narration WAV. */
function hybridNarrationSlice(wav: Buffer, startSec: number, endSec: number): Buffer {
  const parsed = parseWav(wav);
  const align = parsed.format.blockAlign;
  const start = Math.floor((startSec * parsed.format.byteRate) / align) * align;
  const end = Math.ceil((endSec * parsed.format.byteRate) / align) * align;
  return buildWav(parsed.format, parsed.pcm.subarray(start, Math.min(end, parsed.pcm.length)));
}

function hybridCueRanges(board: VideoStoryboard): Array<{ start: number; end: number }> {
  const cues = board.narration?.cues ?? [];
  let cursor = 0;
  return board.scenes.map((scene) => {
    const count = splitIntoSentences(scene.text).length;
    if (!count || cursor + count > cues.length) {
      throw new VideoJobInputError("Hybrid storyboard narration no longer covers every beat.");
    }
    const start = cursor;
    cursor += count;
    return { start, end: cursor };
  }).map((range, index, ranges) => {
    if (index === ranges.length - 1 && cursor !== cues.length) {
      throw new VideoJobInputError("Hybrid storyboard narration has unassigned cues.");
    }
    return range;
  });
}

/**
 * Keep immutable dialogue slots intact without asking a provider to reread or
 * rewrite approved text.  The localized-dub fit contract permits at most 8%
 * acceleration, then appends silence; a remaining overrun is terminal.
 */
async function fitGuidedReplayWavToSlot(wav: Buffer, targetMs: number): Promise<Buffer> {
  const actualMs = Math.round((await probeNarrationWavDurationSec(wav)) * 1000);
  const fit = planAudioFit(actualMs, targetMs);
  if (fit.overrunMs > 0) {
    throw new VideoGenProviderError(
      `Guided Story dialogue exceeds its frozen slot by ${fit.overrunMs}ms after the maximum audio fit.`,
    );
  }
  const dir = await mkdtemp(join(tmpdir(), "kokao-guided-dialogue-fit-"));
  try {
    await writeFile(join(dir, "source.wav"), wav);
    const filters = [
      ...(fit.tempo === 1 ? [] : [`atempo=${fit.tempo}`]),
      `apad=pad_dur=${(fit.padMs / 1000).toFixed(3)}`,
    ];
    await runFfmpeg([
      "-y", "-i", "source.wav", "-af", filters.join(","),
      "-t", (targetMs / 1000).toFixed(3), "-c:a", "pcm_s16le", "fitted.wav",
    ], dir);
    const fittedMs = Math.round((await probeDurationSec("fitted.wav", dir) ?? 0) * 1000);
    if (!fittedMs || Math.abs(fittedMs - targetMs) > 100) {
      throw new VideoGenProviderError("Guided Story dialogue audio could not be fitted to its frozen slot.");
    }
    return await readLocalFile(join(dir, "fitted.wav"));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function validateNativeAudioRecoveryInputs(job: VideoGeneration): Promise<void> {
  const options = job.options ?? { aspectRatio: "9:16" as const };
  const verificationOnly = isNativeAudioVerificationOnlyRecovery(options);
  if (verificationOnly) {
    const board = job.storyboard;
    const resolvedVideoModel = options.resolvedVideoModel;
    const expectedStoryboard = options.guidedStory
      ? guidedStoryStoryboard(options.guidedStory)
      : null;
    const boardInputsMismatch =
      !board ||
      !expectedStoryboard ||
      !usesGuidedProviderSpeechOptions(options) ||
      (expectedStoryboard != null &&
        (
          expectedStoryboard.scenes.length !== board.scenes.length ||
          expectedStoryboard.scenes.some((expectedScene, index) =>
            !guidedStorySceneImmutableInputsMatch(
              board.scenes[index],
              expectedScene,
            ),
          )
        ));
    const eventIds = new Set<string>();
    const invalidScene = board?.scenes.find((scene) => {
      const checkpoint = scene.providerCheckpoint;
      const path = checkpoint?.path?.trim();
      const event = checkpoint?.event;
      const eventId = event?.eventId?.trim();
      const invalid =
        !checkpoint ||
        !path ||
        !path.startsWith(`/objects/${job.tenantId}/`) ||
        !eventId ||
        !event?.provider?.trim() ||
        !event.model?.trim() ||
        !resolvedVideoModel?.provider?.trim() ||
        !resolvedVideoModel.model?.trim() ||
        event.provider !== resolvedVideoModel.provider ||
        event.model !== resolvedVideoModel.model ||
        !event.label?.trim() ||
        typeof event.durationSec !== "number" ||
        event.durationSec <= 0 ||
        event.durationSec !== resolvedVideoModel.durationSec ||
        checkpoint.provider !== event.provider ||
        checkpoint.model !== event.model ||
        checkpoint.durationSec !== event.durationSec ||
        event?.accounted !== true ||
        eventIds.has(eventId);
      if (eventId) eventIds.add(eventId);
      return invalid;
    });
    if (
      job.engine !== "topic_to_video" ||
      options.recovery?.fundedUnits !== 0 ||
      !board ||
      board.mode !== "guided_story" ||
      board.scenes.length === 0 ||
      boardInputsMismatch ||
      options.guidedStoryIntrinsicLipSync != null ||
      options.studioLipSync != null ||
      invalidScene
    ) {
      throw new VideoJobInputError(
        `Verification-only native-audio recovery is missing a validated saved checkpoint${invalidScene ? ` for scene ${invalidScene.id}` : ""}; no video provider call was made.`,
      );
    }
    await Promise.all(
      board!.scenes.map((scene) =>
        loadTenantObject(
          scene.providerCheckpoint!.path,
          job.tenantId,
          MAX_SOURCE_VIDEO_BYTES,
          `Verification-only scene checkpoint ${scene.id}`,
        ),
      ),
    );
  }
}

function complianceStop(error: unknown): never {
  if (error instanceof ComplianceConfigError || error instanceof ComplianceUnavailableError) {
    throw new VideoJobInputError(error.message);
  }
  throw error;
}

function assertStoryboardRenderCompliance(
  board: VideoStoryboard,
  options: NonNullable<VideoGeneration["options"]>,
): void {
  if (!options.compliance) return;
  try {
    const failure = storyboardComplianceError(board, options.compliance, { requireReviewAck: true });
    if (failure) throw new VideoJobInputError(failure.error);
  } catch (error) {
    complianceStop(error);
  }
}

async function assertGeneratedPromptCompliance(
  job: VideoGeneration,
  options: NonNullable<VideoGeneration["options"]>,
  items: ComplianceText[],
  operation: string,
): Promise<void> {
  if (!options.compliance || items.length === 0) return;
  try {
    const compliance = thawCompliance(options.compliance)!;
    const blocking = (checkCompliance(items, compliance)?.findings ?? []).filter((f) => f.severity === "block");
    if (options.compliance.semanticReviewRequired) {
      const reviewed = await runSemanticReview({
        tenantId: job.tenantId, items, compliance, operationKey: `job:${job.id}:${operation}`,
      });
      blocking.push(...reviewed.findings.filter((f) => f.severity === "block"));
    }
    if (blocking.length > 0) {
      throw new VideoJobInputError(
        `The AI-written video prompt broke ${regulatorShortName(options.compliance)} advertising rules, so nothing was generated — ${describeFindings(blocking)}. Edit your brief and try again.`,
      );
    }
  } catch (error) {
    complianceStop(error);
  }
}

function assertDirectPromptCompliance(
  job: VideoGeneration,
  options: NonNullable<VideoGeneration["options"]>,
): void {
  if (!options.compliance || job.storyboard || options.directedVideo) return;
  if (job.engine !== "text_to_video" && job.engine !== "image_to_video") return;
  try {
    const report = complianceReportFor(
      [{ field: "visual", location: "Video prompt", text: job.prompt ?? "" }],
      options.compliance,
    );
    const blocking = report?.findings.filter((f) => f.severity === "block") ?? [];
    if (blocking.length > 0) {
      throw new VideoJobInputError(
        `This prompt breaks ${regulatorShortName(options.compliance)} advertising rules — ${describeFindings(blocking)}.`,
      );
    }
  } catch (error) {
    complianceStop(error);
  }
}

async function produceVideo(
  job: VideoGeneration,
  onStage: (stage: string) => void,
): Promise<ProduceResult> {
  const options = job.options ?? { aspectRatio: "9:16" as const };
  const verificationOnly = isNativeAudioVerificationOnlyRecovery(options);
  const aspectRatio = options.aspectRatio ?? "9:16";
  // The model-shaped half of the options, resolved once: which catalog model
  // (if any), the duration snapped to a length it renders, and the
  // resolution / quality / audio flags it understands. With no picked model
  // every field is a pass-through and the job behaves exactly as before.
  const model = resolveModelOptions(options, 5);
  if (job.storyboard) assertStoryboardRenderCompliance(job.storyboard, options);
  assertDirectPromptCompliance(job, options);
  if (options.directedVideo) {
    const { verifyDirectedAssets } = await import("./directedVideo");
    // Must check exact inputs again on retries, before any provider work.
    await verifyDirectedAssets(options.directedVideo, job.tenantId);
  }
  const raw = options.renderCheckpoint;
  if (
    raw?.stage === "provider_raw" &&
    raw.path &&
    (job.engine === "text_to_video" ||
      job.engine === "image_to_video" ||
      job.engine === "dialogue_lip_sync" ||
      job.engine === "lip_sync")
  ) {
    const source = (
      await loadTenantObject(raw.path, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved provider render")
    ).buffer;
    const directLipSync = job.engine === "dialogue_lip_sync" || job.engine === "lip_sync";
    const music = directLipSync
      ? null
      : await resolveMusic(job, options, options.durationSec ?? 5, onStage);
    let normalized = directLipSync
      ? options.generatedLipSyncBasePath
        ? await preserveLipSyncTail(source, (await loadTenantObject(options.generatedLipSyncBasePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved complete generated plate")).buffer)
        : source
      : await normalizeVideo(source, aspectRatio, model.resolution);
    if (directLipSync && options.generatedLipSyncAudioPath) {
      const { replaceAudio } = await import("../localization/dub");
      normalized = await replaceAudio(normalized, (await loadTenantObject(options.generatedLipSyncAudioPath, job.tenantId, MAX_LIP_SYNC_AUDIO_BYTES, "Saved sync narration")).buffer);
    }
    return {
      buffer: music ? await mixMusicIntoVideo(normalized, music) : normalized,
      provider: raw.provider,
      model: raw.model,
      providerEvents: [],
      qa: { minDurationSec: 0.5, label: "resumed provider render" },
    };
  }

  // Storyboards for the three engines that are not topic mode. All three share
  // one plan-and-pause path, so it sits ahead of the engine branches rather than
  // being repeated inside each of them.
  const clipSource = job.engine === "topic_to_video" ? null : clipStoryboardSource(job);
  if (clipSource) {
    // A plan already on the row means this run is the resume: render what was
    // approved instead of planning again.
    if (job.storyboard) {
      return renderApprovedClipStoryboard(job, options, job.storyboard, aspectRatio, onStage);
    }
    if (options.reviewStoryboard) {
      const storyboard = await planClipStoryboard({
        job,
        source: clipSource,
        aspectRatio,
        meterContext: videoMeterContext(job, "clip-storyboard-plan"),
        upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
        onStage,
      });
      return { paused: true, storyboard };
    }
    // Review declined, but the job was funded for several shots. Plan in memory
    // and render it in one pass so the user still gets the shots they paid for.
    if (
      (job.engine === "text_to_video" && clipShotCount(options.shotCount) > 1) ||
      (job.engine === "image_to_video" && options.photoClips === true)
    ) {
      const storyboard = await planClipStoryboard({
        job,
        source: clipSource,
        aspectRatio,
        meterContext: videoMeterContext(job, "clip-storyboard-plan"),
        upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
        onStage,
      });
      // Planning can itself create durable preview/keyframe assets. Commit the
      // complete plan before music resolution or the first paid scene render,
      // so a crash in that gap resumes this exact board instead of planning and
      // generating its assets a second time.
      await setJob(job.id, { storyboard });
      return renderApprovedClipStoryboard(job, options, storyboard, aspectRatio, onStage);
    }
  }

  if (job.engine === "text_to_video" && options.directedVideo) {
    const { compileDirectedPrompt, directedCastUrls } = await import("./directedVideo");
    const directed = options.directedVideo;
    const music = await resolveMusic(job, options, options.durationSec ?? 5, onStage);
    const references = await directedCastUrls(directed, job.tenantId,
      (bytes, mime) => uploadToStorage(job.tenantId, bytes, mime));
    if (options.characterId && !references.length) throw new VideoGenProviderError("The selected character has no approved references.");
    if (!directed.compiledPrompt) {
      onStage("Directing your video");
      const prompt = await compileDirectedPrompt({
        brief: job.prompt ?? "", directed, duration: model.durationSec,
        nativeAudio: model.generateAudio === true, hasCast: references.length > 0,
        meterContext: videoMeterContext(job, "text_to_video"),
        motion: motionPresetClause(options.motionPreset, options.cinematography) ?? "",
        complianceRules: options.compliance
          ? withComplianceVisual(withComplianceVoice(null, options.compliance), options.compliance)
          : null,
      });
      directed.compiledPrompt = prompt;
      await setJob(job.id, { options });
    }
    await assertGeneratedPromptCompliance(job, options, [
      { field: "spoken", location: "AI video direction", text: directed.compiledPrompt },
      { field: "visual", location: "AI video direction", text: directed.compiledPrompt },
      ...directed.overlays.map((overlay, i) => ({
        field: "on_screen" as const, location: `On-screen text ${i + 1}`, text: overlay.text,
      })),
    ], "directed-prompt");
    onStage("Generating the video");
    const result = await generateVideo({
      mode: "text", prompt: directed.compiledPrompt, aspectRatio, ...model,
      ...(references.length ? { assetIds: references } : {}),
      seed: options.seed ?? null,
      operationKey: "text_to_video", meterCtx: videoMeterContext(job, "text_to_video"),
    });
    const event = await checkpointProviderRender(job, result, "text_to_video", result.effectiveDurationSec ?? model.durationSec);
    const normalized = await normalizeVideo(result.buffer, aspectRatio, model.resolution);
    return {
      buffer: music ? await mixMusicIntoVideo(normalized, music) : normalized,
      provider: result.provider, model: result.model, providerEvents: [event],
      qa: { minDurationSec: 0.5, label: "directed video" },
    };
  }

  if (job.engine === "text_to_video") {
    // Optional music bed (upload / library / AI compose), mixed under the
    // clip after rendering. Resolved up front so a missing uploaded track
    // fails before any provider spend.
    const music = await resolveMusic(job, options, options.durationSec ?? 5, onStage);
    const withMusic = async (buf: Buffer) => (music ? mixMusicIntoVideo(buf, music) : buf);
    // With a character picked, the clip is identity-anchored: keyframe edit
    // of the locked outfit's reference, then image-to-video.
    if (options.characterId) {
      onStage("Filming your character");
      const result = await generateCharacterClip({
        tenantId: job.tenantId,
        characterId: options.characterId,
        outfitId: options.outfitId ?? null,
        wardrobeSnapshot: options.characterSnapshot,
        prompt: job.prompt ?? "",
        aspectRatio,
        durationSec: model.durationSec,
        motionPreset: options.motionPreset ?? null,
        cinematography: options.cinematography ?? null,
        seed: options.seed ?? null,
        model,
        operationKey: "text_to_video",
        meterContext: videoMeterContext(job, "text_to_video"),
      });
      const event = await checkpointProviderRender(
        job, result, "text_to_video", result.effectiveDurationSec ?? model.durationSec,
      );
      return {
        // Providers routinely ignore the requested aspect/resolution;
        // normalize (fail-soft) so the delivered file matches the request.
        buffer: await withMusic(
          await normalizeVideo(result.buffer, aspectRatio, model.resolution),
        ),
        provider: result.provider,
        model: result.model,
        providerEvents: [event],
        qa: { minDurationSec: 0.5, label: "character clip" },
      };
    }
    onStage("Generating the video");
    // A named camera move is appended to the brief rather than replacing
    // anything: an unpicked job sends exactly the prompt it always did.
    const motionClause = motionPresetClause(options.motionPreset, options.cinematography);
    const brief = job.prompt ?? "";
    const result = await generateVideo({
      mode: "text",
      prompt: motionClause ? `${brief}\n\n${motionClause}` : brief,
      aspectRatio,
      seed: options.seed ?? null,
      ...model,
      operationKey: "text_to_video",
      meterCtx: videoMeterContext(job, "text_to_video"),
    });
    const event = await checkpointProviderRender(
      job, result, "text_to_video", result.effectiveDurationSec ?? model.durationSec,
    );
    return {
      buffer: await withMusic(
        await normalizeVideo(result.buffer, aspectRatio, model.resolution),
      ),
      provider: result.provider,
      model: result.model,
      providerEvents: [event],
      qa: { minDurationSec: 0.5, label: "text-to-video clip" },
    };
  }

  if (job.engine === "image_to_video") {
    const sourcePath = job.sourceImagePaths?.[0];
    if (!sourcePath) throw new VideoJobInputError("No source image provided.");
    const music = await resolveMusic(job, options, options.durationSec ?? 5, onStage);
    // Pad (never crop) the photo into the requested frame first, so the model
    // composes for that shape and the subject's face survives intact.
    const image = await fitImageToAspect(
      await loadSourceImage(sourcePath, job.tenantId),
      aspectRatio,
    );
    // A second photo is the END frame on models that interpolate: "start
    // here, end there". The route already refused the combination when the
    // picked model cannot do it, so reaching here means it can.
    const endPath = job.sourceImagePaths?.[1];
    const endImage =
      endPath && options.resolvedVideoModel?.supportsEndFrame === true
        ? await fitImageToAspect(await loadSourceImage(endPath, job.tenantId), aspectRatio)
        : undefined;
    onStage("Animating your image");
    // The motion hint is optional here, so a preset stands on its own when the
    // user typed nothing — which is the common case for "animate this photo".
    const hint = job.prompt?.trim() ?? "";
    const motionClause = motionPresetClause(options.motionPreset, options.cinematography);
    const result = await generateVideo({
      mode: "image",
      prompt: [hint, motionClause].filter(Boolean).join(" "),
      aspectRatio,
      seed: options.seed ?? null,
      image,
      ...(endImage ? { endImage } : {}),
      ...model,
      operationKey: "image_to_video",
      meterCtx: videoMeterContext(job, "image_to_video"),
    });
    const event = await checkpointProviderRender(
      job, result, "image_to_video", result.effectiveDurationSec ?? model.durationSec,
    );
    const normalized = await normalizeVideo(result.buffer, aspectRatio, model.resolution);
    return {
      buffer: music ? await mixMusicIntoVideo(normalized, music) : normalized,
      provider: result.provider,
      model: result.model,
      providerEvents: [event],
      qa: { minDurationSec: 0.5, label: "image-to-video clip" },
    };
  }

  if (job.engine === "slideshow") {
    const paths = job.sourceImagePaths ?? [];
    if (paths.length === 0) throw new VideoJobInputError("No photos provided.");
    onStage("Preparing your photos");
    const images: Buffer[] = [];
    for (const path of paths) {
      images.push((await loadSourceImage(path, job.tenantId)).buffer);
    }
    const slideDurationSec = options.slideDurationSec ?? 3;
    const music = await resolveMusic(
      job,
      options,
      expectedSlideshowDurationSec(images.length, slideDurationSec),
      onStage,
    );
    onStage("Composing the slideshow");
    const buffer = await renderSlideshow({
      images,
      aspectRatio,
      slideDurationSec,
      overlayText: options.overlayText ?? null,
      music,
      musicStartSec: options.musicStartSec ?? null,
    });
    return {
      buffer,
      provider: null,
      model: null,
      qa: {
        expectedDurationSec: expectedSlideshowDurationSec(images.length, slideDurationSec),
        label: "slideshow",
      },
    };
  }

  if (job.engine === "dialogue_lip_sync") {
    // Defense in depth: this pipeline crosses all three governed capabilities.
    // A job queued immediately before any switch is disabled must fail through
    // the ordinary terminal/refund path before making another provider call.
    if (!(await isFeatureEnabled("lipSync").catch(() => true))) {
      throw new VideoJobInputError("Lip-synced videos are currently turned off.");
    }
    if (!options.presetSnapshot && !(await isFeatureEnabled("brandVoiceClone").catch(() => true))) {
      throw new VideoJobInputError("Brand Voice is currently turned off.");
    }
    if (options.aiPersonConsent !== true) {
      throw new VideoJobInputError(
        "This job is missing the recorded AI-person likeness consent, so it was not generated.",
      );
    }
    const dialogueReplay = options.guidedStoryDialogueReplay;
    if (dialogueReplay) {
      if (dialogueReplay.locale !== "te" || dialogueReplay.subtitles !== false || !dialogueReplay.lines.length) {
        throw new VideoJobInputError("Guided Story dialogue replay has an invalid immutable snapshot.");
      }
      if (!job.storyboard) {
        throw new VideoJobInputError("Guided Story dialogue replay is missing its cloned approved storyboard.");
      }
      const replayStoryboard = job.storyboard;
      const targetDurationSec = dialogueReplay.lines.reduce(
        (total, line) => total + (line.endMs - line.startMs) / 1000,
        0,
      );
      if (Math.abs(targetDurationSec - dialogueReplay.estimates.durationSeconds) > 0.1) {
        throw new VideoJobInputError("Guided Story dialogue replay duration no longer matches its frozen lines.");
      }
      const checkpoint = job.storyboard?.dialogueReplayCheckpoint;
      const saved = new Map((checkpoint?.lines ?? []).map((line) => [line.lineId, line]));
      const replayLines = [...(checkpoint?.lines ?? [])];
      const events: VideoProviderEvent[] = [];
      const clips: Buffer[] = [];
      const save = async (state: NonNullable<typeof checkpoint>["state"], currentLineId: string | null, error: string | null = null) => {
        const board: VideoStoryboard = {
          ...replayStoryboard,
          dialogueReplayCheckpoint: {
            version: 1, operationId: `guided-dialogue-replay:${job.id}`, state,
            totalLines: dialogueReplay.lines.length, completedLines: replayLines.filter((line) => Boolean(line.clipPath || line.lipSyncPath)).length,
            estimates: dialogueReplay.estimates, currentLineId, error,
            requestedAt: checkpoint?.requestedAt ?? new Date().toISOString(),
            startedAt: checkpoint?.startedAt ?? new Date().toISOString(),
            finishedAt: state === "succeeded" || state === "failed" ? new Date().toISOString() : null,
            lines: replayLines,
          },
        };
        await setJob(job.id, { storyboard: board });
      };
      try {
        for (const [index, line] of dialogueReplay.lines.entries()) {
          const frozenDurationSec = (line.endMs - line.startMs) / 1000;
          if (frozenDurationSec <= 0) throw new VideoJobInputError(`Guided Story line ${line.lineId} has an invalid frozen duration.`);
          let receipt = saved.get(line.lineId);
          if (receipt?.lipSyncPath || receipt?.clipPath) {
            const path = receipt.lipSyncPath ?? receipt.clipPath!;
            let savedClip = (await loadTenantObject(path, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved Guided Story line")).buffer;
            if (receipt.platePath && receipt.audioPath) {
              savedClip = await trimCharacterDialogueClipStrict(
                await preserveLipSyncTail(savedClip, (await loadTenantObject(receipt.platePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved complete Guided plate")).buffer),
                frozenDurationSec,
                (await loadTenantObject(receipt.audioPath, job.tenantId, MAX_NARRATION_BYTES, "Saved Guided narration")).buffer,
              );
            }
            clips.push(savedClip);
            for (const event of [receipt.animationEvent, receipt.lipSyncEvent]) if (event && !event.accounted) events.push(event);
            continue;
          }
          await save("synthesizing", line.lineId);
          const narrationBilling: {
            rawProviderCostPaise: number | null; reservationId: number | null;
            provider: string | null; model: string | null;
          } = { rawProviderCostPaise: null, reservationId: null, provider: null, model: null };
          // Each exact snapshot line is deliberately a separate TTS operation.
          const narration = receipt?.audioPath
            ? (await loadTenantObject(
                receipt.audioPath, job.tenantId, MAX_NARRATION_BYTES, "Saved Guided Story line narration",
              )).buffer
            : await (async () => {
                const rawNarration = line.speaker.type === "role"
                  ? await speakLocalizedBrandVoiceCue({
                      tenantId: job.tenantId, jobId: job.id, cueIndex: index,
                      operationStage: "guided-dialogue-replay-brand",
                      funding: videoMeterContext(job, `guided-dialogue-replay-brand:${line.lineId}`).funding,
                      voice: { provider: "elevenlabs", voiceId: line.speaker.voice.providerVoiceId },
                      text: line.text, modelId: "eleven_v3", languageCode: "te",
                      onReceipt: (value) => { Object.assign(narrationBilling, value); },
                    })
                  // The child options retain the source's frozen stock
                  // narrator selection. Ownerless replay never picks a role.
                  : (await synthesizeNarration(
                      [line.text], resolveNarrationVoice(options.voice, "alloy"),
                       { meterContext: {
                         tenantId: job.tenantId,
                         refKind: "videoJob",
                         refId: String(job.id),
                          funding: videoMeterContext(job, "guided-dialogue-replay-tts").funding,
                         operationKey: `video-job:${job.id}:guided-replay-tts:${line.lineId}`,
                       } },
                    )).wav;
                return fitGuidedReplayWavToSlot(rawNarration, Math.round(frozenDurationSec * 1000));
              })();
          const measuredSec = await probeNarrationWavDurationSec(narration);
          if (Math.abs(measuredSec - frozenDurationSec) > 0.02) {
            throw new VideoGenProviderError(`Saved Guided Story line ${line.lineId} audio no longer matches its frozen slot.`);
          }
          if (!receipt) {
            const audioPath = await uploadToStorage(job.tenantId, narration, "audio/wav");
            receipt = { lineId: line.lineId, audioPath,
              durationMs: Math.round(measuredSec * 1000), provider: line.speaker.type === "role" ? "elevenlabs" : "stock",
              model: line.speaker.type === "role" ? "eleven_v3" : "stock",
              narrationReceipt: {
                stableIdentity: `guided-dialogue-replay-narration:${job.id}:${line.lineId}`,
                cueIdentity: line.lineId,
                rawProviderCostPaise: narrationBilling.rawProviderCostPaise,
                provider: narrationBilling.provider ?? "stock",
                model: narrationBilling.model ?? "stock",
                reservationId: narrationBilling.reservationId,
                artifactPath: audioPath,
                artifactHash: createHash("sha256").update(narration).digest("hex"),
                unmetered: false,
              },
            };
            replayLines.push(receipt);
          }
          await save("composing", line.lineId);
          const approvedPreview = await loadTenantObject(
            line.preview.path, job.tenantId, MAX_SOURCE_IMAGE_BYTES, "Approved Guided Story preview",
          );
          if (!ALLOWED_IMAGE_TYPES.has(approvedPreview.mimeType)) {
            throw new VideoJobInputError("Approved Guided Story preview is not a supported image.");
          }
          const still: SourceImage = { buffer: approvedPreview.buffer, mimeType: approvedPreview.mimeType };
          if (line.speaker.type === "offscreen") {
            const clip = await composeApprovedStillAudioClip(still.buffer, narration, frozenDurationSec);
            receipt.clipPath = await uploadToStorage(job.tenantId, clip, "video/mp4");
            clips.push(clip);
            await save("composing", line.lineId);
            continue;
          }
          if (receipt.animationEvent && !receipt.platePath) {
            throw new VideoGenProviderError(
              `Guided Story line ${line.lineId} has an animation receipt without a saved plate; provider outcome is unknown.`,
            );
          }
          if (receipt.lipSyncEvent && !receipt.lipSyncPath) {
            throw new VideoGenProviderError(
              `Guided Story line ${line.lineId} has a lip-sync receipt without saved output; provider outcome is unknown.`,
            );
          }
          // Animate the approved preview only; this is image-to-video, never image generation.
          let plate: Buffer;
          let animationEvent: VideoProviderEvent;
          if (receipt.platePath) {
            plate = (await loadTenantObject(
              receipt.platePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved Guided Story animation plate",
            )).buffer;
            animationEvent = receipt.animationEvent!;
          } else {
            const permittedDurations = options.resolvedVideoModel?.permittedDurationSec ?? [];
            const animationDurationSec = permittedDurations
              .filter((duration) => duration >= frozenDurationSec)
              .sort((a, b) => a - b)[0] ?? model.durationSec;
            if (animationDurationSec < frozenDurationSec) {
              throw new VideoJobInputError(`No frozen image-to-video duration can cover Guided Story line ${line.lineId}.`);
            }
            const animationModel = { ...model, durationSec: animationDurationSec };
            const identity = line.speaker.identity;
            const speakerPrompt = [
              "Animate this exact approved composition without reframing, replacing, or moving any character.",
              `Only ${identity.name} (${line.speaker.roleId}) is the active speaker for this shot.`,
              `Match the approved identity exactly: ${identity.characterDescription}.`,
              identity.outfitDescription
                ? `Keep the approved outfit unchanged: ${identity.outfitDescription}.`
                : null,
              "The active speaker makes natural speech mouth movements while every other visible character remains silent with lips closed and face stable.",
              "Keep the backdrop, camera, lighting, body positions, and all non-speaking faces stable. Do not add text or subtitles.",
            ].filter((part): part is string => Boolean(part)).join(" ");
            const animated = await generateVideo({
              mode: "image",
              prompt: speakerPrompt,
              aspectRatio,
              image: still,
              ...animationModel,
              operationKey: `guided_animation:${line.lineId}`,
              meterCtx: videoMeterContext(job, `guided_animation:${line.lineId}`),
            });
            const animatedDurationSec = (await verifyRenderedVideo(animated.buffer, {
              minDurationSec: 0.1, label: "Guided Story approved-preview animation",
            })).durationSec;
            animationEvent = {
              eventId: videoProviderEventId(job, `guided_animation:${line.lineId}`), provider: animated.provider, model: animated.model,
              durationSec: animatedDurationSec, requestBytes: 0, label: `guided_animation:${line.lineId}`,
              criteria: jobVideoPriceCriteria(job), costPaise: await computeVideoCostPaise({
                provider: animated.provider, model: animated.model, durationSec: animatedDurationSec,
                variantCriteria: jobVideoPriceCriteria(job),
                providerReportedActualUsd: animated.providerReportedActualUsd,
                videoTokens: animated.videoTokens,
              }).catch(() => null),
              ...(animated.providerReportedActualUsd !== undefined
                ? { providerReportedActualUsd: animated.providerReportedActualUsd } : {}),
              ...(animated.videoTokens !== undefined ? { videoTokens: animated.videoTokens } : {}),
            };
            receipt.animationEvent = animationEvent;
            await save("composing", line.lineId);
            plate = animated.buffer;
            receipt.platePath = await uploadToStorage(job.tenantId, plate, "video/mp4");
          }
          await save("composing", line.lineId);
          const synced = await generateLipSyncWithReplicate({
            source: { buffer: await loopVideoPlateToDuration(plate, frozenDurationSec), mimeType: "video/mp4" },
            // Replay plates deliberately animate only the approved owner. Sync
            // Lipsync 2 then uses its active-speaker detection to select that
            // moving face in multi-character frames. LatentSync has no such
            // selector and is never safe for this replay mode.
            audio: { buffer: narration, mimeType: "audio/wav" }, def: SYNC_LIPSYNC_2,
            durationSec: frozenDurationSec,
            meterCtx: lipSyncMeterContext(job, `guided_lip_sync:${line.lineId}`),
          }, (await (async () => { const def = getVideoGenProviderDef("replicate"); return def ? resolveVideoGenApiKey(def) : null; })()));
          const syncedDurationSec = (await verifyRenderedVideo(synced.buffer, {
            minDurationSec: 0.1, label: "Guided Story lip-sync provider output",
          })).durationSec;
          receipt.lipSyncEvent = {
            eventId: videoProviderEventId(job, `guided_lip_sync:${line.lineId}`), provider: synced.provider, model: synced.model,
            durationSec: syncedDurationSec, requestBytes: narration.length, label: `guided_lip_sync:${line.lineId}`,
            criteria: videoPriceCriteria({ hasReferenceVideo: true }), costPaise: await computeVideoCostPaise({
              provider: synced.provider, model: synced.model, durationSec: syncedDurationSec,
              variantCriteria: videoPriceCriteria({ hasReferenceVideo: true }),
            }).catch(() => null),
          };
          // The lip-sync receipt follows the same fail-closed ordering.
          await save("composing", line.lineId);
          const clip = await trimCharacterDialogueClipStrict(await normalizeVideo(await preserveLipSyncTail(synced.buffer, plate), aspectRatio), frozenDurationSec, narration);
          receipt.lipSyncPath = await uploadToStorage(job.tenantId, clip, "video/mp4");
          clips.push(clip);
          events.push(animationEvent, receipt.lipSyncEvent);
          await save("composing", line.lineId);
        }
        const joined = await concatClips(clips);
        const music = await resolveMusic(job, options, targetDurationSec, onStage);
        const buffer = music ? await mixMusicIntoVideo(joined, music) : joined;
        await save("succeeded", null);
        return { buffer, provider: null, model: null, providerEvents: events,
          renderedTimeline: measuredSceneTimeline(dialogueReplay.lines.map((line) => line.lineId), await Promise.all(clips.map(actualClipDuration))),
          qa: { expectedDurationSec: await actualClipDuration(buffer), expectAudio: true, label: "Guided Story dialogue replay" } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await save(
          /provider outcome is unknown/i.test(message) ? "outcome_unknown" : "failed",
          null,
          message,
        );
        const completed = replayLines.flatMap((line) =>
          [line.animationEvent, line.lipSyncEvent].filter(
            (event): event is VideoProviderEvent => Boolean(event && !event.accounted),
          ),
        );
        const labels = new Set<string>();
        throw new PartialVideoProviderWorkError(
          events.concat(completed).filter((event) => {
            if (labels.has(event.label)) return false;
            labels.add(event.label);
            return true;
          }),
          error,
        );
      }
    }
    const visualPrompt = job.prompt?.trim();
    if (!visualPrompt) throw new VideoJobInputError("No AI-person visual prompt provided.");
    const dialogue = options.dialogue?.trim();
    if (!dialogue) throw new VideoJobInputError("No dialogue provided.");
    const frozenPlan = options.characterDialogue;
    if (frozenPlan) {
      // This is intentionally a separate branch: legacy dialogue_lip_sync
      // remains the one-plate pipeline, including its stock fallback.
      if (!job.storyboard && options.reviewStoryboard !== false) {
        return {
          paused: true,
          storyboard: characterDialogueStoryboard(
            frozenPlan,
            options.presenterBroll ?? null,
          ),
        };
      }
      if (job.storyboard?.mode === "character_dialogue") {
        if (job.storyboard.scenes.length !== frozenPlan.scenes.length) {
          throw new VideoJobInputError(
            "Character Dialogue review cannot add or remove speaking scenes.",
          );
        }
        for (const [index, scene] of frozenPlan.scenes.entries()) {
          const reviewed = job.storyboard.scenes[index];
          if (!reviewed || reviewed.id !== scene.id || reviewed.text !== scene.text) {
            throw new VideoJobInputError(
              "Approved Character Dialogue text changed during storyboard review.",
            );
          }
          scene.visualPrompt = lipSyncSourcePlatePrompt(reviewed.visual);
          const beat = options.presenterBroll?.beats[index];
          if (beat && reviewed.brollVisual?.trim()) {
            beat.query = reviewed.brollVisual.trim();
          }
        }
        await setJob(job.id, {
          options: { ...options, characterDialogue: frozenPlan },
        });
      }
      const frozenVoice = frozenPlan.voice;
      // Existing jobs have no frozen catalog voice and retain their licensed
      // preset voice. New catalog-backed Character Dialogue jobs deliberately
      // let the explicit picker override a preset's default.
      const presetVoice = frozenVoice ? null : (options.presetSnapshot?.voice ?? null);
      // New jobs freeze their catalog voice at enqueue time. Keep the Brand
      // Kit lookup solely for rows queued before voice snapshots existed.
      const branding =
        presetVoice || frozenVoice
          ? null
          : await loadVideoBranding(job.tenantId, frozenPlan.brandKitId);
      if (
        !presetVoice &&
        !frozenVoice &&
        (!branding?.clonedVoice || branding.clonedVoice.provider !== "elevenlabs")
      ) {
        throw new VideoJobInputError("The saved character dialogue Brand Voice is no longer available.");
      }
      const clips: Buffer[] = [];
      const composedScenes: Array<{ text: string; narrationDurationSec: number }> = [];
      const events: VideoProviderEvent[] = [];
      const checkpointJob = async () => setJob(job.id, { options: { ...options, characterDialogue: frozenPlan } });
      for (const [sceneIndex, scene] of frozenPlan.scenes.entries()) {
        let sceneOperation = "scene_setup";
        try {
        const checkpoint = scene.checkpoint;
        if (checkpoint?.lipSyncPath) {
          let savedClip = (await loadTenantObject(checkpoint.lipSyncPath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved scene")).buffer;
          if (checkpoint.platePath && checkpoint.narrationPath && checkpoint.narrationDurationSec) {
            savedClip = await trimCharacterDialogueClipStrict(
              await preserveLipSyncTail(savedClip, (await loadTenantObject(checkpoint.platePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved complete plate")).buffer),
              checkpoint.narrationDurationSec,
              (await loadTenantObject(checkpoint.narrationPath, job.tenantId, MAX_NARRATION_BYTES, "Saved narration")).buffer,
            );
          }
          clips.push(savedClip);
          if (!checkpoint.narrationDurationSec || !checkpoint.lipSyncEvent) {
            throw new VideoJobInputError(`Saved dialogue scene ${scene.id} has an incomplete checkpoint.`);
          }
          composedScenes.push({ text: scene.text, narrationDurationSec: checkpoint.narrationDurationSec });
          if (checkpoint.visualEvent && !checkpoint.visualEvent.accounted) events.push(checkpoint.visualEvent);
          if (!checkpoint.lipSyncEvent.accounted) events.push(checkpoint.lipSyncEvent);
          continue;
        }
        onStage(`Rendering dialogue scene ${scene.id}`);
        const narration = checkpoint?.narrationPath
          ? (await loadTenantObject(checkpoint.narrationPath, job.tenantId, MAX_NARRATION_BYTES, "Saved narration")).buffer
          : presetVoice
            ? (
                await synthesizeNarration(
                  [scene.text],
                  resolveNarrationVoice(options.voice, presetVoice.speaker),
                  { meterContext: {
                    tenantId: job.tenantId,
                    refKind: "videoJob",
                    refId: String(job.id),
                    funding: videoMeterContext(job, "dialogue-tts").funding,
                    operationKey: `video-job:${job.id}:dialogue-tts:${scene.id}`,
                  } },
                )
              ).wav
            : frozenVoice?.provider === "stock"
              ? (
                  await synthesizeNarration(
                    [scene.text],
                    frozenVoice.id.slice("stock:".length) as NarrationVoice,
                    { meterContext: {
                      tenantId: job.tenantId,
                      refKind: "videoJob",
                      refId: String(job.id),
                      funding: videoMeterContext(job, "dialogue-tts").funding,
                      operationKey: `video-job:${job.id}:dialogue-tts:${scene.id}`,
                    } },
                  )
                ).wav
              : frozenVoice?.provider === "elevenlabs" &&
                  frozenVoice.providerVoiceId
                ? await speakLocalizedBrandVoiceCue({
                    tenantId: job.tenantId,
                    jobId: frozenPlan.retry?.sourceJobId ?? job.id,
                    cueIndex: sceneIndex,
                    operationStage: "dialogue-brand-tts",
                    funding: videoMeterContext(job, `dialogue-brand-tts:${scene.id}`).funding,
                    voice: {
                      provider: "elevenlabs",
                      voiceId: frozenVoice.providerVoiceId,
                    },
                    text: scene.text,
                    modelId: "eleven_v3",
                    languageCode: frozenPlan.locale,
                  })
            : await speakLocalizedBrandVoiceCue({
                tenantId: job.tenantId,
                jobId: frozenPlan.retry?.sourceJobId ?? job.id,
                cueIndex: sceneIndex,
                operationStage: "dialogue-brand-tts",
                funding: videoMeterContext(job, `dialogue-brand-tts:${scene.id}`).funding,
                voice: branding!.clonedVoice!,
                text: scene.text,
                modelId: "eleven_v3",
                languageCode: frozenPlan.locale,
              });
        const narrationDurationSec = checkpoint?.narrationDurationSec ?? await probeNarrationWavDurationSec(narration);
        if (!checkpoint?.narrationPath) {
          scene.checkpoint = { ...checkpoint, narrationPath: await uploadToStorage(job.tenantId, narration, "audio/wav"), narrationDurationSec };
          await checkpointJob();
        }
        let plate: Buffer;
        let visualEvent: VideoProviderEvent;
        if (checkpoint?.platePath) {
          if (!checkpoint.visualEvent) {
            throw new VideoJobInputError(`Saved dialogue scene ${scene.id} has a plate without its provider event.`);
          }
          plate = (await loadTenantObject(checkpoint.platePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved character plate")).buffer;
          visualEvent = checkpoint.visualEvent;
        } else {
          const sourcePlatePrompt = lipSyncSourcePlatePrompt(scene.visualPrompt);
          if (sourcePlatePrompt !== scene.visualPrompt) {
            scene.visualPrompt = sourcePlatePrompt;
            await checkpointJob();
          }
          sceneOperation = "character_plate_generation";
          const visual = await generateCharacterClip({
            tenantId: job.tenantId, characterId: frozenPlan.characterId, outfitId: frozenPlan.outfitId,
            wardrobeSnapshot: options.characterSnapshot,
            prompt: sourcePlatePrompt, aspectRatio, durationSec: Math.min(30, narrationDurationSec + 0.35),
            model: resolveModelOptions(options, 5),
            operationKey: `character_plate:${scene.id}`,
            meterContext: videoMeterContext(job, `character_plate:${scene.id}`),
          });
          plate = visual.buffer;
          visualEvent = {
            eventId: videoProviderEventId(job, `character_plate:${scene.id}`),
            provider: visual.provider, model: visual.model,
            durationSec: visual.effectiveDurationSec ?? null,
            requestBytes: Buffer.byteLength(sourcePlatePrompt), label: `character_plate:${scene.id}`,
            criteria: jobVideoPriceCriteria(job),
            costPaise: await computeVideoCostPaise({
              provider: visual.provider, model: visual.model,
              durationSec: visual.effectiveDurationSec ?? null,
              variantCriteria: jobVideoPriceCriteria(job),
              providerReportedActualUsd: visual.providerReportedActualUsd,
              videoTokens: visual.videoTokens,
            }).catch(() => null),
            ...(visual.providerReportedActualUsd !== undefined
              ? { providerReportedActualUsd: visual.providerReportedActualUsd } : {}),
            ...(visual.videoTokens !== undefined ? { videoTokens: visual.videoTokens } : {}),
          };
          // Persist the paid event before storage I/O. If App Storage itself
          // fails, accounting still retains the provider work instead of
          // silently refunding it.
          scene.checkpoint = { ...scene.checkpoint, visualEvent };
          await checkpointJob();
          scene.checkpoint = {
            ...scene.checkpoint,
            platePath: await uploadToStorage(job.tenantId, plate, "video/mp4"),
          };
          await checkpointJob();
        }
        if (visualEvent.durationSec == null) {
          const rawDurationSec = (await verifyRenderedVideo(plate, {
            minDurationSec: 0.1, label: "saved-character provider plate",
          })).durationSec;
          visualEvent.durationSec = rawDurationSec;
          visualEvent.costPaise = await computeVideoCostPaise({
            provider: visualEvent.provider, model: visualEvent.model, durationSec: rawDurationSec,
            variantCriteria: visualEvent.criteria,
            providerReportedActualUsd: visualEvent.providerReportedActualUsd,
            videoTokens: visualEvent.videoTokens,
          }).catch(() => null);
          scene.checkpoint = { ...scene.checkpoint, visualEvent };
          await checkpointJob();
        }
        try {
          const lipSyncDef =
            frozenPlan.lipSyncModel === SYNC_LIPSYNC_2.model
              ? SYNC_LIPSYNC_2
              : frozenPlan.lipSyncModel === LATENT_SYNC.model
                ? LATENT_SYNC
                : lipSyncModelForQuality(options.lipSyncQuality);
          await requirePricedVideoCall(
            "replicate",
            lipSyncDef.model,
            narrationDurationSec,
            videoPriceCriteria({ hasReferenceVideo: true }),
          );
          sceneOperation = "lip_sync";
          const synced = await generateLipSyncWithReplicate({
            source: {
              buffer: await loopVideoPlateToDuration(plate, narrationDurationSec + 0.35),
              mimeType: "video/mp4",
            },
            audio: { buffer: narration, mimeType: "audio/wav" },
            def: lipSyncDef,
            durationSec: narrationDurationSec,
            meterCtx: lipSyncMeterContext(job, `lip_sync:${scene.id}`),
          }, (await (async () => {
            const def = getVideoGenProviderDef("replicate");
            return def ? resolveVideoGenApiKey(def) : null;
          })()));
          const rawLipSyncDurationSec = (
            await verifyRenderedVideo(synced.buffer, {
              minDurationSec: 0.1,
              label: "saved-character lip-sync provider output",
            })
          ).durationSec;
          const lipSyncEvent: VideoProviderEvent = {
            eventId: videoProviderEventId(job, `lip_sync:${scene.id}`),
            provider: synced.provider, model: synced.model, durationSec: rawLipSyncDurationSec,
            requestBytes: narration.length, label: `lip_sync:${scene.id}`,
            criteria: videoPriceCriteria({ hasReferenceVideo: true }),
            costPaise: await computeVideoCostPaise({
              provider: synced.provider, model: synced.model, durationSec: rawLipSyncDurationSec,
              variantCriteria: videoPriceCriteria({ hasReferenceVideo: true }),
            }).catch(() => null),
          };
          scene.checkpoint = { ...scene.checkpoint, lipSyncEvent };
          await checkpointJob();
          sceneOperation = "scene_normalization";
          const normalized = await normalizeVideo(await preserveLipSyncTail(synced.buffer, plate), aspectRatio);
          sceneOperation = "scene_composition";
          const trimmed = await trimCharacterDialogueClipStrict(
            normalized,
            narrationDurationSec,
            narration,
          );
          const lipSyncPath = await uploadToStorage(job.tenantId, trimmed, "video/mp4");
          scene.checkpoint = { ...scene.checkpoint, lipSyncPath };
          // Checkpoint each paid scene immediately. A process restart reuses it.
          await setJob(job.id, { options: { ...options, characterDialogue: frozenPlan } });
          clips.push(trimmed);
          composedScenes.push({ text: scene.text, narrationDurationSec });
          if (!visualEvent.accounted) events.push(visualEvent);
          events.push(lipSyncEvent);
        } catch (error) {
          const checkpointEvents = [
            scene.checkpoint?.visualEvent,
            scene.checkpoint?.lipSyncEvent,
          ].filter((event): event is VideoProviderEvent => Boolean(event && !event.accounted));
          const labels = new Set(events.map((event) => event.label));
          throw new PartialVideoProviderWorkError(
            events.concat(checkpointEvents.filter((event) => !labels.has(event.label))),
            error,
          );
        }
        } catch (error) {
          const surfaced =
            error instanceof PartialVideoProviderWorkError ? error.cause : error;
          await recordSceneFailure(
            job,
            {
              id: scene.id,
              text: scene.text,
              visual: scene.visualPrompt,
              durationSec: scene.estimatedDurationSec,
              previewPath: null,
              outfitId: frozenPlan.outfitId,
            },
            sceneOperation,
            surfaced,
            scene.checkpoint?.lipSyncEvent?.provider ??
              scene.checkpoint?.visualEvent?.provider ??
              null,
            scene.checkpoint?.lipSyncEvent?.model ??
              scene.checkpoint?.visualEvent?.model ??
              null,
          );
          if (error instanceof PartialVideoProviderWorkError) throw error;
          const checkpointEvents = [
            scene.checkpoint?.visualEvent,
            scene.checkpoint?.lipSyncEvent,
          ].filter((event): event is VideoProviderEvent => Boolean(event && !event.accounted));
          const labels = new Set(events.map((event) => event.label));
          throw new PartialVideoProviderWorkError(
            events.concat(checkpointEvents.filter((event) => !labels.has(event.label))),
            error,
          );
        }
      }
      let presenterEvents: VideoProviderEvent[] = [];
      try {
        const totalNarrationSec = composedScenes.reduce((sum, scene) => sum + scene.narrationDurationSec, 0);
        let music: Buffer | null = null;
        if (options.musicPath) {
        music = await resolveMusic(job, { ...options, musicPrompt: null }, totalNarrationSec, onStage);
        } else if (options.musicPrompt?.trim()) {
          const saved = frozenPlan.musicCheckpoint;
          if (saved?.path) {
            music = (await loadTenantObject(saved.path, job.tenantId, MAX_MUSIC_BYTES, "Saved music")).buffer;
            if (!saved.event.accounted) events.push(saved.event);
          } else {
            onStage("Composing the music");
            const requestedDurationSec = musicGenDurationSec(totalNarrationSec);
            const criteria = videoPriceCriteria({});
            await requirePricedVideoCall(
              "replicate",
              MUSICGEN_MODEL,
              requestedDurationSec,
              criteria,
            );
            music = await generateMusicBed(
              options.musicPrompt,
              totalNarrationSec,
              videoMeterContext(job, "character_dialogue_music"),
            );
            const event: VideoProviderEvent = {
              eventId: videoProviderEventId(job, "character_dialogue_music"),
              provider: "replicate", model: MUSICGEN_MODEL, durationSec: requestedDurationSec,
              requestBytes: Buffer.byteLength(options.musicPrompt), label: "character_dialogue_music",
              criteria,
              costPaise: await computeVideoCostPaise({
                provider: "replicate",
                model: MUSICGEN_MODEL,
                durationSec: requestedDurationSec,
                variantCriteria: criteria,
              }).catch(() => null),
            };
            frozenPlan.musicCheckpoint = { provider: "replicate", model: MUSICGEN_MODEL, durationSec: requestedDurationSec, event };
            await checkpointJob();
            frozenPlan.musicCheckpoint.path = await uploadToStorage(job.tenantId, music, "audio/mpeg");
            await checkpointJob();
            events.push(event);
          }
        }
        const composed = await composeCharacterDialogue({
          clips, scenes: composedScenes, fontCandidates: frozenPlan.fontCandidates,
          subtitles: options.subtitles ?? false,
          direction: frozenPlan.direction, music,
        });
        let finalBuffer = composed.buffer;
        if (options.presenterBroll && job.storyboard?.mode === "character_dialogue") {
          const renderedDurations = await Promise.all(clips.map(actualClipDuration));
          let cursorMs = 0;
          let snapshot = {
            ...options.presenterBroll,
            lines: composedScenes.map((scene, index) => {
              const startMs = cursorMs;
              cursorMs += Math.round(renderedDurations[index]! * 1000);
              return {
                index: index + 1,
                startMs,
                endMs: startMs + Math.round(scene.narrationDurationSec * 1000),
                text: scene.text,
              };
            }),
          };
          snapshot = {
            ...snapshot,
            durationMs: cursorMs,
            beats: snapshot.beats.map((beat, index) => ({
              ...beat,
              startMs: snapshot.lines[index]?.startMs ?? beat.startMs,
              endMs: snapshot.lines[index]?.endMs ?? beat.endMs,
              lineIndexes: [index + 1],
            })),
          };
          await setJob(job.id, { options: { ...options, presenterBroll: snapshot } });
          snapshot = await resolvePresenterBrollAssets({
            snapshot,
            aspectRatio,
            meterContext: videoMeterContext(job, "character-dialogue-presenter-broll"),
            visualsSource:
              options.visualsSource === "ai" || options.visualsSource === "ai_video"
                ? options.visualsSource
                : "stock",
            stockSource: isStockSourceChoice(options.stockSource)
              ? options.stockSource
              : "auto",
            upload: (bytes, contentType) =>
              uploadToStorage(job.tenantId, bytes, contentType),
            load: async (objectPath) =>
              (
                await loadTenantObject(
                  objectPath,
                  job.tenantId,
                  MAX_SOURCE_VIDEO_BYTES,
                  "Dialogue B-roll asset",
                )
              ).buffer,
            onStage,
            onCheckpoint: async (next) => {
              snapshot = next;
              presenterEvents = unaccountedPresenterBrollEvents(next);
              await setJob(job.id, {
                options: { ...options, presenterBroll: next },
              });
            },
          });
          presenterEvents = unaccountedPresenterBrollEvents(snapshot);
          finalBuffer = await renderPresenterBroll({
            presenterVideo: composed.buffer,
            snapshot,
            aspectRatio,
            subtitles: false,
            captionStyle:
              options.captionStyle === "dynamic" ? "dynamic" : "classic",
            accentColor: branding?.accentColor ?? null,
            watermark: null,
            load: async (objectPath) =>
              (
                await loadTenantObject(
                  objectPath,
                  job.tenantId,
                  MAX_SOURCE_VIDEO_BYTES,
                  "Dialogue B-roll asset",
                )
              ).buffer,
            onStage,
          });
        }
        return {
          buffer: finalBuffer,
          provider: "replicate",
          model:
            frozenPlan.lipSyncModel ??
            lipSyncModelForQuality(options.lipSyncQuality).model,
          providerEvents: events.concat(presenterEvents),
          renderedTimeline: measuredSceneTimeline(frozenPlan.scenes.map((scene) => scene.id), await Promise.all(clips.map(actualClipDuration))),
          qa: { expectedDurationSec: composed.durationSec, minDurationSec: composed.durationSec, expectAudio: true, label: "saved-character dialogue video" },
        };
      } catch (error) {
        if (error instanceof PartialVideoProviderWorkError) throw error;
        const musicEvent = frozenPlan.musicCheckpoint?.event;
        throw new PartialVideoProviderWorkError(
          musicEvent && !musicEvent.accounted && !events.some((event) => event.label === musicEvent.label)
            ? events.concat(musicEvent, presenterEvents)
            : events.concat(presenterEvents),
          error,
        );
      }
    }

    // A supplied Brand Kit is an access-controlled voice selection, not
    // best-effort decoration. Re-resolve it tenant-scoped at execution time so
    // a foreign/manual row or a kit revoked after enqueue can never be read.
    // Do this before generating the visual so invalid access cannot spend.
    const branding = await loadVideoBranding(job.tenantId, options.brandKitId ?? null);
    if (options.brandKitId != null && !branding) {
      throw new VideoJobInputError("That Brand Voice is not available in this workspace.");
    }

    const voice = resolveNarrationVoice(options.voice, branding?.presetVoice);
    onStage("Voicing the dialogue");
    const narration = await synthesizeNarration(splitIntoSentences(dialogue), voice, {
      clonedVoice: branding?.clonedVoice ?? null,
      billing: {
        tenantId: job.tenantId,
        refKind: "videoJob",
        refId: String(job.id),
        funding: videoMeterContext(job, "dialogue-tts").funding,
        operationScope: { jobId: job.id, cueIndex: 0, stage: "dialogue-tts" },
        operationFamilyKey: videoMeterContext(job, "dialogue-tts").operationKey,
      },
      meterContext: videoMeterContext(job, "dialogue-tts"),
    });
    // WAN's default model produces a short plate regardless of duration
    // wording. Synthesize first so the plate is composed to the real speech
    // length, rather than trusting an aspirational provider duration option.
    const plateDurationSec = Math.min(
      30.5,
      Math.max(options.durationSec ?? 5, narration.totalDurationSec + 0.35),
    );
    onStage("Creating the AI person");
    const visual = await generateVideo({
      mode: "text",
      prompt: lipSyncSourcePlatePrompt(visualPrompt),
      aspectRatio,
      durationSec: options.durationSec ?? 5,
      resolvedVideoModel: options.resolvedVideoModel,
      operationKey: "ai_person_plate",
      meterCtx: videoMeterContext(job, "ai_person_plate"),
    });
    // Provider success is the partial-work boundary. Start with an unmeasured
    // event: flat-per-video models can still resolve an exact cost, while a
    // per-second model remains unknown until probing. Wallet jobs cannot reach
    // successful settlement unless the measured event resolves exactly.
    const visualEvent: VideoProviderEvent = {
      eventId: videoProviderEventId(job, "ai_person_plate"),
      provider: visual.provider,
      model: visual.model,
      durationSec: null,
      requestBytes: Buffer.byteLength(visualPrompt),
      label: "ai_person_plate",
      criteria: jobVideoPriceCriteria(job),
      costPaise: await computeVideoCostPaise({
        provider: visual.provider,
        model: visual.model,
        durationSec: null,
        variantCriteria: jobVideoPriceCriteria(job),
        providerReportedActualUsd: visual.providerReportedActualUsd,
        videoTokens: visual.videoTokens,
      }).catch(() => null),
      ...(visual.providerReportedActualUsd !== undefined
        ? { providerReportedActualUsd: visual.providerReportedActualUsd } : {}),
      ...(visual.videoTokens !== undefined ? { videoTokens: visual.videoTokens } : {}),
    };
    let result;
    try {
      // Price the provider's actual raw output, never locally repeated seconds.
      const rawVisualDurationSec = (
        await verifyRenderedVideo(visual.buffer, {
          minDurationSec: 0.1,
          label: "AI-person provider plate",
        })
      ).durationSec;
      visualEvent.durationSec = rawVisualDurationSec;
      visualEvent.costPaise = await computeVideoCostPaise({
        provider: visual.provider,
        model: visual.model,
        durationSec: rawVisualDurationSec,
        variantCriteria: visualEvent.criteria,
        providerReportedActualUsd: visual.providerReportedActualUsd,
        videoTokens: visual.videoTokens,
      }).catch(() => null);
      const extendedVisual = await loopVideoPlateToDuration(visual.buffer, plateDurationSec);
      options.generatedLipSyncBasePath = await uploadToStorage(job.tenantId, visual.buffer, "video/mp4");
      options.generatedLipSyncAudioPath = await uploadToStorage(job.tenantId, narration.wav, "audio/wav");
      await setJob(job.id, { options });
      const replicateDef = getVideoGenProviderDef("replicate");
      const apiKey = replicateDef ? await resolveVideoGenApiKey(replicateDef) : null;
      onStage("Syncing the lips");
      const dialogueLipSyncDef =
        options.characterDialogue?.lipSyncModel === SYNC_LIPSYNC_2.model
          ? SYNC_LIPSYNC_2
          : options.characterDialogue?.lipSyncModel === LATENT_SYNC.model
            ? LATENT_SYNC
            : lipSyncModelForQuality(options.lipSyncQuality);
      await requirePricedVideoCall(
        "replicate",
        dialogueLipSyncDef.model,
        narration.totalDurationSec,
        videoPriceCriteria({ hasReferenceVideo: true }),
      );
      result = await generateLipSyncWithReplicate(
        {
          source: { buffer: extendedVisual, mimeType: "video/mp4" },
          audio: { buffer: narration.wav, mimeType: "audio/wav" },
          def: dialogueLipSyncDef,
          durationSec: narration.totalDurationSec,
          meterCtx: lipSyncMeterContext(job, "lip_sync"),
        },
        apiKey,
      );
    } catch (error) {
      throw new PartialVideoProviderWorkError([visualEvent], error);
    }
    const lipSyncEvent = await checkpointProviderRender(
      job,
      result,
      "lip_sync",
      narration.totalDurationSec,
    );
    const checkpointRow = (
      await db.select({ options: videoGenerationsTable.options })
        .from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, job.id))
        .limit(1)
    )[0];
    if (checkpointRow?.options?.renderCheckpoint) {
      const checkpointOptions = structuredClone(checkpointRow.options);
      checkpointOptions.renderCheckpoint!.providerEvents = [visualEvent, lipSyncEvent];
      await db.update(videoGenerationsTable).set({ options: checkpointOptions }).where(eq(videoGenerationsTable.id, job.id));
    }
    const rawLipSyncDurationSec = (
      await verifyRenderedVideo(result.buffer, {
        minDurationSec: 0.1,
        label: "AI-person lip-sync provider output",
      })
    ).durationSec;
    const lipSyncCostPaise = await computeVideoCostPaise({
      provider: result.provider,
      model: result.model,
      durationSec: rawLipSyncDurationSec,
      variantCriteria: lipSyncEvent.criteria,
    }).catch(() => null);
    lipSyncEvent.durationSec = rawLipSyncDurationSec;
    lipSyncEvent.costPaise = lipSyncCostPaise;
    const { replaceAudio: replaceDialogueAudio } = await import("../localization/dub");
    const completeDialogue = await replaceDialogueAudio(await preserveLipSyncTail(result.buffer, visual.buffer), narration.wav);
    return {
      buffer: completeDialogue,
      provider: result.provider,
      model: result.model,
      providerEvents: [
        visualEvent,
        lipSyncEvent,
      ],
      // The plate was preflighted against a conservative estimate. Validate
      // the delivered video against the real synthesized track as well, so a
      // provider-truncated plate can never be delivered with dialogue cut off.
      qa: {
        expectedDurationSec: await actualClipDuration(completeDialogue),
        minDurationSec: narration.totalDurationSec,
        expectAudio: true,
        label: "dialogue lip-sync video",
      },
    };
  }

  if (job.engine === "lip_sync") {
    // Kill switch gates the execution path too, not just the enqueue route:
    // a job queued moments before the switch flipped fails cleanly (and is
    // refunded by the caller) instead of spending on a disabled feature.
    if (!(await isFeatureEnabled("lipSync").catch(() => true))) {
      throw new VideoJobInputError("Lip-synced videos are currently turned off.");
    }
    // Defense-in-depth on the consent hard gate: the route already refuses
    // unconsented requests, but a job row that reaches execution without the
    // recorded consent (recovery, manual insertion, legacy shape) must never
    // synthesize a likeness.
    if (options.lipSyncConsent !== true) {
      throw new VideoJobInputError(
        "This job is missing the recorded likeness consent, so it was not generated.",
      );
    }
    // Two shapes of source, and the route guarantees exactly one is set:
    // an existing video of a person, or a single portrait still.
    const portraitPath = options.sourceImagePath ?? null;
    const sourcePath = options.sourceVideoPath ?? null;
    if (!sourcePath && !portraitPath) {
      throw new VideoJobInputError("No base video or portrait provided.");
    }

    const selection = await getVideoGenSelection();
    const lipSyncDef = portraitPath
      ? portraitLipSyncModel(selection.lipSyncPortraitModel)
      : lipSyncModelForQuality(options.lipSyncQuality);
    if (!lipSyncDef) {
      throw new VideoJobInputError(
        "Portrait lip sync is not configured on this platform yet. Ask an admin to set a portrait lip-sync model, or upload a video instead.",
      );
    }

    let source: { buffer: Buffer; mimeType: string };
    if (portraitPath) {
      source = await loadTenantObject(
        portraitPath,
        job.tenantId,
        MAX_SOURCE_IMAGE_BYTES,
        "Portrait",
      );
      if (!ALLOWED_LIP_SYNC_IMAGE_TYPES.has(source.mimeType)) {
        throw new VideoJobInputError(
          "Unsupported portrait type. Please upload a PNG, JPEG, or WebP image.",
        );
      }
    } else {
      source = await loadTenantObject(
        sourcePath!,
        job.tenantId,
        MAX_SOURCE_VIDEO_BYTES,
        "Base video",
      );
      if (!ALLOWED_SOURCE_VIDEO_TYPES.has(source.mimeType)) {
        throw new VideoJobInputError(
          "Unsupported base video type. Please upload an MP4, MOV, or WebM video.",
        );
      }
    }

    // The voice track: an uploaded recording wins, otherwise the script is
    // synthesised as it always was. Uploading is the point — a real voice
    // note or an actor's take beats any stock narrator, and synthesising
    // stays the default so nothing about existing jobs changes.
    let audio: { buffer: Buffer; mimeType: string };
    if (options.audioPath) {
      onStage("Loading your voice track");
      audio = await loadTenantObject(
        options.audioPath,
        job.tenantId,
        MAX_LIP_SYNC_AUDIO_BYTES,
        "Voice track",
      );
      if (!ALLOWED_LIP_SYNC_AUDIO_TYPES.has(audio.mimeType)) {
        throw new VideoJobInputError(
          "Unsupported voice track type. Please upload an MP3, M4A, WAV, or OGG file.",
        );
      }
    } else {
      const script = job.prompt?.trim();
      if (!script) throw new VideoJobInputError("No script provided.");
      // Same voice resolution as topic videos: the kit's cloned brand voice
      // first (behind its own kill switch, whole-track fallback inside the
      // synthesizer), then the chosen or preset stock voice.
      const brandVoiceCloneEnabled = await isFeatureEnabled("brandVoiceClone").catch(() => true);
      const branding = await loadVideoBranding(job.tenantId, options.brandKitId ?? null).catch(
        (err) => {
          logger.warn({ err, jobId: job.id }, "Brand kit lookup failed; using stock voices");
          return null;
        },
      );
      const clonedVoice = brandVoiceCloneEnabled ? (branding?.clonedVoice ?? null) : null;
      const voice = resolveNarrationVoice(options.voice, branding?.presetVoice);
      onStage("Voicing your script");
      const narration = await synthesizeNarration(splitIntoSentences(script), voice, {
        clonedVoice,
        billing: {
          tenantId: job.tenantId,
          refKind: "videoJob",
          refId: String(job.id),
          funding: videoMeterContext(job, "lip-sync-tts").funding,
          operationScope: { jobId: job.id, cueIndex: 0, stage: "lip-sync-tts" },
          operationFamilyKey: videoMeterContext(job, "lip-sync-tts").operationKey,
        },
        meterContext: videoMeterContext(job, "lip-sync-tts"),
      });
      audio = { buffer: narration.wav, mimeType: "audio/wav" };
    }

    const audioDurationSec = await probeNarrationWavDurationSec(audio.buffer);
    let preparedSource = source;
    if (sourcePath) {
      // Fit uploaded footage to the actual voice-track duration and give the
      // model enough face pixels before spending on it.
      onStage("Preparing your video");
      const prepared = await prepareLipSyncSource(source, audioDurationSec);
      if (prepared.tooSmall) {
        throw new VideoJobInputError(
          `Your video is only ${prepared.height}p. Lip sync needs at least ${MIN_USABLE_HEIGHT}p ` +
            "to redraw a mouth cleanly — please upload a higher-quality clip.",
        );
      }
      if (prepared.excessive) {
        throw new VideoJobInputError(
          `Your script runs about ${Math.ceil(prepared.overrunSec)}s longer than your video. ` +
            "Please shorten the script or upload a longer clip.",
        );
      }
      preparedSource = prepared.video;
    }

    // Lip sync is pinned to Replicate — it is the input contract (a face plus
    // audio) that makes this feature, not an interchangeable video model — so
    // the key is resolved directly rather than via provider selection.
    const replicateDef = getVideoGenProviderDef("replicate");
    const apiKey = replicateDef ? await resolveVideoGenApiKey(replicateDef) : null;
    const modelOverride =
      portraitPath || options.lipSyncQuality === "high"
        ? null
        : await resolveLipSyncModelRef();
    const effectiveLipSyncModel =
      modelOverride?.split(":")[0] || lipSyncDef.model;
    if (sourcePath) {
      // The selected file is the user's source segment. Keep that complete
      // file, not the narration-length derivative submitted for funded sync.
      options.generatedLipSyncBasePath = sourcePath;
      options.generatedLipSyncAudioPath = options.audioPath ?? await uploadToStorage(job.tenantId, audio.buffer, audio.mimeType);
      await setJob(job.id, { options });
    }
    onStage("Syncing the lips");
    await requirePricedVideoCall(
      "replicate",
      effectiveLipSyncModel,
      options.durationSec ?? 5,
      videoPriceCriteria({ hasReferenceVideo: Boolean(sourcePath) }),
    );
    const result = await generateLipSyncWithReplicate(
      {
        source: preparedSource,
        audio,
        def: lipSyncDef,
        durationSec: audioDurationSec,
        meterCtx: lipSyncMeterContext(job, "lip_sync"),
      },
      apiKey,
      modelOverride,
    );
    const event = await checkpointProviderRender(
      job,
      result,
      "lip_sync",
      options.durationSec ?? 5,
    );
    const { replaceAudio: replaceSyncAudio } = await import("../localization/dub");
    const completeSync = sourcePath
      ? await replaceSyncAudio(await preserveLipSyncTail(result.buffer, source.buffer), audio.buffer)
      : result.buffer;
    return {
      // The output keeps the source's own framing, so no aspect
      // normalization: padding someone's footage would only shrink them.
      buffer: completeSync,
      provider: result.provider,
      model: result.model,
      providerEvents: [event],
      qa: {
        minDurationSec: Math.max(0.5, audioDurationSec),
        expectAudio: true,
        // The synced video must be as long as the voice it was synced to. A
        // model that truncates leaves the end of the script unspoken — which
        // is the failure the matched lengths above exist to prevent, so it is
        // asserted rather than assumed.
        expectedDurationSec: await actualClipDuration(completeSync),
        label: "lip-sync video",
      },
    };
  }

  if (job.engine === "topic_to_video") {
    // Check again on the claimed worker, including storyboard resumes. A job
    // queued before the switch flipped must not call a text, TTS or video provider.
    if (options.hybridStory?.screenDemo &&
      !(await isFeatureEnabled("screenDemoVideo").catch(() => true))) {
      throw new VideoJobInputError("App Walkthrough videos are currently turned off.");
    }
    // Brand kit → video (opt-in, fail-soft): voice for the script, accent
    // for the captions, logo for the corner watermark. Gated by the Brand
    // Video kill switch so already-queued branded jobs render unbranded
    // when the feature is turned off.
    const brandVideoEnabled = await isFeatureEnabled("brandVideo").catch(() => true);
    const branding = await loadVideoBranding(
      job.tenantId,
      brandVideoEnabled ? (options.brandKitId ?? null) : null,
    ).catch(
      (err) => {
        logger.warn({ err, jobId: job.id }, "Brand kit lookup failed; rendering unbranded");
        return null;
      },
    );
    let watermark: Buffer | null = null;
    if (branding?.watermarkPath) {
      try {
        watermark = (
          await loadTenantObject(
            branding.watermarkPath,
            job.tenantId,
            MAX_SOURCE_IMAGE_BYTES,
            "Brand logo",
          )
        ).buffer;
      } catch (err) {
        logger.warn({ err, jobId: job.id }, "Brand logo load failed; skipping watermark");
      }
    }

    // Brand voice (opt-in, fail-soft): narration spoken in the kit's cloned
    // voice. Gated by its own kill switch so already-queued jobs fall back to
    // the stock voices when the feature is turned off; the narration layer
    // additionally falls back whole-track when the provider fails.
    const brandVoiceCloneEnabled = await isFeatureEnabled("brandVoiceClone").catch(() => true);
    const clonedVoice = brandVoiceCloneEnabled ? (branding?.clonedVoice ?? null) : null;
    // An explicit stock-voice choice on the job wins; otherwise the kit's
    // preferred preset voice; otherwise the default narrator.
    const effectiveVoice: NarrationVoice = resolveNarrationVoice(
      options.voice,
      branding?.presetVoice,
    );

    // Reference style (opt-in, fail-soft): a saved profile's pacing and hook
    // shape steer the script writer. A deleted or foreign profile is ignored.
    // Gated by the Reference Styles kill switch so already-queued jobs render
    // unstyled when the feature is turned off.
    // New jobs capture legacy profile guidance in resolvedCreativeBrief at
    // enqueue. Only legacy rows without that snapshot may consult the mutable
    // profile table.
    const referenceStylesEnabled = await isFeatureEnabled("referenceStyles").catch(() => true);
    const referenceStyle =
      !options.resolvedCreativeBrief && referenceStylesEnabled
        ? await loadStyleGuidance(job.tenantId, options.styleProfileId ?? null).catch((err) => {
            logger.warn({ err, jobId: job.id }, "Style profile lookup failed; ignoring it");
            return null;
          })
        : null;
    const visualsSource =
      options.visualsSource === "character"
        ? "character"
        : options.visualsSource === "ai"
          ? "ai"
          : options.visualsSource === "ai_video"
            ? "ai_video"
            : "stock";

    // Curated presenter-overlay templates are topic jobs with a tenant-owned
    // continuous presenter plate. They keep the take's real audio and replace
    // the ordinary TTS/cut-driven topic pipeline with a durable timed B-roll
    // snapshot. The snapshot is persisted before review or render, so retries
    // never re-plan or re-search third-party libraries.
    if (options.presenterVideoPath && options.videoTemplateId) {
      const presenterPath = options.presenterVideoPath;
      if (!presenterPath.startsWith(`/objects/${job.tenantId}/`)) {
        throw new VideoJobInputError("Invalid presenter video path.");
      }
      const uploadedPresenter = await loadTenantObject(
        presenterPath,
        job.tenantId,
        MAX_SOURCE_VIDEO_BYTES,
        "Presenter video",
      );
      if (!ALLOWED_SOURCE_VIDEO_TYPES.has(uploadedPresenter.mimeType)) {
        throw new VideoJobInputError(
          "Unsupported presenter video type. Please upload an MP4, MOV, or WebM video.",
        );
      }
      const script = job.prompt?.trim();
      if (!script) throw new VideoJobInputError("No presenter script provided.");

      onStage("Preparing the presenter video");
      const presenterVideo = await normalizeVideo(uploadedPresenter.buffer, aspectRatio);
      const stockSource = isStockSourceChoice(options.stockSource) ? options.stockSource : "auto";
      let snapshot = options.presenterBroll;
      if (!snapshot) {
        throw new VideoJobInputError(
          "This presenter job has no funded B-roll plan. Start a new generation.",
        );
      }
      // Review is planning-only. Resolve stock/generated assets only after the
      // user approves, so a discard or expiry cannot leave provider spend.
      if (!job.storyboard && options.reviewStoryboard) {
        return { paused: true, storyboard: presenterStoryboard(snapshot) };
      }
      let presenterEvents: VideoProviderEvent[] = unaccountedPresenterBrollEvents(snapshot);
      const checkpoint = async (next: typeof snapshot) => {
        snapshot = next;
        presenterEvents = unaccountedPresenterBrollEvents(next);
        await setJob(job.id, {
          options: { ...options, presenterBroll: next },
        });
      };
      try {
        if (job.storyboard) {
          snapshot = await syncReviewedPresenterBroll({
            snapshot,
            storyboard: job.storyboard,
            aspectRatio,
            meterContext: videoMeterContext(job, "presenter-broll-review"),
            visualsSource,
            stockSource,
            upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
            load: async (objectPath) =>
              (
                await loadTenantObject(
                  objectPath,
                  job.tenantId,
                  MAX_SOURCE_VIDEO_BYTES,
                  "Presenter B-roll asset",
                )
              ).buffer,
            onStage,
            onCheckpoint: checkpoint,
          });
        }
        snapshot = await resolvePresenterBrollAssets({
          snapshot,
          aspectRatio,
          meterContext: videoMeterContext(job, "presenter-broll-assets"),
          visualsSource,
          stockSource,
          upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
          load: async (objectPath) =>
            (
              await loadTenantObject(
                objectPath,
                job.tenantId,
                MAX_SOURCE_VIDEO_BYTES,
                "Presenter B-roll asset",
              )
            ).buffer,
          onStage,
          onCheckpoint: checkpoint,
        });
        presenterEvents = unaccountedPresenterBrollEvents(snapshot);
        await setJob(job.id, {
          options: { ...options, presenterBroll: snapshot },
          ...(job.storyboard ? { storyboard: presenterStoryboard(snapshot) } : {}),
        });

        let buffer = await renderPresenterBroll({
          presenterVideo,
          snapshot,
          aspectRatio,
          subtitles: options.subtitles ?? false,
          captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
          accentColor: branding?.accentColor ?? null,
          watermark,
          load: async (objectPath, assetKind) => {
            const asset = await loadTenantObject(
              objectPath,
              job.tenantId,
              assetKind === "image" ? MAX_SOURCE_IMAGE_BYTES : MAX_SOURCE_VIDEO_BYTES,
              "Presenter B-roll asset",
            );
            const allowed =
              assetKind === "image"
                ? ALLOWED_IMAGE_TYPES.has(asset.mimeType)
                : ALLOWED_SOURCE_VIDEO_TYPES.has(asset.mimeType);
            if (!allowed) {
              throw new VideoJobInputError("A saved presenter B-roll asset has an unsupported type.");
            }
            return asset.buffer;
          },
          onStage,
        });
        let music: Buffer | null = null;
        if (options.musicPath) {
          music = await resolveMusic(
            job,
            { ...options, musicPrompt: null },
            snapshot.durationMs / 1000,
            onStage,
          );
        } else if (options.musicPrompt?.trim()) {
          const saved = options.presenterMusicCheckpoint;
          if (saved?.path) {
            music = (
              await loadTenantObject(saved.path, job.tenantId, MAX_MUSIC_BYTES, "Saved music")
            ).buffer;
            if (!saved.event.accounted) presenterEvents.push(saved.event);
          } else {
            onStage("Composing the music");
            const requestedDurationSec = musicGenDurationSec(snapshot.durationMs / 1000);
            const criteria = videoPriceCriteria({});
            await requirePricedVideoCall(
              "replicate",
              MUSICGEN_MODEL,
              requestedDurationSec,
              criteria,
            );
            music = await generateMusicBed(
              options.musicPrompt,
              snapshot.durationMs / 1000,
              videoMeterContext(job, "presenter_music"),
            );
            const event: VideoProviderEvent = {
              eventId: videoProviderEventId(job, "presenter_music"),
              provider: "replicate",
              model: MUSICGEN_MODEL,
              durationSec: requestedDurationSec,
              requestBytes: Buffer.byteLength(options.musicPrompt),
              label: "presenter_music",
              criteria,
              costPaise: await computeVideoCostPaise({
                provider: "replicate",
                model: MUSICGEN_MODEL,
                durationSec: requestedDurationSec,
                variantCriteria: criteria,
              }).catch(() => null),
            };
            presenterEvents.push(event);
            const checkpoint = {
              provider: "replicate",
              model: MUSICGEN_MODEL,
              durationSec: requestedDurationSec,
              event,
            };
            await setJob(job.id, {
              options: { ...options, presenterBroll: snapshot, presenterMusicCheckpoint: checkpoint },
            });
            const path = await uploadToStorage(job.tenantId, music, "audio/mpeg");
            await setJob(job.id, {
              options: {
                ...options,
                presenterBroll: snapshot,
                presenterMusicCheckpoint: { ...checkpoint, path },
              },
            });
          }
        }
        if (music) buffer = await mixMusicIntoVideo(buffer, music);
        return {
          buffer,
          provider: null,
          model: null,
          // An empty list is intentional: stock-only presenter jobs have zero
          // paid video provider events rather than an unknown synthetic ffmpeg event.
          providerEvents: presenterEvents,
          qa: {
            expectedDurationSec: snapshot.durationMs / 1000,
            expectAudio: true,
            label: "presenter B-roll video",
          },
        };
      } catch (error) {
        throw new PartialVideoProviderWorkError(presenterEvents, error);
      }
    }

    // Script variant: chosen in the studio, layered over the shared script
    // rules by the Prompt Kit. An unknown value degrades to the base prompt
    // rather than failing the job.
    const scriptVariant = isPromptVariantKey(options.scriptVariant)
      ? options.scriptVariant
      : null;
    const creative = compileCreativeBrief(options.resolvedCreativeBrief);
    const compiledReferenceStyle = [
      referenceStyle,
      creative.script,
      creative.storyboard,
      creative.stock,
    ].filter(Boolean).join("\n") || null;

    const reviewable = topicStoryboardEligible(job);

    if (
      !job.storyboard &&
      options.guidedStory &&
      options.guidedStoryRenderFlow?.version === 1 &&
      options.guidedStoryRenderFlow.mode === "direct_video"
    ) {
      if (
        options.resolvedVideoModel?.provider === "atlascloud" &&
        !isAtlasReferenceModel(options.resolvedVideoModel.model)
      ) {
        throw new VideoJobInputError(
          "Guided Story Atlas rendering requires a frozen reference-to-video model.",
        );
      }
      if (options.resolvedVideoModel?.provider === "atlascloud") {
        const participatingRoleIds = new Set(
          options.guidedStory.script.scenes.flatMap((scene) => scene.roleIds),
        );
        const unsafeMember = options.guidedStory.cast.find((member) =>
          participatingRoleIds.has(member.roleId) &&
          (
            member.referenceSource !== "generated" ||
            member.requiresBytePlusAsset === true
          )
        );
        if (unsafeMember) {
          throw new VideoJobInputError(
            `Guided Story role ${unsafeMember.roleId} cannot use Atlas Cloud: uploaded, legacy, and BytePlus-verified identities are not allowed.`,
          );
        }
      }
      // New Guided Story attempts have already crossed their script, cast,
      // reference-sheet and backdrop approval boundaries. Build the immutable
       // execution board only as an internal per-scene receipt/checkpoint
       // container. Atlas reference-to-video attaches every participating
       // character's approved sheet and outfit (Wan as signed URLs, Seedance
       // through the Asset Library); other providers retain the approved
       // active-speaker opening-frame input.
      // No generated preview, preview checkpoint, or review pause is created.
      const storyboard = guidedStoryStoryboard(options.guidedStory);
      storyboard.scenes = storyboard.scenes.map((scene) => {
        const scriptSceneId = scene.guidedStory?.scriptSceneId ?? scene.id;
        const scriptScene = options.guidedStory!.script.scenes.find(
          (candidate) => candidate.id === scriptSceneId,
        );
        const activeRoleId =
          scriptScene?.lines.find(
            (line) => line.kind === "dialogue" && line.ownerRoleId,
          )?.ownerRoleId ??
          scriptScene?.roleIds[0] ??
          null;
        const primary = options.guidedStory!.cast.find(
          (member) => member.roleId === activeRoleId,
        );
        const approval = activeRoleId
          ? options.guidedStory!.castApprovals?.roles[activeRoleId]
          : null;
        const reusedFootage = options.guidedFootageReuse?.scenes.some(item => item.sceneId === scene.id);
        const reuseBackdrop = reusedFootage
          ? effectiveGuidedBackdrop(options.guidedStory!, scene.guidedStory?.scriptSceneId ?? scene.id)?.reference?.imagePath
          : null;
        // A product-only shot (no cast) starts from the product photo of the
        // angle it shows; its bytes are re-verified before the paid call.
        const productOnlyInput = !primary && scene.guidedStory?.visuals.productHero
          ? scene.guidedStory.visuals.products?.find((product) => product.displayMode === "in_scene")?.imagePath ?? null
          : null;
        const approvedCharacterInput = reuseBackdrop ?? productOnlyInput ??
          (
          primary?.outfit?.referenceImagePath &&
          approval?.outfit?.referenceImagePath === primary.outfit.referenceImagePath
            ? primary.outfit.referenceImagePath
            : primary?.character.referenceImagePath &&
                approval?.character.referenceImagePath ===
                  primary.character.referenceImagePath
              ? primary.character.referenceImagePath
              : null);
        if (
          options.resolvedVideoModel?.provider !== "atlascloud" &&
          !approvedCharacterInput
        ) {
          throw new VideoJobInputError(
            `Guided Story scene ${scene.id} has no approved primary-character outfit or identity input.`,
          );
        }
        return {
          ...scene,
          previewPath: approvedCharacterInput,
          previewCheckpoint: null,
        };
      });
      await setJob(job.id, { storyboard });
      return produceVideo({ ...job, storyboard }, onStage);
    }

    // Hybrid templates deliberately have their own planner: one narrated script
    // is recorded once, then its complete cue sequence is partitioned into the
    // portable character/animation role pattern before the review pause.
    if (!job.storyboard && options.hybridStory) {
      const hybrid = options.hybridStory;
      if (hybrid.lipSyncConsent !== true) {
        throw new VideoJobInputError("This hybrid story is missing recorded lip-sync consent.");
      }
      const screenDemo = hybrid.screenDemo ?? null;
      if (hybrid.pattern.some((beat) => beat.kind === "screen_demo") && !screenDemo) {
        throw new VideoJobInputError("This App Walkthrough is missing its screen recording.");
      }
      if (screenDemo && !hybrid.pattern.some((beat) => beat.kind === "screen_demo")) {
        throw new VideoJobInputError("This App Walkthrough has no screen demo beat.");
      }
      let screenDemoScript: string | null = null;
      let screenDemoRecording: Buffer | null = null;
      const loadScreenDemoRecording = async () => {
        screenDemoRecording ??= (await loadTenantObject(
          screenDemo!.recordingPath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Screen recording",
        )).buffer;
        return screenDemoRecording;
      };
      if (screenDemo) {
        try {
          const resolved = await resolveScreenDemoScript({
            screenDemo,
            brief: job.prompt ?? "",
            brandName: branding?.brandName ?? null,
            brandVoice: withComplianceVoice(branding?.voiceHint ?? null, options.compliance),
            loadRecording: loadScreenDemoRecording,
            textClient: async () => {
              const tenant = (await db.select({ aiModel: tenantsTable.aiModel }).from(tenantsTable)
                .where(eq(tenantsTable.id, job.tenantId)).limit(1))[0];
              const text = await getTextGenClient(
                tenant?.aiModel ?? "gpt-5.4", videoMeterContext(job, "screen-demo-script"),
                { capability: "multimodal" },
              );
              return { client: text.client, model: text.model, requestParams: usageAccountingParams(text.provider) };
            },
            onStage,
          });
          screenDemoScript = resolved.script;
          if (resolved.generated) {
            // The job is already claimed by one worker. Preserve the latest
            // options under a row lock so recovery/funding metadata cannot be
            // overwritten by the stale enqueue snapshot.
            const frozen = await db.transaction(async (tx) => {
              const [row] = await tx.select().from(videoGenerationsTable)
                .where(eq(videoGenerationsTable.id, job.id)).for("update");
              if (!row || row.status !== "processing" ||
                row.options?.hybridStory?.screenDemo?.recordingPath !== screenDemo.recordingPath) {
                throw new VideoJobInputError("The App Walkthrough job changed before its script could be saved.");
              }
              const current = row.options.hybridStory.screenDemo;
              const updated = {
                ...row.options,
                hybridStory: {
                  ...row.options.hybridStory,
                  screenDemo: { ...current, generatedScript: current.generatedScript?.trim() || resolved.script },
                },
              };
              await tx.update(videoGenerationsTable).set({ options: updated })
                .where(eq(videoGenerationsTable.id, job.id));
              return updated;
            });
            screenDemoScript = frozen.hybridStory.screenDemo.generatedScript!;
            // Funding immediately below uses job.options (this same object).
            // Keep it in sync or that write would erase the script checkpoint.
            Object.assign(options, frozen);
          }
        } catch (error) {
          if (error instanceof ScreenDemoInputError) throw new VideoJobInputError(error.message);
          throw error;
        }
      }
      const drafted = await planTopicStoryboard({
        characterSnapshot: options.characterSnapshot,
        tenantId: job.tenantId, meterContext: videoMeterContext(job, "hybrid-planner"),
        videoJobId: job.id, topic: job.prompt ?? "", aspectRatio, voice: effectiveVoice, clonedVoice,
        paragraphCount: options.paragraphCount ?? 1, templateRuntime: options.templateRuntime ?? null,
        visualsSource: "ai_video", characterId: null, outfitId: null, wardrobeNotes: null,
        brandVoice: withComplianceVoice(branding?.voiceHint ?? null, options.compliance), referenceStyle: compiledReferenceStyle,
        creativeVisualGuidance: withComplianceVisual(creative.visual, options.compliance), scriptVariant,
        suppliedPlan: null, materializePreviews: false,
        approvedScript: screenDemoScript,
        upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType), onStage,
      });
      if (!drafted.narration) throw new VideoJobInputError("Hybrid planner did not create narration.");
      const planned = planHybridStoryBeats({
        pattern: hybrid.pattern,
        sentences: drafted.narration.cues.map((cue) => cue.text),
      });
      let cueOffset = 0;
      const scenes = planned.map((beat, index) => {
        const count = splitIntoSentences(beat.text).length;
        const start = drafted.narration!.cues[cueOffset]?.startSec;
        cueOffset += count;
        const end = cueOffset < drafted.narration!.cues.length
          ? drafted.narration!.cues[cueOffset]!.startSec
          : drafted.narration!.totalDurationSec;
        if (start === undefined || end <= start) throw new VideoJobInputError("Hybrid planner produced invalid cue coverage.");
        const maxDuration = hybrid.pattern[beat.patternIndex]?.maxDurationSeconds;
        if (!maxDuration || end - start > maxDuration + 0.1) {
          throw new VideoJobInputError(
            `Hybrid ${beat.role} exceeds its template timing limit after narration was voiced.`,
          );
        }
        return {
          id: `h${index + 1}`, text: beat.text, visual: beat.visual,
          // The approved visual timeline includes the full recording; the
          // shorter narration slice remains anchored to its original cues.
          durationSec: beat.type === "screen_demo"
            ? Math.max(end - start, screenDemo!.recordingDurationSec)
            : end - start,
          previewPath: null as string | null,
          outfitId: beat.type === "character_speaking" ? hybrid.outfitId : null,
          beatType: beat.type, hybridRole: beat.role, patternIndex: beat.patternIndex,
        };
      });
      for (const scene of scenes) {
        if (scene.beatType !== "screen_demo") continue;
        try {
          scene.previewPath = await uploadToStorage(
            job.tenantId, await extractPosterFrame(await loadScreenDemoRecording()), "image/png",
          );
        } catch (err) {
          logger.warn({ err, jobId: job.id }, "Screen recording poster failed; review shows no thumbnail");
        }
      }
      if (cueOffset !== drafted.narration.cues.length) {
        throw new VideoJobInputError("Hybrid planner did not assign all narration cues.");
      }
      const storyboard: VideoStoryboard = {
        ...drafted, mode: "hybrid_character_story", visualsSource: "ai_video", timelineLocked: true,
        durationBounds: null, scenes,
      };
      storyboard.narration!.event = {
        eventId: videoProviderEventId(job, "hybrid_narration"),
        provider: drafted.narration.provider ?? "tts",
        model: drafted.narration.model ?? effectiveVoice,
        durationSec: storyboard.narration!.totalDurationSec,
        requestBytes: Buffer.byteLength(storyboard.narration!.cues.map((cue) => cue.text).join(" ")),
        label: "hybrid_narration",
        costPaise: drafted.narration.costPaise ?? null,
        accountingMode: drafted.narration.accountingMode ?? "unmetered",
        unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
      };
      assertHybridStoryBeatPlan(planned.map((beat, index) => ({
        ...beat, startSec: scenes.slice(0, index).reduce((sum, scene) => sum + scene.durationSec, 0),
        endSec: scenes.slice(0, index + 1).reduce((sum, scene) => sum + scene.durationSec, 0),
      })));
      const funded = await fundPlannedTemplateVisualWork(job, storyboard);
      if (!funded.funded) return { paused: true, storyboard, fundingError: funded.error };
      await setJob(job.id, { storyboard, options: funded.job.options });
      if (options.reviewStoryboard !== false) return { paused: true, storyboard };
      return produceVideo({ ...job, storyboard, options: funded.job.options }, onStage);
    }

    // A storyboard already on the row means this run is the resume: the plan
    // was approved, so render it instead of planning again.
    if (job.storyboard) {
      let board = job.storyboard;
      if (options.referenceImages?.length) {
        const assigned = board.scenes.flatMap((scene) => scene.referenceImageIds ?? []);
        if (options.referenceImages.some((ref) =>
          !assigned.includes(ref.id) || !board.referenceImages?.some((saved) =>
            saved.id === ref.id && saved.sha256 === ref.sha256 &&
            saved.objectPath === ref.objectPath && saved.mode === ref.mode))) {
          throw new VideoJobInputError("The frozen uploaded-reference mapping is missing or changed. Start a new video; no supplied image will be ignored.");
        }
      }
      const creativeIssues = lintStoryboardCreativeBrief(board, options.resolvedCreativeBrief);
      if (creativeIssues.length > 0) {
        throw new VideoJobInputError(
          `Storyboard cannot render until its creative brief issues are fixed: ${creativeIssues
            .map((issue) => `"${issue.term}"`)
            .join(", ")}.`,
        );
      }
      // Profession compliance (NMC / ICAI): last gate before any billable
      // render. Review-level flags were acknowledged at approval; anything
      // blocking still stops the render here, whichever route led to it.
      assertStoryboardRenderCompliance(board, options);
      const legacyPrivacy = options.recovery?.privacyRecovery;
      if (legacyPrivacy) {
        const scene = board.scenes.find((candidate) => candidate.id === legacyPrivacy.sceneId);
        if (
          !scene ||
          scene.privacyRecovery?.status !== "pending" ||
          legacyPrivacy.code !== OPENROUTER_INPUT_IMAGE_PRIVACY_CODE
        ) {
          throw new VideoJobInputError(
            "The saved privacy-recovery scene changed before generation could resume.",
          );
        }
        await recoverGeneratedStoryboardKeyframe({
          job,
          storyboard: board,
          scene,
          aspectRatio,
          error: new OpenRouterInputImagePrivacyError(scene.privacyRecovery.inputIndex),
        });
      }
      if (board.mode === "hybrid_character_story") {
        const hybrid = options.hybridStory;
        if (!hybrid || hybrid.lipSyncConsent !== true) {
          throw new VideoJobInputError("This hybrid story is missing recorded lip-sync consent.");
        }
        if (board.scenes.some((scene) => scene.beatType === "screen_demo") &&
          !hybrid.screenDemo) {
          throw new VideoJobInputError("This App Walkthrough is missing its screen recording.");
        }
        if (!hybrid.characterSnapshot) {
          throw new VideoJobInputError("This hybrid story is missing its immutable character snapshot.");
        }
        const refreshed = await refreshEditedNarration({
          tenantId: job.tenantId,
          meterContext: videoMeterContext(job, "hybrid-narration"),
          videoJobId: job.id,
          storyboard: board,
          voice: effectiveVoice,
          clonedVoice,
          upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
          onStage,
          maxSceneDurationSec: (scene) =>
            hybrid.pattern[scene.patternIndex ?? -1]?.maxDurationSeconds ?? null,
        });
        if (refreshed) {
          board = {
            ...refreshed,
            narration: refreshed.narration
              ? {
                  ...refreshed.narration,
                  event: {
                    eventId: videoProviderEventId(job, "hybrid_narration_review"),
                    provider: refreshed.narration.provider ?? "tts",
                    model: refreshed.narration.model ?? effectiveVoice,
                    durationSec: refreshed.narration.totalDurationSec,
                    requestBytes: Buffer.byteLength(
                      refreshed.narration.cues.map((cue) => cue.text).join(" "),
                    ),
                    label: "hybrid_narration_review",
                    costPaise: refreshed.narration.costPaise ?? null,
                    accountingMode: refreshed.narration.accountingMode ?? "unmetered",
                    unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
                  },
                }
              : null,
          };
          await setJob(job.id, { storyboard: board });
        }
        // A narration edit changes spoken timings, not the length of the
        // uploaded footage. Keep the approved visual timeline honest.
        if (hybrid.screenDemo) {
          for (const scene of board.scenes) {
            if (scene.beatType === "screen_demo") {
              scene.durationSec = Math.max(scene.durationSec, hybrid.screenDemo.recordingDurationSec);
            }
          }
          if (refreshed) await setJob(job.id, { storyboard: board });
        }
        const beats = board.scenes.map((scene) => ({
          id: scene.id,
          type: scene.beatType ?? "story_animation",
          role: scene.hybridRole ?? "story_animation",
          patternIndex: scene.patternIndex ?? 0,
          text: scene.text,
          visual: scene.visual,
          startSec: 0,
          endSec: scene.durationSec,
        }));
        // Rebuild offsets from the persisted narration rather than trusting an
        // editable duration field.  Opening, closing and role order are hard
        // constraints of the selected portable template.
        let timeline = 0;
        for (const beat of beats) {
          const maxDuration = hybrid.pattern[beat.patternIndex]?.maxDurationSeconds;
          if (!maxDuration || beat.endSec > maxDuration + 0.1) {
            throw new VideoJobInputError("A hybrid beat exceeds its immutable pattern duration.");
          }
          beat.startSec = timeline;
          timeline += beat.endSec;
          beat.endSec = timeline;
        }
        assertHybridStoryBeatPlan(beats);
        if (!board.narration) throw new VideoJobInputError("Hybrid storyboard has no shared narration.");
        const ranges = hybridCueRanges(board);
        const narrationWav = (await loadTenantObject(
          board.narration.audioPath, job.tenantId, MAX_NARRATION_BYTES, "Hybrid narration",
        )).buffer;
        const clips: Buffer[] = [];
        const events: VideoProviderEvent[] = board.scenes.flatMap((scene) =>
          previewCheckpointEvents(scene.previewCheckpoint),
        );
        if (hybridNarrationIsAggregateOwned(board.narration.event?.accountingMode) &&
          board.narration.event) events.push(board.narration.event);
        for (const [index, scene] of board.scenes.entries()) {
          let sceneOperation = "scene_setup";
          try {
          const range = ranges[index]!;
          const startSec = board.narration.cues[range.start]!.startSec;
          const endSec = range.end < board.narration.cues.length
            ? board.narration.cues[range.end]!.startSec
            : board.narration.totalDurationSec;
          const narration = hybridNarrationSlice(narrationWav, startSec, endSec);
          const targetSec = endSec - startSec;
          if (scene.providerCheckpoint?.path && !scene.providerCheckpoint.event.label.startsWith("hybrid_plate:")) {
            clips.push((await loadTenantObject(
              scene.providerCheckpoint.path, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved hybrid beat",
            )).buffer);
            events.push(scene.providerCheckpoint.event);
            continue;
          }
          if (scene.beatType === "story_animation") {
            onStage(`Animating story beat ${scene.id}`);
            let still: Buffer;
            if (scene.previewPath) {
              still = (await loadTenantObject(scene.previewPath, job.tenantId, MAX_SOURCE_IMAGE_BYTES, "Hybrid keyframe")).buffer;
            } else {
              sceneOperation = "storyboard_image_generation";
              const generated = await generateBrollStills({
                prompts: [scene.visual],
                aspectRatio,
                meterContext: videoMeterContext(job, `hybrid_keyframe:${scene.id}`),
              });
              still = generated.images[0]!;
              const imageEvent: VideoProviderEvent = {
                eventId: videoProviderEventId(job, `hybrid_keyframe:${scene.id}`),
                provider: generated.provider, model: generated.model, durationSec: null,
                requestBytes: Buffer.byteLength(scene.visual), label: `hybrid_keyframe:${scene.id}`,
                costPaise: await computeImageCostPaise({ provider: generated.provider, model: generated.model }).catch(() => null),
                unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
              };
              scene.previewCheckpoint = { targetPath: "", status: "provider_succeeded", event: imageEvent };
              await setJob(job.id, { storyboard: board });
              scene.previewPath = await uploadToStorage(job.tenantId, still, "image/png");
              scene.previewCheckpoint = { ...scene.previewCheckpoint, targetPath: scene.previewPath, status: "complete" };
              await setJob(job.id, { storyboard: board });
              events.push(imageEvent);
            }
            sceneOperation = "image_to_video_animation";
            const animationReceipts: Array<{
              sceneIndex: number;
              providerReportedActualUsd?: number;
              videoTokens?: number;
            }> = [];
            const animated = await animateBrollStills({
              images: [still], visuals: [scene.visual],
              scenes: [{ firstCue: 0, lastCue: 0, durationSec: targetSec, text: scene.text }],
              aspectRatio, motionPreset: options.motionPreset ?? null,
              cinematography: options.cinematography ?? null, seed: options.seed ?? null, modelOptions: model,
              meterContext: videoMeterContext(job, `hybrid_animation:${scene.id}`),
              onCheckpoint: async (receipt) => {
                animationReceipts.push(receipt);
              },
              onPrivacyImageRejected: async ({ error }) => {
                const recovered = await recoverGeneratedStoryboardKeyframe({
                  job,
                  storyboard: board,
                  scene,
                  aspectRatio,
                  error,
                });
                events.push(recovered.event);
                return recovered.still;
              },
            });
            const clip = animated.clips[0]!;
            const providerDurationSec = animated.effectiveDurationSecs[0] ?? targetSec;
            const receipt = animationReceipts.find((entry) => entry.sceneIndex === 0);
            const event: VideoProviderEvent = {
              eventId: videoProviderEventId(job, `hybrid_animation:${scene.id}`),
              provider: animated.provider, model: animated.model, durationSec: providerDurationSec,
              requestBytes: Buffer.byteLength(scene.visual), label: `hybrid_animation:${scene.id}`,
              criteria: jobVideoPriceCriteria(job),
              costPaise: await computeVideoCostPaise({
                provider: animated.provider, model: animated.model, durationSec: providerDurationSec,
                variantCriteria: jobVideoPriceCriteria(job),
                providerReportedActualUsd: receipt?.providerReportedActualUsd,
                videoTokens: receipt?.videoTokens,
              }).catch(() => null),
              ...(receipt?.providerReportedActualUsd !== undefined
                ? { providerReportedActualUsd: receipt.providerReportedActualUsd } : {}),
              ...(receipt?.videoTokens !== undefined ? { videoTokens: receipt.videoTokens } : {}),
              unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
            };
            scene.providerCheckpoint = { path: await uploadToStorage(job.tenantId, clip, "video/mp4"), provider: animated.provider, model: animated.model, durationSec: providerDurationSec, event };
            await setJob(job.id, { storyboard: board });
            clips.push(clip); events.push(event);
          } else if (scene.beatType === "screen_demo") {
            onStage("Fitting your screen recording");
            if (!hybrid.screenDemo) {
              throw new VideoJobInputError("This App Walkthrough is missing its screen recording.");
            }
            sceneOperation = "screen_demo_fit";
            const recording = (await loadTenantObject(
              hybrid.screenDemo.recordingPath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Screen recording",
            )).buffer;
            clips.push(await fitScreenDemoClip({
              recording, targetSec: Math.max(targetSec, hybrid.screenDemo.recordingDurationSec), aspectRatio,
            }));
          } else {
            onStage(`Rendering character beat ${scene.id}`);
            const savedPlate = scene.providerCheckpoint?.event.label === `hybrid_plate:${scene.id}`
              ? scene.providerCheckpoint
              : null;
            const plate = savedPlate
              ? {
                  buffer: (await loadTenantObject(savedPlate.path, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved hybrid plate")).buffer,
                  provider: savedPlate.provider,
                  model: savedPlate.model,
                  effectiveDurationSec: savedPlate.durationSec,
                }
              : await (async () => {
                sceneOperation = "character_plate_generation";
                return generateCharacterClip({
                tenantId: job.tenantId, characterId: hybrid.characterId, outfitId: hybrid.outfitId,
                snapshot: hybrid.characterSnapshot,
                prompt: lipSyncSourcePlatePrompt(scene.visual), aspectRatio, durationSec: Math.min(30, targetSec + .35),
                 model,
                 operationKey: `hybrid_plate:${scene.id}`,
                 meterContext: videoMeterContext(job, `hybrid_plate:${scene.id}`),
                keyframe: scene.previewPath
                  ? (await loadTenantObject(scene.previewPath, job.tenantId, MAX_SOURCE_IMAGE_BYTES, "Saved hybrid character keyframe")).buffer
                  : null,
                onKeyframeProviderSuccess: async (keyframe) => {
                  const keyframeEvent: VideoProviderEvent = {
                    eventId: videoProviderEventId(job, `hybrid_character_keyframe:${scene.id}`),
                    provider: keyframe.provider, model: keyframe.model, durationSec: null,
                    requestBytes: Buffer.byteLength(scene.visual),
                    label: `hybrid_character_keyframe:${scene.id}`,
                    costPaise: await computeImageCostPaise({
                      provider: keyframe.provider, model: keyframe.model,
                      inputTokens: keyframe.usage?.inputTokens, outputTokens: keyframe.usage?.outputTokens,
                      inputTokenDetails: keyframe.usage?.inputTokenDetails,
                    }).catch(() => null),
                    unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
                  };
                  // This image is the retry input for generateCharacterClip.
                  // Store its receipt before any later plate/video call.
                  scene.previewCheckpoint = { targetPath: "", status: "provider_succeeded", event: keyframeEvent };
                  await setJob(job.id, { storyboard: board });
                  scene.previewPath = await uploadToStorage(job.tenantId, keyframe.buffer, "image/png");
                  scene.previewCheckpoint = {
                    ...scene.previewCheckpoint, targetPath: scene.previewPath, status: "complete",
                  };
                  await setJob(job.id, { storyboard: board });
                  events.push(keyframeEvent);
                },
                });
              })();
            const plateDurationSec = plate.effectiveDurationSec ?? targetSec;
            const plateEvent: VideoProviderEvent = savedPlate?.event ?? {
              eventId: videoProviderEventId(job, `hybrid_plate:${scene.id}`), provider: plate.provider, model: plate.model,
              durationSec: plateDurationSec, requestBytes: Buffer.byteLength(scene.visual), label: `hybrid_plate:${scene.id}`,
              criteria: jobVideoPriceCriteria(job),
              costPaise: await computeVideoCostPaise({
                provider: plate.provider, model: plate.model, durationSec: plateDurationSec,
                variantCriteria: jobVideoPriceCriteria(job),
                providerReportedActualUsd: plate.providerReportedActualUsd,
                videoTokens: plate.videoTokens,
              }).catch(() => null),
              ...(plate.providerReportedActualUsd !== undefined
                ? { providerReportedActualUsd: plate.providerReportedActualUsd } : {}),
              ...(plate.videoTokens !== undefined ? { videoTokens: plate.videoTokens } : {}),
              unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
            };
            if (!savedPlate) {
              // Persist the acknowledged plate receipt before the external lip-sync call.
              scene.providerCheckpoint = { path: await uploadToStorage(job.tenantId, plate.buffer, "video/mp4"), provider: plate.provider, model: plate.model, durationSec: plateDurationSec, event: plateEvent };
              await setJob(job.id, { storyboard: board });
            }
            const latest = (await db.select({ options: videoGenerationsTable.options }).from(videoGenerationsTable)
              .where(eq(videoGenerationsTable.id, job.id)).limit(1))[0];
            if (latest?.options?.hybridStory?.lipSyncConsent !== true) {
              throw new VideoJobInputError("Hybrid lip-sync consent was withdrawn before rendering.");
            }
            const lipDef = lipSyncModelForQuality(options.lipSyncQuality);
            await requirePricedVideoCall("replicate", lipDef.model, targetSec, videoPriceCriteria({ hasReferenceVideo: true }));
            sceneOperation = "lip_sync";
            const synced = await generateLipSyncWithReplicate({
              source: { buffer: await loopVideoPlateToDuration(plate.buffer, targetSec + .35), mimeType: "video/mp4" },
              audio: { buffer: narration, mimeType: "audio/wav" }, def: lipDef,
              durationSec: targetSec,
              meterCtx: lipSyncMeterContext(job, `hybrid_lip_sync:${scene.id}`),
            }, (await (async () => {
              const def = getVideoGenProviderDef("replicate");
              return def ? resolveVideoGenApiKey(def) : null;
            })()));
            sceneOperation = "scene_normalization";
            const normalized = await normalizeVideo(await preserveLipSyncTail(synced.buffer, plate.buffer), aspectRatio);
            sceneOperation = "scene_composition";
            const trimmed = await trimCharacterDialogueClipStrict(
              normalized,
              targetSec,
              narration,
            );
            const lipEvent: VideoProviderEvent = {
              eventId: videoProviderEventId(job, `hybrid_lip_sync:${scene.id}`), provider: synced.provider, model: synced.model,
              durationSec: targetSec, requestBytes: narration.length, label: `hybrid_lip_sync:${scene.id}`,
              criteria: videoPriceCriteria({ hasReferenceVideo: true }),
              costPaise: await computeVideoCostPaise({ provider: synced.provider, model: synced.model, durationSec: targetSec, variantCriteria: videoPriceCriteria({ hasReferenceVideo: true }) }).catch(() => null),
              unitWeight: hasDeferredTemplateFunding(job) ? 1 : undefined,
            };
            // providerCheckpoint has one slot (the reusable final clip); retain
            // the prior plate receipt beside it so success settlement and a
            // later retry both retain every acknowledged provider operation.
            scene.previewCheckpoint = {
              targetPath: scene.previewCheckpoint?.targetPath ?? "",
              status: scene.previewCheckpoint?.status ?? "complete",
              events: [...previewCheckpointEvents(scene.previewCheckpoint), plateEvent],
            };
            scene.providerCheckpoint = { path: await uploadToStorage(job.tenantId, trimmed, "video/mp4"), provider: synced.provider, model: synced.model, durationSec: targetSec, event: lipEvent };
            await setJob(job.id, { storyboard: board });
            clips.push(trimmed); events.push(plateEvent, lipEvent);
          }
          } catch (error) {
            await recordSceneFailure(
              { ...job, storyboard: board },
              scene,
              sceneOperation,
              error instanceof PartialVideoProviderWorkError
                ? error.cause
                : error,
              scene.providerCheckpoint?.provider ??
                scene.previewCheckpoint?.event?.provider ??
                null,
              scene.providerCheckpoint?.model ??
                scene.previewCheckpoint?.event?.model ??
                null,
            );
            throw error;
          }
        }
        let final = await composeTopicVideo({
          preserveGeneratedClips: true,
          clips, narrationWav, cues: board.narration.cues, totalDurationSec: board.narration.totalDurationSec,
          aspectRatio, subtitles: options.subtitles ?? false,
          captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
          music: await resolveMusic(job, options, 30, onStage),
          accentColor: branding?.accentColor ?? null, watermark,
          sceneMap: board.scenes.map((_, index) => {
            const r = ranges[index]!;
            const start = board.narration!.cues[r.start]!.startSec;
            const end = r.end < board.narration!.cues.length ? board.narration!.cues[r.end]!.startSec : board.narration!.totalDurationSec;
            return { clipIndex: index, durationSec: end - start };
          }),
        });
        const endCard = hybrid.screenDemo?.endCard;
        if (endCard?.enabled) {
          try {
            onStage("Animating your brand end card");
            let logo: Buffer | null = watermark;
            if (branding?.logoPath) {
              logo = (await loadTenantObject(
                branding.logoPath, job.tenantId, MAX_SOURCE_IMAGE_BYTES, "Brand logo",
              ).catch(() => null))?.buffer ?? watermark;
            }
            const { width, height } = ASPECT_DIMENSIONS[aspectRatio];
            const card = await renderEndCard({
              width, height, durationSec: endCard.durationSec, animation: endCard.animation,
              background: branding?.primaryHex ?? null, logo,
              brandName: branding?.brandName ?? null,
              tagline: endCard.tagline?.trim() || branding?.tagline || null,
              cta: endCard.cta ?? null,
            });
            final = await appendEndCard(final, card);
          } catch (err) {
            logger.warn({ err, jobId: job.id }, "Brand end card failed; delivering the video without it");
          }
        }
        return { buffer: final, provider: "hybrid", model: "mixed", providerEvents: events,
          renderedTimeline: measuredSceneTimeline(board.scenes.map((scene) => scene.id), await Promise.all(clips.map(actualClipDuration))),
          qa: { expectedDurationSec: await actualClipDuration(final), expectAudio: true, label: "hybrid character story" } };
      }
      // Deferred template previews are paid provider work. Mint and durably
      // record each destination before its provider call so a crash can never
      // silently turn a completed image into a second generation.
      const previewUploadUrls = new Map<string, string>();
      const previewAttemptIds = new WeakMap<object, string>();
      if (
        (hasDeferredTemplateFunding(job) || Boolean(options.referenceImages?.length)) &&
        (board.mode === "guided_story" || board.visualsSource === "ai" || board.visualsSource === "ai_video" || board.visualsSource === "character")
      ) {
        for (const scene of board.scenes) {
          // Backward compatibility: boards materialized before preview
          // checkpoints existed already hold a usable paid preview. Reuse it
          // rather than clearing the path and charging for a replacement.
          if (scene.previewPath && !scene.previewCheckpoint) continue;
          if (scene.previewCheckpoint?.status === "complete" && scene.previewPath) continue;
          if (options.referenceImages?.length && scene.previewCheckpoint?.status === "provider_started") {
            throw new VideoGenProviderError("An uploaded-reference preview has an uncertain provider outcome. It was not repeated; contact support to reconcile the attempt.");
          }
          if (scene.previewCheckpoint?.status === "provider_succeeded") {
            const events = previewCheckpointEvents(scene.previewCheckpoint);
            if (events.length === 0) throw new VideoGenProviderError("Preview checkpoint is missing its provider receipt.");
            if (await objectExists(scene.previewCheckpoint.targetPath, job.tenantId)) {
              board = {
                ...board,
                scenes: board.scenes.map((candidate) => candidate.id === scene.id
                  ? { ...candidate, previewPath: scene.previewCheckpoint!.targetPath,
                    previewCheckpoint: { ...scene.previewCheckpoint!, status: "complete" } }
                  : candidate),
              };
              await setJob(job.id, { storyboard: board });
              continue;
            }
            throw new PartialVideoProviderWorkError(events, new VideoGenProviderError(
              "A generated storyboard preview could not be saved; it will not be regenerated.",
            ));
          }
          const uploadURL = await objectStorageService.getObjectEntityUploadURL(job.tenantId);
          const targetPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
          previewUploadUrls.set(scene.id, uploadURL);
          board = {
            ...board,
            scenes: board.scenes.map((candidate) => candidate.id === scene.id
              ? { ...candidate, previewPath: null, previewCheckpoint: { targetPath, status: "prepared" } }
              : candidate),
          };
          await setJob(job.id, { storyboard: board });
        }
      }
      if (
        board.mode === "character_story" &&
        (!board.narration || board.scenes.some((scene) => !scene.previewPath))
      ) {
        if (!options.characterId) {
          throw new VideoJobInputError(
            "The approved Character Story no longer has a selected character.",
          );
        }
        board = await prepareCharacterStoryStoryboard({
          tenantId: job.tenantId,
          meterContext: videoMeterContext(job, "character-storyboard"),
          videoJobId: job.id,
          storyboard: board,
          characterId: options.characterId,
          selectedOutfitId: options.outfitId ?? 0,
          characterSnapshot: options.characterSnapshot,
          voice: effectiveVoice,
          clonedVoice,
          aspectRatio,
          upload: (bytes, contentType) =>
            uploadToStorage(job.tenantId, bytes, contentType),
          onCheckpoint: async (checkpoint) => {
            board = checkpoint;
            await setJob(job.id, { storyboard: checkpoint });
          },
          ...(hasDeferredTemplateFunding(job)
            ? {
                onKeyframeProviderSuccess: async ({ sceneIndex, attemptIndex, result }: {
                  sceneIndex: number;
                  attemptIndex: number;
                  result: import("../imageGen/types").ImageGenResult;
                }) => {
                  const scene = board.scenes[sceneIndex]!;
                  const checkpoint = scene.previewCheckpoint;
                  if (!checkpoint || checkpoint.status === "complete") {
                    throw new VideoGenProviderError("Character preview checkpoint was not prepared.");
                  }
                  const events = previewCheckpointEvents(checkpoint);
                  const operation = `storyboard_preview:${scene.id}:attempt:${events.length + 1}`;
                  const event: VideoProviderEvent = {
                    eventId: videoProviderEventId(job, operation),
                    provider: result.provider,
                    model: result.model,
                    durationSec: null,
                    requestBytes: Buffer.byteLength(scene.visual),
                    label: operation,
                    costPaise: await computeImageCostPaise({
                      provider: result.provider,
                      model: result.model,
                      inputTokens: result.usage?.inputTokens,
                      outputTokens: result.usage?.outputTokens,
                      inputTokenDetails: result.usage?.inputTokenDetails,
                    }).catch(() => null),
                    unitWeight: attemptIndex === 0 ? videoModelMultiplier(options.modelId) : 0,
                  };
                  previewAttemptIds.set(result, event.eventId!);
                  events.push(event);
                  board = {
                    ...board,
                    scenes: board.scenes.map((candidate, i) => i === sceneIndex
                      ? { ...candidate, previewCheckpoint: {
                          ...checkpoint, status: "provider_succeeded", events, event: undefined,
                        } }
                      : candidate),
                  };
                  await setJob(job.id, { storyboard: board });
                },
                onKeyframeProviderFailure: async ({ sceneIndex, error }: {
                  sceneIndex: number;
                  attemptIndex: number;
                  error: unknown;
                }) => {
                  await recordSceneFailure(
                    { ...job, storyboard: board },
                    board.scenes[sceneIndex]!,
                    "storyboard_preview",
                    error,
                  );
                },
                uploadKeyframe: async ({ sceneIndex, result }: {
                  sceneIndex: number;
                  result: import("../imageGen/types").ImageGenResult;
                }) => {
                  const scene = board.scenes[sceneIndex]!;
                  const checkpoint = scene.previewCheckpoint;
                  if (!checkpoint || checkpoint.status !== "provider_succeeded") {
                    throw new VideoGenProviderError("Character preview has no provider receipt.");
                  }
                  const uploadURL = previewUploadUrls.get(scene.id);
                  if (!uploadURL) throw new VideoGenProviderError("Character preview upload target is unavailable.");
                  const previewPath = await uploadToPreparedOrFreshStorage(
                    job.tenantId,
                    uploadURL,
                    result.buffer,
                    "image/png",
                  );
                  board = {
                    ...board,
                    scenes: board.scenes.map((candidate, i) => i === sceneIndex
                      ? { ...candidate, previewPath, previewCheckpoint: {
                          ...checkpoint,
                          targetPath: previewPath,
                          status: "complete",
                          selectedEventId: previewAttemptIds.get(result),
                        } }
                      : candidate),
                  };
                  await setJob(job.id, { storyboard: board });
                  return previewPath;
                },
              }
            : {}),
          onStage,
        });
        await setJob(job.id, { storyboard: board });
      }
      // Deferred template planning intentionally stores a preview-less board:
      // its prompts are immutable, but no paid still is made until the exact
      // visual workload is funded. Materialize those same prompts on resume;
      // never call the planner again.
      if (
        (hasDeferredTemplateFunding(job) || Boolean(options.referenceImages?.length)) &&
        (board.mode === "guided_story" || board.visualsSource === "ai" || board.visualsSource === "ai_video") &&
        board.scenes.some((scene) => !scene.previewPath)
      ) {
        const priorSelectedImages: Buffer[] = [];
        for (const [sceneIndex, scene] of board.scenes.entries()) {
          if (scene.previewPath) {
            priorSelectedImages.push((
              await loadTenantObject(scene.previewPath, job.tenantId, MAX_SOURCE_IMAGE_BYTES, "Storyboard preview")
            ).buffer);
            continue;
          }
          const exactReference = board.referenceImages?.find((ref) =>
            ref.mode === "exact_insert" && scene.referenceImageIds?.includes(ref.id));
          if (exactReference) {
            const original = await loadFrozenReference(exactReference, job.tenantId);
            const previewPath = await uploadToStorage(job.tenantId, original.buffer, original.mimeType);
            board = { ...board, scenes: board.scenes.map((candidate) =>
              candidate.id === scene.id ? { ...candidate, previewPath, previewCheckpoint: null } : candidate) };
            await setJob(job.id, { storyboard: board });
            continue;
          }
          onStage(
            board.mode === "guided_story"
              ? `Generating guided storyboard frame ${sceneIndex + 1} of ${board.scenes.length}`
              : `Generating storyboard frame ${sceneIndex + 1} of ${board.scenes.length}`,
          );
          const previewPath = await regenerateStoryboardPreview({
            tenantId: job.tenantId,
            storyboard: board,
            scene,
            aspectRatio,
            meterCtx: videoMeterContext(job, `storyboard-preview:${scene.id}`),
            characterId: null,
            upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
            priorImages: priorSelectedImages,
            imageSelectionPolicy: options.guidedStory?.imageModelSnapshot,
            onProviderStart: options.referenceImages?.length ? async () => {
              board = { ...board, scenes: board.scenes.map((candidate) =>
                candidate.id === scene.id && candidate.previewCheckpoint
                  ? { ...candidate, previewCheckpoint: { ...candidate.previewCheckpoint, status: "provider_started" as const } }
                  : candidate) };
              await setJob(job.id, { storyboard: board });
            } : undefined,
            onProviderSuccess: async ({ attemptIndex, result }) => {
              const current = board.scenes.find((candidate) => candidate.id === scene.id)!;
              const checkpoint = current.previewCheckpoint;
              if (!checkpoint || checkpoint.status === "complete") {
                throw new VideoGenProviderError("Storyboard preview checkpoint was not prepared.");
              }
              const events = previewCheckpointEvents(checkpoint);
              const operation = `storyboard_preview:${scene.id}:attempt:${events.length + 1}`;
              const event: VideoProviderEvent = {
                eventId: videoProviderEventId(job, operation),
                provider: result.provider,
                model: result.model,
                durationSec: null,
                requestBytes: Buffer.byteLength(scene.visual),
                label: operation,
                costPaise: await computeImageCostPaise({
                  provider: result.provider,
                  model: result.model,
                  inputTokens: result.usage?.inputTokens,
                  outputTokens: result.usage?.outputTokens,
                  inputTokenDetails: result.usage?.inputTokenDetails,
                }).catch(() => null),
                unitWeight: attemptIndex === 0 ? videoModelMultiplier(options.modelId) : 0,
              };
              previewAttemptIds.set(result, event.eventId!);
              events.push(event);
              board = {
                ...board,
                scenes: board.scenes.map((candidate) => candidate.id === scene.id
                  ? { ...candidate, previewCheckpoint: {
                      ...checkpoint, status: "provider_succeeded", events, event: undefined,
                    } }
                  : candidate),
              };
              await setJob(job.id, { storyboard: board });
            },
            onProviderFailure: async ({ error }) => {
              const current = board.scenes.find((candidate) => candidate.id === scene.id)!;
              if (options.referenceImages?.length && current.previewCheckpoint && isDefinitiveProviderRejection(error)) {
                const checkpoint = current.previewCheckpoint;
                board = { ...board, scenes: board.scenes.map((candidate) =>
                  candidate.id === scene.id ? { ...candidate, previewCheckpoint: {
                    ...checkpoint, status: previewCheckpointEvents(checkpoint).length ? "provider_succeeded" as const : "prepared" as const,
                  } } : candidate) };
                await setJob(job.id, { storyboard: board });
              }
              await recordSceneFailure(
                { ...job, storyboard: board },
                current,
                "storyboard_preview",
                error,
              );
            },
            uploadGenerated: async (result) => {
              const current = board.scenes.find((candidate) => candidate.id === scene.id)!;
              const checkpoint = current.previewCheckpoint;
              const uploadURL = previewUploadUrls.get(scene.id);
              if (!checkpoint || checkpoint.status !== "provider_succeeded" || !uploadURL) {
                throw new VideoGenProviderError("Storyboard preview has no provider receipt.");
              }
              const previewPath = await uploadToPreparedOrFreshStorage(
                job.tenantId,
                uploadURL,
                result.buffer,
                "image/png",
              );
              board = {
                ...board,
                scenes: board.scenes.map((candidate) => candidate.id === scene.id
                  ? { ...candidate, previewPath,
                    previewCheckpoint: {
                      ...checkpoint,
                      targetPath: previewPath,
                      status: "complete",
                      selectedEventId: previewAttemptIds.get(result),
                    } }
                  : candidate),
              };
              await setJob(job.id, { storyboard: board });
              priorSelectedImages.push(result.buffer);
              return previewPath;
            },
          });
          board = {
            ...board,
            scenes: board.scenes.map((candidate) =>
              candidate.id === scene.id ? { ...candidate, previewPath } : candidate,
            ),
          };
          await setJob(job.id, { storyboard: board });
        }
      }
      if (options.referenceImagesReviewPending) {
        await setJob(job.id, { storyboard: board, options: { ...options, referenceImagesReviewPending: false } });
        return { paused: true, storyboard: board };
      }
      // Legacy and previously rebuilt Guided Story boards may have lost their
      // narration when only visual references changed. Re-voice from the exact
      // immutable script/voice snapshot before rendering instead of failing
      // after final approval.
      const directGuidedNativeAudio =
        board.mode === "guided_story" &&
        usesGuidedProviderSpeechOptions(options);
      if (board.mode === "guided_story" && !board.narration && !directGuidedNativeAudio) {
        const guidedSnapshot = options.guidedStory;
        if (!guidedSnapshot) {
          throw new VideoJobInputError("This Guided Story has no immutable narration snapshot.");
        }
        const narration = await synthesizeGuidedNarration({
          tenantId: job.tenantId,
          meterContext: videoMeterContext(job, "guided-narration"),
          videoJobId: job.id,
          cast: guidedSnapshot.cast,
          script: guidedSnapshot.script,
          locale: guidedSnapshot.locale,
          upload: (bytes, contentType) =>
            uploadToStorage(job.tenantId, bytes, contentType),
          fallbackVoice: effectiveVoice,
          onStage,
        });
        board = { ...board, narration };
        await setJob(job.id, { storyboard: board });
      }
      // Scene texts edited (or scenes added) during review desynced the plan
      // from its recording, so re-voice it first. The refreshed narration and
      // recomputed scene lengths are persisted before the render starts —
      // a render retry must resume from the recording it will actually use.
      const refreshed = directGuidedNativeAudio ? null : await refreshEditedNarration({
        tenantId: job.tenantId,
        meterContext: videoMeterContext(job, "guided-narration"),
        videoJobId: job.id,
        storyboard: board,
        voice: effectiveVoice,
        clonedVoice,
        upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
        onStage,
      });
      if (refreshed) {
        await setJob(job.id, { storyboard: refreshed });
      }
      board = refreshed ?? board;
      const topicSceneEvents: VideoProviderEvent[] = board.scenes.flatMap((scene) =>
        [
          ...(scene.providerCheckpoint?.event ? [scene.providerCheckpoint.event] : []),
          ...previewCheckpointEvents(scene.previewCheckpoint),
        ],
      );
      // MusicGen tops out at 30s; the composer loops the bed, so 30 is enough.
      const music = directGuidedNativeAudio
        ? null
        : await resolveMusic(job, options, 30, onStage);
      const atlasBackdropAssets = new Map<
        string,
        Promise<{ libraryRecordId: number; generationReferenceId: string }>
      >();
      const resolveAtlasBackdropAsset = async (sceneIndex: number) => {
        const scene = board.scenes[sceneIndex];
        const scriptSceneId = scene?.guidedStory?.scriptSceneId;
        const effective =
          scriptSceneId && options.guidedStory
            ? effectiveGuidedBackdrop(options.guidedStory, scriptSceneId)
            : null;
        if (!effective) {
          throw new VideoJobInputError(
            `Guided Story scene ${scene?.id ?? sceneIndex + 1} has no frozen approved backdrop.`,
          );
        }
        const reference = effective.reference;
        if (!reference.imageSha256) {
          throw new VideoJobInputError(
            `Guided Story scene ${scene?.id ?? sceneIndex + 1}'s approved backdrop has no frozen byte fingerprint.`,
          );
        }
        const sourceSha256 = reference.imageSha256;
        const cacheKey = `${reference.imagePath}:${reference.imageSha256}`;
        const dependentOperationKeys = board.scenes.flatMap((candidate, index) => {
          const candidateScriptSceneId = candidate.guidedStory?.scriptSceneId;
          const candidateBackdrop =
            candidateScriptSceneId && options.guidedStory
              ? effectiveGuidedBackdrop(options.guidedStory, candidateScriptSceneId)
              : null;
          return !candidate.providerCheckpoint?.path &&
            candidateBackdrop?.reference.imagePath === reference.imagePath &&
            candidateBackdrop.reference.imageSha256 === sourceSha256
            ? [`topic_animation:${index}`]
            : [];
        });
        let pending = atlasBackdropAssets.get(cacheKey);
        if (!pending) {
          pending = (async () => {
            const apiKey = await resolveAtlasAssetsKey();
            if (!apiKey) {
              throw new VideoGenNotConfiguredError(
                "Atlas Cloud is not configured for approved backdrop references.",
              );
            }
            const [persistedRow] = await db.select({ options: videoGenerationsTable.options })
              .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id)).limit(1);
            if (
              dependentOperationKeys.some((operationKey) =>
                persistedRow?.options?.guidedAtlasBackdropCleanupFences?.includes(operationKey)
              )
            ) {
              throw new VideoGenProviderError(
                "The temporary Atlas backdrop for this scene was already reconciled.",
                409,
              );
            }
            const persisted = persistedRow?.options?.guidedAtlasBackdropAssets?.[cacheKey];
            if (persisted) {
              if (persisted.cleanupStartedAt) {
                throw new VideoGenProviderError(
                  "The temporary Atlas backdrop for this scene is already being reconciled; retry after cleanup completes.",
                  409,
                );
              }
              return {
                libraryRecordId: persisted.libraryRecordId,
                generationReferenceId: persisted.generationReferenceId,
              };
            }
            const url = await objectStorageService.getSignedDownloadURL(
              reference.imagePath,
              job.tenantId,
              15 * 60,
            );
            const created = await createAtlasAsset(url, apiKey);
            try {
              await db.transaction(async (tx) => {
                const [row] = await tx.select({ options: videoGenerationsTable.options })
                  .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id))
                  .for("update").limit(1);
                if (!row?.options) throw new Error(`Video job ${job.id} disappeared while owning its Atlas backdrop.`);
                const owned = structuredClone(row.options);
                if (
                  dependentOperationKeys.some((operationKey) =>
                    owned.guidedAtlasBackdropCleanupFences?.includes(operationKey)
                  )
                ) {
                  throw new Error(
                    `Video job ${job.id} reconciled its Atlas backdrop before ownership could be saved.`,
                  );
                }
                owned.guidedAtlasBackdropAssets = {
                  ...(owned.guidedAtlasBackdropAssets ?? {}),
                  [cacheKey]: {
                    version: 1,
                    libraryRecordId: created.libraryRecordId,
                    generationReferenceId: created.generationReferenceId,
                    sourcePath: reference.imagePath,
                    sourceSha256,
                    dependentOperationKeys,
                    createdAt: new Date().toISOString(),
                  },
                };
                await tx.update(videoGenerationsTable).set({ options: owned })
                  .where(eq(videoGenerationsTable.id, job.id));
              });
            } catch (ownershipError) {
              await deleteAtlasAsset(created.libraryRecordId, apiKey).catch((cleanupError) =>
                logger.warn(
                  { cleanupError, libraryRecordId: created.libraryRecordId },
                  "failed to compensate unowned Atlas backdrop asset",
                ),
              );
              throw ownershipError;
            }
            try {
              const activated = await waitForAtlasAsset(
                created.libraryRecordId,
                apiKey,
              );
              if (activated.status !== "Active") {
                throw new VideoGenProviderError(
                  activated.error ??
                    "Atlas Cloud did not activate the approved backdrop reference.",
                );
              }
              return {
                libraryRecordId: activated.libraryRecordId,
                generationReferenceId: activated.generationReferenceId,
              };
            } catch (error) {
              await cleanupGuidedAtlasBackdropAssets(job.id, { allowUnsubmitted: true }).catch(
                (cleanupError) =>
                  logger.warn(
                    { cleanupError, libraryRecordId: created.libraryRecordId },
                    "failed to compensate Atlas backdrop asset creation",
                  ),
              );
              throw error;
            }
          })();
          atlasBackdropAssets.set(cacheKey, pending);
        }
        const resolved = await pending;
        await db.transaction(async (tx) => {
          const [row] = await tx.select({ options: videoGenerationsTable.options })
            .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id))
            .for("update").limit(1);
          const owned = row?.options?.guidedAtlasBackdropAssets?.[cacheKey];
          const operationKey = `topic_animation:${sceneIndex}`;
          if (!row?.options || !owned || owned.dependentOperationKeys.includes(operationKey)) return;
          const next = structuredClone(row.options);
          next.guidedAtlasBackdropAssets![cacheKey] = {
            ...owned,
            dependentOperationKeys: [...owned.dependentOperationKeys, operationKey],
          };
          await tx.update(videoGenerationsTable).set({ options: next })
            .where(eq(videoGenerationsTable.id, job.id));
        });
        return resolved;
      };
      let result;
      try {
      result = await renderTopicStoryboard({
        storyboard: board,
        meterCtx: lipSyncMeterContext(job, "character_lip_sync"),
        aspectRatio,
        characterLipSync: options.characterLipSync === true,
        lipSyncedSceneIds: new Set(
          (options.studioLipSync?.plan ?? []).map((scene) => scene.sceneId),
        ),
        subtitles: options.subtitles ?? false,
        subtitleLocale:
          options.guidedStory?.locale === "te" ||
          options.guidedStory?.locale === "ta" ||
          options.guidedStory?.locale === "hi"
            ? options.guidedStory.locale
            : undefined,
        captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
        music,
        accentColor: branding?.accentColor ?? null,
        watermark,
        motionPreset: options.motionPreset ?? null,
        cinematography: options.cinematography ?? null,
        seed: options.seed ?? null,
        modelOptions: model,
        guidedStory: options.guidedStory ?? null,
        guidedFootageReuse: options.guidedFootageReuse,
        resolveGuidedAtlasAssetIds:
          options.resolvedVideoModel?.provider === "atlascloud" &&
          isAtlasReferenceModel(options.resolvedVideoModel.model) &&
          options.guidedStory
            ? async (sceneIndex) => {
                const referencePreflightError = guidedStoryboardReferenceError(
                  options,
                  board,
                );
                if (referencePreflightError) {
                  throw new VideoJobInputError(referencePreflightError);
                }
                const scene = board.scenes[sceneIndex];
                const guidedScene = scene?.guidedStory;
                // End cards and scenery can intentionally have no cast. They
                // still require the approved backdrop attached below.
                if (!guidedScene) {
                  throw new VideoJobInputError(
                    `Guided Story scene ${scene?.id ?? sceneIndex + 1} has no frozen scene metadata.`,
                  );
                }
                const castByRole = new Map(
                  options.guidedStory!.cast.map((member) => [member.roleId, member]),
                );
                const attached: string[] = [];
                const wanReferenceModel = isAtlasWanReferenceModel(
                  options.resolvedVideoModel!.model,
                );
                for (const roleId of guidedScene.roleIds) {
                  const member = castByRole.get(roleId);
                  const approval =
                    options.guidedStory!.castApprovals?.roles[roleId];
                  if (
                    !member ||
                    !approval ||
                    member.characterId == null ||
                    member.outfitId == null ||
                    !member.outfit?.referenceImagePath
                  ) {
                    throw new VideoJobInputError(
                      guidedStoryboardReferenceError(
                        options,
                        board,
                      ) ??
                        `Guided Story scene ${scene?.id ?? sceneIndex + 1} has no frozen approved references for role ${roleId}.`,
                    );
                  }
                  if (wanReferenceModel) {
                    // Wan consumes the exact approved source images as HTTPS
                    // URLs. It deliberately does not require Atlas Asset
                    // Library mappings, which are only needed by Seedance.
                    if (member.personalLikenessVideo) {
                      const [characterSource, outfitSource, sheetSource] = await Promise.all([
                        loadTenantObject(
                          member.character.referenceImagePath!,
                          job.tenantId,
                          MAX_NARRATION_BYTES,
                          "Personal likeness source",
                        ),
                        loadTenantObject(
                          member.outfit.referenceImagePath,
                          job.tenantId,
                          MAX_NARRATION_BYTES,
                          "Personal likeness wardrobe",
                        ),
                        loadTenantObject(
                          member.atlasApprovedReferenceSheetPath!,
                          job.tenantId,
                          MAX_NARRATION_BYTES,
                          "Personal likeness reference sheet",
                        ),
                      ]);
                      try {
                        await assertFrozenPersonalWanVideoConsent({
                          tenantId: job.tenantId,
                          snapshot: member.personalLikenessVideo,
                          characterSha256: createHash("sha256").update(characterSource.buffer).digest("hex"),
                          outfitSha256: createHash("sha256").update(outfitSource.buffer).digest("hex"),
                          referenceSheetSha256: createHash("sha256").update(sheetSource.buffer).digest("hex"),
                        });
                      } catch (error) {
                        throw new VideoJobInputError(
                          error instanceof PersonalLikenessVideoError
                            ? error.message
                            : "Personal likeness authorization could not be verified. No video provider submission was made.",
                        );
                      }
                    }
                    const urls = await approvedGuidedReferenceUrls({
                      tenantId: job.tenantId,
                      characterId: member.characterId,
                      outfitId: member.outfitId,
                      expectedReferenceSheetPath:
                        member.atlasApprovedReferenceSheetPath!,
                      expectedReferenceSheetSha256:
                        member.atlasApprovedReferenceSheetSha256!,
                      expectedOutfitPath: member.outfit.referenceImagePath,
                      expectedOutfitSha256: approval.outfit.sha256,
                    });
                    if (urls.length !== 2) {
                      throw new VideoJobInputError(
                        `Guided Story scene ${scene?.id ?? sceneIndex + 1}'s approved references for role ${roleId} changed or are no longer valid for Wan. No new video submission was made.`,
                      );
                    }
                    attached.push(...urls);
                    continue;
                  }
                  const refs = await atlasAssetRefsForOutfit({
                    tenantId: job.tenantId,
                    characterId: member.characterId,
                    outfitId: member.outfitId,
                    expectedCharacterLibraryId: member.atlasCharacterLibraryId!,
                    expectedCharacterReferenceId: member.atlasCharacterReferenceId!,
                    expectedReferenceSheetPath: member.atlasApprovedReferenceSheetPath!,
                    expectedReferenceSheetSha256: member.atlasApprovedReferenceSheetSha256!,
                    expectedOutfitLibraryId: member.atlasOutfitLibraryId!,
                    expectedOutfitAssetId: member.atlasAssetReferenceId!,
                    expectedOutfitPath: member.outfit.referenceImagePath,
                    expectedOutfitSha256: approval.outfit.sha256,
                    includeCharacterSheet: true,
                  });
                  if (refs.length !== 2) {
                    throw new VideoJobInputError(
                      `Guided Story scene ${scene?.id ?? sceneIndex + 1}'s frozen Atlas assets for role ${roleId} are no longer active or were replaced. No video provider call was made.`,
                    );
                  }
                  attached.push(...refs);
                }
                if (wanReferenceModel) {
                  const effective = effectiveGuidedBackdrop(
                    options.guidedStory!,
                    guidedScene.scriptSceneId,
                  );
                  if (!effective?.reference?.imagePath) {
                    throw new VideoJobInputError(
                      `Guided Story scene ${scene?.id ?? sceneIndex + 1} has no frozen approved backdrop.`,
                    );
                  }
                  attached.push(await objectStorageService.getSignedDownloadURL(
                    effective.reference.imagePath,
                    job.tenantId,
                    15 * 60,
                  ));
                } else {
                  const backdrop = await resolveAtlasBackdropAsset(sceneIndex);
                  attached.push(backdrop.generationReferenceId);
                }
                return attached;
              }
            : undefined,
        directNativeAudio: directGuidedNativeAudio,
        requireSavedClips: verificationOnly,
        load: async (objectPath) =>
          (
            await loadTenantObject(
              objectPath,
              job.tenantId,
              MAX_NARRATION_BYTES,
              "Storyboard asset",
            )
          ).buffer,
        onStage,
        onPrivacyImageRejected:
          allowsGeneratedStoryboardPrivacyRecovery(board)
            ? async ({ sceneIndex, error }) => {
                const scene = board.scenes[sceneIndex]!;
                const recovered = await recoverGeneratedStoryboardKeyframe({
                  job,
                  storyboard: board,
                  scene,
                  aspectRatio,
                  error,
                });
                topicSceneEvents.push(recovered.event);
                return recovered.still;
              }
            : undefined,
        onCheckpoint: async ({
          sceneIndex, buffer, provider, model: sceneModel, durationSec,
          providerReportedActualUsd, videoTokens,
        }) => {
          const scene = board.scenes[sceneIndex]!;
          const event: VideoProviderEvent = {
            eventId: videoProviderEventId(job, `topic_scene:${scene.id}`),
            provider,
            model: sceneModel,
            durationSec,
            requestBytes: Buffer.byteLength(scene.visual),
            label: `topic_scene:${scene.id}`,
            criteria: jobVideoPriceCriteria(job),
            costPaise: await computeVideoCostPaise({
              provider,
              model: sceneModel,
              durationSec,
              variantCriteria: jobVideoPriceCriteria(job),
              providerReportedActualUsd,
              videoTokens,
            }).catch(() => null),
            ...(providerReportedActualUsd !== undefined ? { providerReportedActualUsd } : {}),
            ...(videoTokens !== undefined ? { videoTokens } : {}),
            unitWeight:
              hasDeferredTemplateFunding(job)
                ? board.visualsSource === "character"
                  ? 0
                  : videoModelMultiplier(options.modelId)
                : undefined,
          };
          const path = await uploadToStorage(job.tenantId, buffer, "video/mp4");
          scene.providerCheckpoint = { path, provider, model: sceneModel, durationSec, event };
          topicSceneEvents.push(event);
          await db.update(videoGenerationsTable).set({ storyboard: board }).where(eq(videoGenerationsTable.id, job.id));
        },
      });
      } catch (error) {
        // renderTopicStoryboard executes scene work in order for checkpointed
        // boards; the first scene without a receipt is the boundary that
        // failed, rather than a terminal-job guess.
        const failedScene = board.scenes.find((scene) => !scene.providerCheckpoint?.path);
        if (failedScene) {
          await recordSceneFailure(job, failedScene,
            board.visualsSource === "ai_video" ? "image_to_video_animation" : "scene_render",
            error);
        }
        if (atlasBackdropAssets.size > 0) {
          await cleanupGuidedAtlasBackdropAssets(job.id, { allowUnsubmitted: true }).catch((cleanupError) =>
            logger.warn({ cleanupError, jobId: job.id },
              "failed to reconcile Atlas backdrop assets after render failure"),
          );
        }
        throw error;
      }
      if (atlasBackdropAssets.size > 0) {
        // renderTopicStoryboard has returned, so this runner will make no more
        // scene submissions even when a test/legacy provider has no task receipt.
        await cleanupGuidedAtlasBackdropAssets(job.id, { allowUnsubmitted: true });
      }
      let finalBuffer = result.buffer;
      let presenterEvents: VideoProviderEvent[] = [];
      if (
        board.mode === "character_story" &&
        options.videoTemplateId &&
        options.presenterBroll
      ) {
        let cursorMs = 0;
        let snapshot = {
          ...options.presenterBroll,
          lines: board.scenes.map((scene, index) => {
            const startMs = cursorMs;
            cursorMs += Math.round((result.renderedSceneDurations?.[index] ?? scene.durationSec) * 1000);
            return { index: index + 1, startMs, endMs: cursorMs, text: scene.text };
          }),
        };
        snapshot = {
          ...snapshot,
          durationMs: cursorMs,
          beats: snapshot.beats.map((beat, index) => {
            const scene = board.scenes.find((candidate) => candidate.id === beat.id);
            return {
              ...beat,
              startMs: snapshot.lines[index]?.startMs ?? beat.startMs,
              endMs: snapshot.lines[index]?.endMs ?? beat.endMs,
              query: scene?.brollVisual?.trim() || beat.query,
              lineIndexes: [index + 1],
            };
          }),
        };
        await setJob(job.id, { options: { ...options, presenterBroll: snapshot } });
        snapshot = await resolvePresenterBrollAssets({
          snapshot,
          aspectRatio,
          meterContext: videoMeterContext(job, "topic-presenter-broll"),
          visualsSource: "stock",
          stockSource: isStockSourceChoice(options.stockSource) ? options.stockSource : "auto",
          upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
          load: async (objectPath) =>
            (
              await loadTenantObject(
                objectPath,
                job.tenantId,
                MAX_SOURCE_VIDEO_BYTES,
                "Character Story B-roll asset",
              )
            ).buffer,
          onStage,
          onCheckpoint: async (next) => {
            snapshot = next;
            presenterEvents = unaccountedPresenterBrollEvents(next);
            await setJob(job.id, { options: { ...options, presenterBroll: next } });
          },
        });
        presenterEvents = unaccountedPresenterBrollEvents(snapshot);
        finalBuffer = await renderPresenterBroll({
          presenterVideo: result.buffer,
          snapshot,
          aspectRatio,
          subtitles: false,
          captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
          accentColor: branding?.accentColor ?? null,
          watermark: null,
          load: async (objectPath, assetKind) =>
            (
              await loadTenantObject(
                objectPath,
                job.tenantId,
                assetKind === "image" ? MAX_SOURCE_IMAGE_BYTES : MAX_SOURCE_VIDEO_BYTES,
                "Character Story B-roll asset",
              )
            ).buffer,
          onStage,
        });
      }
      return {
        buffer: finalBuffer,
        ...(result.renderedSceneDurations ? { renderedTimeline: measuredSceneTimeline(board.scenes.map((scene) => scene.id), result.renderedSceneDurations) } : {}),
        provider: result.provider,
        model: result.model,
        providerEvents: [...topicSceneEvents, ...presenterEvents],
        qa: { expectedDurationSec: result.durationSec, expectAudio: true, label: "topic video" },
      };
    }

    // First run with review asked for: plan, then stop. No music is composed
    // and no clip is animated until the plan is approved.
    if (reviewable) {
      let storyboard = await planTopicStoryboard({
        referenceImages: options.referenceImages,
        referenceImageSelection: options.referenceImageSelection,
        characterSnapshot: options.characterSnapshot,
        tenantId: job.tenantId,
        meterContext: videoMeterContext(job, "storyboard-planner"),
        videoJobId: job.id,
        topic: job.prompt ?? "",
        approvedScript: options.guidedStory
          ? options.guidedStory.script.scenes
              .flatMap((scene) => scene.lines)
              .map((line) => line.text)
              .join(" ")
          : null,
        guidedStory: options.guidedStory ?? null,
        aspectRatio,
        voice: effectiveVoice,
        clonedVoice,
        paragraphCount: options.paragraphCount ?? 1,
        templateRuntime: options.templateRuntime ?? null,
        visualsSource: reviewable,
        // Framing is planned now and rendered later, so the plan has to know
        // whether these scenes will be synced — a wide shot cannot be.
        characterLipSync: options.characterLipSync === true,
        characterId: options.characterId ?? null,
        outfitId: options.outfitId ?? null,
        wardrobeNotes: options.wardrobeNotes ?? null,
        brandVoice: withComplianceVoice(branding?.voiceHint ?? null, options.compliance),
        referenceStyle: compiledReferenceStyle,
        creativeVisualGuidance: withComplianceVisual(creative.visual, options.compliance),
        scriptVariant,
        suppliedPlan: isSuppliedPlan(options.suppliedPlan) ? options.suppliedPlan : null,
        materializePreviews: !hasDeferredTemplateFunding(job) && !options.referenceImages?.length,
        upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
        onPreviewProviderFailure: async ({ scenes, sceneIndex, error }) => {
          await recordPreviewFailureBoundary(job, scenes, sceneIndex, error);
        },
        onStage,
      });
      let persistedOptions = options.referenceImages?.length
        ? { ...options, referenceImagesReviewPending: options.reviewStoryboard === true }
        : options;
      if (
        storyboard.mode === "character_story" &&
        options.videoTemplateId &&
        options.characterId
      ) {
        const presenterBroll = characterStoryPresenterBroll(storyboard);
        storyboard = {
          ...storyboard,
          scenes: storyboard.scenes.map((scene, index) => ({
            ...scene,
            brollVisual: presenterBroll.beats[index]?.query ?? scene.text,
          })),
        };
        persistedOptions = { ...options, presenterBroll };
        await setJob(job.id, {
          options: persistedOptions,
        });
      }
      if (hasDeferredTemplateFunding(job)) {
        const fundingResult = await fundPlannedTemplateVisualWork(job, storyboard);
        if (!fundingResult.funded) {
          return { paused: true, storyboard, fundingError: fundingResult.error };
        }
        persistedOptions = fundingResult.job.options!;
      }
      if (options.reviewStoryboard && !options.referenceImages?.length) return { paused: true, storyboard };
      // No-review multi-operation jobs still use the same checkpoint-capable
      // renderer; they simply approve their generated plan immediately. The
      // planner may already have uploaded narration, stills, and character
      // keyframes, so persist the whole board before recursive rendering,
      // MusicGen, composition, or the first scene checkpoint.
      await setJob(job.id, { storyboard, options: persistedOptions });
      return produceVideo({ ...job, storyboard, options: persistedOptions }, onStage);
    }

    // MusicGen tops out at 30s; the composer loops the bed, so 30 is enough.
    const music = await resolveMusic(job, options, 30, onStage);
    const result = await generateTopicVideo({
      tenantId: job.tenantId,
      meterContext: videoMeterContext(job, "topic-video"),
      videoJobId: job.id,
      topic: job.prompt ?? "",
      aspectRatio,
      voice: effectiveVoice,
      clonedVoice,
      stockSource: isStockSourceChoice(options.stockSource) ? options.stockSource : "auto",
      subtitles: options.subtitles ?? false,
      subtitleLocale:
        options.guidedStory?.locale === "te" ||
        options.guidedStory?.locale === "ta" ||
        options.guidedStory?.locale === "hi"
          ? options.guidedStory.locale
          : undefined,
      captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
      paragraphCount: options.paragraphCount ?? 1,
      templateRuntime: options.templateRuntime ?? null,
      music,
      visualsSource,
      characterId: options.characterId ?? null,
      characterLipSync: options.characterLipSync === true,
      outfitId: options.outfitId ?? null,
      wardrobeNotes: options.wardrobeNotes ?? null,
      characterSnapshot: options.characterSnapshot,
      brandVoice: withComplianceVoice(branding?.voiceHint ?? null, options.compliance),
      referenceStyle: compiledReferenceStyle,
      creativeVisualGuidance: withComplianceVisual(creative.visual, options.compliance),
      scriptVariant,
      suppliedPlan: isSuppliedPlan(options.suppliedPlan) ? options.suppliedPlan : null,
      accentColor: branding?.accentColor ?? null,
      watermark,
      motionPreset: options.motionPreset ?? null,
      cinematography: options.cinematography ?? null,
      seed: options.seed ?? null,
      modelOptions: model,
      onStage,
    });
    return {
      buffer: result.buffer,
      provider: result.provider,
      model: result.model,
      qa: {
        expectedDurationSec: result.durationSec,
        expectAudio: true,
        label: "topic video",
      },
    };
  }

  if (job.engine === "localized_dub") {
    // Re-check the kill switch at execution time: a job queued moments before
    // an admin flips the feature off fails through the normal terminal/refund
    // path rather than spending on a disabled feature.
    if (!(await isFeatureEnabled("videoLocalization").catch(() => true))) {
      throw new VideoJobInputError("Video localization is currently turned off.");
    }
    // Lip-sync (LatentSync) kill switch: localized_dub feeds its audio into
    // LatentSync after dubbing, so the lipSync switch gates this path too.
    if (!(await isFeatureEnabled("lipSync").catch(() => true))) {
      throw new VideoJobInputError("Lip-synced videos are currently turned off.");
    }

    const sourcePath = options.sourceVideoPath;
    if (!sourcePath) throw new VideoJobInputError("No source video provided.");

    // Defense-in-depth: re-assert tenant scope at load time (the route already
    // checked, but a hand-crafted DB row or recovery path must never escape it).
    if (!sourcePath.startsWith(`/objects/${job.tenantId}/`)) {
      throw new VideoJobInputError("Invalid source video path.");
    }

    const track = options.localizedTrack;
    if (!track) throw new VideoJobInputError("No localized track provided.");
    if (!track.scriptApproved) {
      throw new VideoJobInputError("Localized dub job is missing script approval.");
    }
    // Defense-in-depth on the consent hard gate (same as lip_sync engine).
    if (track.lipSyncConsent !== true) {
      throw new VideoJobInputError(
        "This job is missing the recorded likeness consent, so it was not generated.",
      );
    }
    if (!track.cues || track.cues.length === 0) {
      throw new VideoJobInputError("Localized dub job has no cues.");
    }
    // Defensive text check: a hand-crafted DB row or buggy migration could
    // sneak in a blank cue that would produce silent audio and confuse the QA
    // gate. Reject before spending any compute.
    for (const c of track.cues) {
      if (!c.text || c.text.trim().length === 0) {
        throw new VideoJobInputError(`Cue ${c.index} has blank text.`);
      }
    }

    const video = await loadTenantObject(
      sourcePath,
      job.tenantId,
      MAX_SOURCE_VIDEO_BYTES,
      "Source video",
    );
    if (!ALLOWED_SOURCE_VIDEO_TYPES.has(video.mimeType)) {
      throw new VideoJobInputError(
        "Unsupported source video type. Please upload an MP4, MOV, or WebM video.",
      );
    }

    const cues: ApprovedDubCue[] = track.cues.map((c) => ({
      index: c.index,
      startMs: c.startMs,
      endMs: c.endMs,
      text: c.text,
    }));

    const voiceMode = track.voiceMode ?? "stock";

    // ----------------------------------------------------------------
    // Build audio + collect orchestration metadata per voiceMode.
    // ----------------------------------------------------------------

    // Snapshot locale before any async helpers (narrows the nullable track once).
    const dubLocale = track.locale;
    const localeLabel = { te: "Telugu", ta: "Tamil", hi: "Hindi" }[dubLocale];
    let repairClientPromise: ReturnType<typeof getTextGenClient> | null = null;
    const repairedCueIndexes = new Map<string, number>();

    /**
     * Repair only the cue that exceeded the real synthesized-audio budget.
     * The original timings stay immutable; the revised text is re-synthesized
     * by the same voice inside orchestrateLocalizedDubFull.
     */
    async function repairOverflowingCue(
      cue: ApprovedDubCue,
      overrunMs: number,
      attempt: number,
    ): Promise<string> {
      if (!repairClientPromise) {
        repairClientPromise = (async () => {
          const tenant = (
            await db
              .select({ aiModel: tenantsTable.aiModel })
              .from(tenantsTable)
              .where(eq(tenantsTable.id, job.tenantId))
              .limit(1)
          )[0];
          return getTextGenClient(tenant?.aiModel ?? "gpt-5.4", {
            tenantId: job.tenantId,
            refKind: "videoJob",
            refId: String(job.id),
            funding: videoMeterContext(job, "localized-dub-repair").funding,
            operationKey: `localized-dub-repair:${job.id}`,
          });
        })();
      }
      const textGen = await repairClientPromise;
      const slotMs = cue.endMs - cue.startMs;
      const completion = await textGen.client.chat.completions.create({
        model: textGen.model,
        messages: [
          {
            role: "system",
            content:
              `You shorten one ${localeLabel} subtitle for spoken timing. Preserve its full meaning, ` +
              "tone, names, numbers, and calls to action. Remove only expendable wording. " +
              "Do not translate it to another language, add facts, merge cues, or explain. " +
              'Reply with JSON only: {"text":"the revised line"}.',
          },
          {
            role: "user",
            content:
              `The line has a ${slotMs} ms slot and remains ${overrunMs} ms too long after the ` +
              `allowed 8% speed-up. Repair attempt ${attempt} of 2.\n\n${cue.text}`,
          },
        ],
        max_completion_tokens: 512,
        response_format: { type: "json_object" },
      });
      const raw = completion.choices[0]?.message?.content ?? "{}";
      const parsed = parseModelJsonObject(raw) as { text?: unknown } | null;
      const revised = typeof parsed?.text === "string" ? parsed.text.trim() : "";
      if (!revised) {
        throw new VideoGenProviderError(
          `Automatic timing repair returned no usable ${localeLabel} text for cue ${cue.index}.`,
        );
      }
      repairedCueIndexes.set(revised, cue.index);
      return revised;
    }

    // Helper: run LatentSync + burn subtitles and return the final video.
    async function lipSyncAndBurn(
      audioBuffer: Buffer,
      audioMime: string,
      burnCues: readonly ApprovedDubCue[],
    ): Promise<Buffer> {
      onStage("Syncing the lips");
      await requirePricedVideoCall(
        "replicate",
        LATENT_SYNC.model,
        Math.max(0.1, lastCueEntry.endMs / 1000),
        videoPriceCriteria({ hasReferenceVideo: true }),
      );
      const replicateDef = getVideoGenProviderDef("replicate");
      const replicateApiKey = replicateDef ? await resolveVideoGenApiKey(replicateDef) : null;
      const ls = await generateLipSyncWithReplicate(
        {
          source: video,
          audio: { buffer: audioBuffer, mimeType: audioMime },
          def: LATENT_SYNC,
          durationSec: Math.max(0.1, lastCueEntry.endMs / 1000),
          meterCtx: lipSyncMeterContext(job, "localized_dub_lip_sync"),
        },
        replicateApiKey,
      );
      onStage("Burning subtitles");
      const { burnSubtitles, replaceAudio } = await import("../localization/dub");
      const complete = await preserveLipSyncTail(ls.buffer, video.buffer);
      return burnSubtitles({
        // Keep the complete source picture but never leak the old-language
        // soundtrack into a restored tail. The submitted dub silence-pads it.
        video: await replaceAudio(complete, audioBuffer),
        cues: burnCues.map((c) => ({
          index: c.index,
          startMs: c.startMs,
          endMs: c.endMs,
          text: c.text,
        })),
        locale: dubLocale,
      });
    }

    const lastCueEntry = cues[cues.length - 1]!;
    const minDurationSec = Math.max(0, lastCueEntry.endMs / 1000 - 0.25);

    if (voiceMode === "source_voice") {
      // ElevenLabs first transfers the source speaker into the target
      // language. That clean result seeds a temporary voice used to speak the
      // EXACT approved cues, so provider-owned translations can never diverge
      // from the subtitles or immutable result snapshot.
      const brandVoiceCloneEnabled = await isFeatureEnabled("brandVoiceClone").catch(() => true);
      if (!brandVoiceCloneEnabled) {
        throw new VideoJobInputError("Brand voice cloning is currently turned off.");
      }
      const elDef = getVoiceCloneProviderDef("elevenlabs");
      const elApiKey = elDef ? await resolveVoiceCloneApiKey(elDef) : null;
      if (!elDef || !elApiKey) {
        throw new VideoGenNotConfiguredError(
          "Source-voice dubbing requires the ElevenLabs API key. " +
            "Ask an administrator to add it in the admin dashboard.",
        );
      }
      onStage("Preserving source voice with ElevenLabs");
      const elAudio = await meter({
        ...videoMeterContext(job, "source-voice-dubbing"),
        provider: "elevenlabs",
        model: "dubbing",
        operationKey: `video-job:${job.id}:source-voice-dubbing`,
      }, "voice", Math.max(0.001, minDurationSec), () => elevenLabsDubSourceVoice({
          apiKey: elApiKey,
          videoBytes: video.buffer,
          videoMime: video.mimeType,
          targetLang: track.locale,
        }), async (audio) => ({
          actualQuantity: await probeAudioDurationSeconds(audio, "elevenlabs-dub-audio"),
        }), { reservationQuantity: audioDurationReservationSeconds(minDurationSec) });
      const referenceWav = await extractVoiceSampleWav(elAudio);
      const temporaryVoiceId = await meter({
        ...videoMeterContext(job, "source-voice-clone"),
        provider: "elevenlabs",
        model: "instant_voice_clone",
        operationKey: `video-job:${job.id}:source-voice-clone`,
      }, "voice", Math.max(0.001, parseWav(referenceWav).durationSec), () => elDef.clone({
          apiKey: elApiKey,
          name: `KOKAO localized source ${job.id}`,
          audio: referenceWav,
          mimeType: "audio/wav",
        }));

      try {
        onStage("Fitting approved lines to the source voice");
        const dubResult = await orchestrateLocalizedDubFull(video.buffer, {
          locale: dubLocale,
          provider: "openai",
          model: "gpt-audio",
          speaker: "nova",
          cues,
        }, {
          speakCue: (text) => {
            const cueIndex = cues.find((cue) => cue.text === text)?.index ?? 0;
            return meter({
              ...videoMeterContext(job, `source-voice-tts:cue:${cueIndex}`),
              refId: `${job.id}:${cueIndex}`,
              provider: "elevenlabs",
              model: "eleven_multilingual_v2",
              operationKey: `video-job:${job.id}:source-voice-tts:cue:${cueIndex}`,
            }, "voice", conservativeSpeechDurationSeconds(text), () =>
              elDef.speak({ apiKey: elApiKey, voiceId: temporaryVoiceId, text }),
            (audio) => ({ actualQuantity: wavDurationSeconds(audio) }),
            { reservationQuantity: speechDurationReservationSeconds(text) });
          },
          repairCue: repairOverflowingCue,
          renderVideo: false,
        });
        const burnedVideo = await lipSyncAndBurn(
          dubResult.dubTrackWav,
          "audio/wav",
          dubResult.finalCues,
        );

        const replicateDef2 = getVideoGenProviderDef("replicate");
        const localizedResult: LocalizedDubResult = {
          locale: dubLocale,
          voiceMode,
          provider: "elevenlabs",
          model: "dubbing+instant-voice",
          finalCues: Array.from(dubResult.finalCues).map((c) => ({
            index: c.index,
            startMs: c.startMs,
            endMs: c.endMs,
            text: c.text,
          })),
          repairedCueIndices: dubResult.repairedCueIndices,
          sourceVideoPath: sourcePath,
        };
        return {
          buffer: burnedVideo,
          provider: replicateDef2?.id ?? "replicate",
          model: "bytedance/latentsync",
          qa: { minDurationSec, expectAudio: true, label: "localized dub video" },
          localizedResult,
        };
      } finally {
        await elDef
          .remove({ apiKey: elApiKey, voiceId: temporaryVoiceId })
          .catch((err) => {
            logger.warn(
              { err, jobId: job.id },
              "Temporary source-voice clone cleanup failed",
            );
          });
      }
    }

    if (voiceMode === "brand_voice") {
      // Brand-kit cloned ElevenLabs voice — synthesise each cue, then assemble.
      const brandVoiceCloneEnabled = await isFeatureEnabled("brandVoiceClone").catch(() => true);
      if (!brandVoiceCloneEnabled) {
        throw new VideoJobInputError("Brand voice cloning is currently turned off.");
      }
      const branding = await loadVideoBranding(
        job.tenantId,
        options.brandKitId ?? null,
      ).catch((err) => {
        logger.warn({ err, jobId: job.id }, "Brand kit lookup failed for localized_dub brand_voice");
        return null;
      });
      if (!branding?.clonedVoice) {
        throw new VideoJobInputError(
          "Brand-voice dubbing requires a brand kit with a configured cloned voice. " +
            "Set up a cloned voice in the brand kit settings.",
        );
      }
      onStage("Dubbing with brand voice");

      const clonedVoiceRef = branding.clonedVoice;
      const dubResult = await orchestrateLocalizedDubFull(video.buffer, {
        locale: dubLocale,
        // provider/model/speaker are bypassed by the speakCue injection below.
        provider: "openai",
        model: "gpt-audio",
        speaker: "nova",
        cues,
      }, {
        speakCue: async (text) => {
          // The orchestrator calls cues sequentially. Original cue text gives
          // us the durable job/cue identity; a timing-repaired line remains
          // tied to that same cue through its unique position.
          const cueIndex =
            cues.find((cue) => cue.text === text)?.index ?? repairedCueIndexes.get(text) ?? 0;
          return speakLocalizedBrandVoiceCue({
            tenantId: job.tenantId,
            jobId: job.id,
            cueIndex,
            operationStage: "localized-brand-tts",
            funding: videoMeterContext(job, `localized-brand-tts:${cueIndex}`).funding,
            voice: clonedVoiceRef,
            text,
            languageCode: dubLocale,
          });
        },
        repairCue: repairOverflowingCue,
        renderVideo: false,
      });

      const burnedVideo = await lipSyncAndBurn(
        dubResult.dubTrackWav,
        "audio/wav",
        dubResult.finalCues,
      );
      const replicateDef2 = getVideoGenProviderDef("replicate");
      const localizedResult: LocalizedDubResult = {
        locale: dubLocale,
        voiceMode,
        provider: clonedVoiceRef.provider,
        model: "cloned-voice",
        finalCues: Array.from(dubResult.finalCues).map((c) => ({
          index: c.index,
          startMs: c.startMs,
          endMs: c.endMs,
          text: c.text,
        })),
        repairedCueIndices: dubResult.repairedCueIndices,
        sourceVideoPath: sourcePath,
      };
      return {
        buffer: burnedVideo,
        provider: replicateDef2?.id ?? "replicate",
        model: "bytedance/latentsync",
        qa: { minDurationSec, expectAudio: true, label: "localized dub video" },
        localizedResult,
      };
    }

    // stock mode: TTS synthesis using provider/model/speaker snapshot.
    {
      const narration = normalizeLocalizedNarrationSelection(track);
      onStage("Dubbing and burning subtitles");
      const dubResult = await orchestrateLocalizedDubFull(video.buffer, {
        locale: dubLocale,
        provider: narration.provider,
        model: narration.model,
        speaker: narration.speaker,
        voice: track.voice,
        cues,
      }, {
        repairCue: repairOverflowingCue,
        renderVideo: false,
        meterContext: {
          tenantId: job.tenantId,
          refKind: "videoJob",
          refId: String(job.id),
          funding: videoMeterContext(job, "localized-stock-tts").funding,
          operationKey: `video-job:${job.id}:localized-stock-tts`,
        },
      });

      const burnedVideo = await lipSyncAndBurn(
        dubResult.dubTrackWav,
        "audio/wav",
        dubResult.finalCues,
      );
      const replicateDef2 = getVideoGenProviderDef("replicate");
      const localizedResult: LocalizedDubResult = {
        locale: dubLocale,
        voiceMode,
        provider: narration.provider,
        model: narration.model,
        finalCues: Array.from(dubResult.finalCues).map((c) => ({
          index: c.index,
          startMs: c.startMs,
          endMs: c.endMs,
          text: c.text,
        })),
        repairedCueIndices: dubResult.repairedCueIndices,
        sourceVideoPath: sourcePath,
      };
      return {
        buffer: burnedVideo,
        provider: replicateDef2?.id ?? "replicate",
        model: "bytedance/latentsync",
        qa: { minDurationSec, expectAudio: true, label: "localized dub video" },
        localizedResult,
      };
    }
  }

  throw new VideoJobInputError(`Unknown video engine: ${job.engine}`);
}

function isStockSourceChoice(value: string | undefined): value is StockSourceChoice {
  return value === "auto" || value === "pexels" || value === "pixabay" || value === "wikimedia";
}

/**
 * Run one video job to completion. `funding` is how the route paid for it
 * ("quota" = counts against the monthly plan, "credit" = already debited).
 *
 * A job that asked for storyboard review stops halfway: it lands in
 * awaiting_review with its plan on the row, and nothing is metered or refunded
 * until the plan is approved (resumeVideoGenerationJob) or expires.
 */
export async function runVideoGenerationJob(
  jobId: number,
  funding: "quota" | "credit" | "wallet" | "credits",
): Promise<void> {
  // Atomic claim: only one runner can move a job out of queued, so a retry or
  // a restart cannot double-spend a reservation.
  const claimed = (
    await db
      .update(videoGenerationsTable)
      .set({
        status: "processing",
        stage: "Getting started",
        funding: sql`case
          when ${videoGenerationsTable.options}->'recovery'->'verificationOnly'->>'reason' = 'indic_cross_script_asr_recheck'
            and coalesce(${videoGenerationsTable.funding}, 'quota') <> 'credits'
          then null
          else coalesce(${videoGenerationsTable.funding}, ${funding})
        end`,
      })
      .where(and(eq(videoGenerationsTable.id, jobId), eq(videoGenerationsTable.status, "queued")))
      .returning()
  )[0];
  if (!claimed) return;
  await executeVideoJob(claimed, claimed.funding ?? funding);
}

/**
 * Materialize only the missing review frames of an immutable Guided Story.
 * The operation has its own persisted lifecycle and intentionally never moves
 * the parent job out of awaiting_review.
 */
class GuidedPreviewRenderCancelled extends Error {}

export async function runGuidedPreviewRenderJob(jobId: number): Promise<void> {
  const claimed = await db.transaction(async (tx) => {
    const [fresh] = await tx.select().from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
    const operation = fresh?.options?.guidedPreviewRender;
    if (
      !fresh ||
      fresh.status !== "awaiting_review" ||
      fresh.storyboard?.mode !== "guided_story" ||
      !operation ||
      operation.state !== "queued"
    ) return null;
    const options = {
      ...fresh.options!,
      guidedPreviewRender: {
        ...operation,
        state: "running" as const,
        startedAt: operation.startedAt ?? new Date().toISOString(),
        error: null,
      },
    };
    return (await tx.update(videoGenerationsTable).set({
      options,
      stage: `Rendering missing previews (0 of ${operation.total})`,
      error: null,
      updatedAt: new Date(),
    }).where(eq(videoGenerationsTable.id, fresh.id)).returning())[0]!;
  });
  if (!claimed) return;

  let board = claimed.storyboard!;
  const operationId = claimed.options!.guidedPreviewRender!.operationId;
  const persist = async (
    nextBoard: VideoStoryboard,
    patch: Partial<NonNullable<VideoJobOptions["guidedPreviewRender"]>>,
  ): Promise<void> => {
    await db.transaction(async (tx) => {
      const [current] = await tx.select().from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
      const operation = current?.options?.guidedPreviewRender;
      if (
        !current?.options ||
        current.status !== "awaiting_review" ||
        !operation ||
        operation.operationId !== operationId ||
        !["running", "cancel_requested"].includes(operation.state)
      ) {
        throw new VideoJobInputError(
          "The Guided Story preview operation changed while it was running.",
        );
      }
      const nextOperation = { ...operation, ...patch };
      await tx.update(videoGenerationsTable).set({
        storyboard: nextBoard,
        options: { ...current.options, guidedPreviewRender: nextOperation },
        stage: nextOperation.state === "running"
          ? `Rendering missing previews (${nextOperation.completed} of ${nextOperation.total})`
          : nextOperation.state === "cancel_requested"
            ? "Stopping preview render safely"
            : null,
        error: nextOperation.error,
        updatedAt: new Date(),
      }).where(eq(videoGenerationsTable.id, jobId));
    });
  };
  const stopIfRequested = async (): Promise<void> => {
    const [current] = await db.select({ options: videoGenerationsTable.options })
      .from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, jobId))
      .limit(1);
    const operation = current?.options?.guidedPreviewRender;
    if (
      operation?.operationId === operationId &&
      (operation.state === "cancel_requested" || operation.state === "cancelled")
    ) {
      throw new GuidedPreviewRenderCancelled("Preview rendering was stopped.");
    }
  };

  try {
    const snapshot = claimed.options?.guidedStory;
    if (!snapshot) throw new VideoJobInputError("This Guided Story has no immutable generation snapshot.");
    const referencePreflightError = guidedStoryboardReferenceError(
      claimed.options ?? {},
      board,
    );
    if (referencePreflightError) {
      throw new VideoJobInputError(referencePreflightError);
    }
    if (
      !guidedStoryBackdropsAreApproved(snapshot)
    ) {
      throw new VideoJobInputError(
        "Review and approve the shared backdrop reference before generating scene previews.",
      );
    }
    if (!guidedCastApprovalsMatch({
      draftRevision: snapshot.draftRevision,
      cast: snapshot.cast,
      approvals: snapshot.castApprovals,
    })) {
      throw new VideoJobInputError(GUIDED_CAST_APPROVAL_REQUIRED_MESSAGE);
    }
    const expected = guidedStoryStoryboard(snapshot);
    if (
      expected.scenes.length !== board.scenes.length ||
      expected.scenes.some(
        (scene, index) =>
          !guidedStorySceneImmutableInputsMatch(board.scenes[index], scene),
      )
    ) {
      throw new VideoJobInputError(
        "The Guided Story cast or storyboard fingerprint changed. Start a new immutable attempt.",
      );
    }
    // Legacy snapshots do not copy the backdrop hash into scene visuals. Do
    // the same live byte check as final animation before the first preview
    // provider call so a replaced shared plate cannot be rendered.
    await verifyGuidedBackdropBytesBeforeRender(snapshot, claimed.tenantId);

    const requiredUnits = videoJobUnits(claimed.engine, claimed.options);
    const funding = claimed.options?.storyboardFunding;
    if (
      !claimed.funding ||
      (claimed.funding !== "credits" && funding != null && (
        funding.requiredUnits == null ||
        funding.fundedUnits < funding.requiredUnits
      )) ||
      (claimed.funding === "wallet" &&
        (claimed.walletReservationId == null ||
          (claimed.walletReservedUnits ?? 0) < requiredUnits))
    ) {
      throw new VideoJobInputError(
        "The existing Guided Story reservation is invalid or insufficient for its saved storyboard.",
      );
    }

    let completed = board.scenes.filter((scene) =>
      Boolean(scene.previewPath &&
        (!scene.previewCheckpoint ||
          (scene.previewCheckpoint.status === "complete" &&
            scene.previewPath === scene.previewCheckpoint.targetPath))),
    ).length;
    const latestByRole = new Map<string, Buffer>();
    for (const sceneSnapshot of board.scenes) {
      await stopIfRequested();
      let scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
      if (scene.previewPath && !scene.previewCheckpoint) {
        scene.previewCheckpoint = {
          targetPath: scene.previewPath,
          status: "complete",
        };
        await persist(board, { completed });
      }
      if (
        scene.previewCheckpoint?.status === "complete" &&
        scene.previewPath &&
        scene.previewPath === scene.previewCheckpoint.targetPath
      ) {
        rememberGuidedContinuityImage(scene, (await loadTenantObject(
          scene.previewPath, claimed.tenantId, MAX_SOURCE_IMAGE_BYTES, "Guided Story preview",
        )).buffer, latestByRole);
        continue;
      }
      if (scene.previewCheckpoint?.status === "provider_succeeded") {
        const events = previewCheckpointEvents(scene.previewCheckpoint);
        if (events.length === 0) {
          throw new VideoGenProviderError("Preview checkpoint is missing its provider receipt.");
        }
        if (!(await objectExists(scene.previewCheckpoint.targetPath, claimed.tenantId))) {
          throw new PartialVideoProviderWorkError(events, new VideoGenProviderError(
            "A provider-succeeded Guided Story preview is unavailable and will not be regenerated.",
          ));
        }
        scene.previewPath = scene.previewCheckpoint.targetPath;
        scene.previewCheckpoint = { ...scene.previewCheckpoint, status: "complete" };
        completed += 1;
        await persist(board, { completed });
        rememberGuidedContinuityImage(scene, (await loadTenantObject(
          scene.previewPath, claimed.tenantId, MAX_SOURCE_IMAGE_BYTES, "Guided Story preview",
        )).buffer, latestByRole);
        continue;
      }
      if (scene.previewCheckpoint?.status === "provider_started") {
        throw new VideoGenProviderError(
          `Guided Story scene ${scene.id} has an uncertain provider outcome. It was not regenerated to avoid a duplicate charge.`,
        );
      }

      // A prepared checkpoint proves no provider receipt exists. Minting a new
      // signed target is safe after restart because no paid work is discarded.
      const uploadURL = await objectStorageService.getObjectEntityUploadURL(claimed.tenantId);
      const targetPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
      scene.previewPath = null;
      scene.previewCheckpoint = { targetPath, status: "prepared" };
      await persist(board, { completed });
      await stopIfRequested();

      const previewPath = await regenerateStoryboardPreview({
        tenantId: claimed.tenantId,
        storyboard: board,
        scene,
        aspectRatio: claimed.options?.aspectRatio ?? "9:16",
        meterCtx: videoMeterContext(claimed, `storyboard-preview:${scene.id}`),
        characterId: null,
        upload: (bytes, contentType) => uploadToStorage(claimed.tenantId, bytes, contentType),
        priorImages: guidedContinuityImages(scene, latestByRole),
        imageSelectionPolicy: claimed.options?.guidedStory?.imageModelSnapshot,
        onProviderStart: async () => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "prepared") {
            throw new VideoGenProviderError(
              "Guided Story preview was not safely prepared before provider dispatch.",
            );
          }
          scene.previewCheckpoint = { ...checkpoint, status: "provider_started" };
          await persist(board, { completed });
        },
        onProviderSuccess: async ({ attemptIndex, result }) => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "provider_started") {
            throw new VideoGenProviderError("Guided Story preview checkpoint was not prepared.");
          }
          const events = previewCheckpointEvents(checkpoint);
          const label = `storyboard_preview:${scene.id}:attempt:${events.length + 1}`;
          events.push({
            eventId: videoProviderEventId(claimed, label),
            provider: result.provider,
            model: result.model,
            durationSec: null,
            requestBytes: Buffer.byteLength(scene.visual),
            label,
            costPaise: await computeImageCostPaise({
              provider: result.provider,
              model: result.model,
              inputTokens: result.usage?.inputTokens,
              outputTokens: result.usage?.outputTokens,
              inputTokenDetails: result.usage?.inputTokenDetails,
            }).catch(() => null),
            unitWeight: attemptIndex === 0 ? videoModelMultiplier(claimed.options?.modelId) : 0,
          });
          scene.previewCheckpoint = {
            ...checkpoint,
            status: "provider_succeeded",
            events,
            event: undefined,
          };
          await persist(board, { completed });
        },
        onProviderFailure: async ({ error }) => {
          await recordSceneFailure(
            { ...claimed, storyboard: board },
            scene,
            "storyboard_preview",
            error,
          );
        },
        uploadGenerated: async (result) => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "provider_succeeded") {
            throw new VideoGenProviderError("Guided Story preview has no provider receipt.");
          }
          const path = await uploadToPreparedOrFreshStorage(
            claimed.tenantId, uploadURL, result.buffer, "image/png",
          );
          scene.previewPath = path;
          scene.previewCheckpoint = {
            ...checkpoint,
            targetPath: path,
            status: "complete",
            selectedEventId: checkpoint.events?.at(-1)?.eventId,
          };
          completed += 1;
          await persist(board, { completed });
          rememberGuidedContinuityImage(scene, result.buffer, latestByRole);
          return path;
        },
      });
      scene.previewPath = previewPath;
    }
    await stopIfRequested();
    await persist(board, {
      state: "succeeded",
      completed: board.scenes.length,
      error: null,
      finishedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof GuidedPreviewRenderCancelled) {
      await persist(board, {
        state: "cancelled",
        error: null,
        finishedAt: new Date().toISOString(),
      }).catch((persistError) => {
        logger.error({ err: persistError, jobId }, "Failed to persist Guided Story preview cancellation");
      });
      return;
    }
    const cause = error instanceof PartialVideoProviderWorkError ? error.cause : error;
    const message = cause instanceof Error
      ? cause.message
      : "Guided Story preview rendering failed.";
    await persist(board, {
      state: "failed",
      error: message,
      finishedAt: new Date().toISOString(),
    }).catch((persistError) => {
      logger.error({ err: persistError, jobId }, "Failed to persist Guided Story preview failure");
    });
  }
}
/*
 * The duplicate backdrop-only conflict branch is intentionally disabled: the
 * implementation above combines its backdrop gate with the cast-approval,
 * checkpoint, funding, and active-operation protections from main.
 *
 * Materialize only the missing review frames of an immutable Guided Story.
 * The operation has its own persisted lifecycle and intentionally never moves
 * the parent job out of awaiting_review.
 *
export async function runGuidedPreviewRenderJob(jobId: number): Promise<void> {
  const claimed = await db.transaction(async (tx) => {
    const [fresh] = await tx.select().from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
    const operation = fresh?.options?.guidedPreviewRender;
    if (
      !fresh ||
      fresh.status !== "awaiting_review" ||
      fresh.storyboard?.mode !== "guided_story" ||
      !operation ||
      operation.state !== "queued"
    ) return null;
    const options = {
      ...fresh.options!,
      guidedPreviewRender: {
        ...operation,
        state: "running" as const,
        startedAt: operation.startedAt ?? new Date().toISOString(),
        error: null,
      },
    };
    return (await tx.update(videoGenerationsTable).set({
      options,
      stage: `Rendering missing previews (0 of ${operation.total})`,
      error: null,
      updatedAt: new Date(),
    }).where(eq(videoGenerationsTable.id, fresh.id)).returning())[0]!;
  });
  if (!claimed) return;

  let board = claimed.storyboard!;
  const operationId = claimed.options!.guidedPreviewRender!.operationId;
  const persist = async (
    nextBoard: VideoStoryboard,
    patch: Partial<NonNullable<VideoJobOptions["guidedPreviewRender"]>>,
  ): Promise<void> => {
    await db.transaction(async (tx) => {
      const [current] = await tx.select().from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
      const operation = current?.options?.guidedPreviewRender;
      if (
        !current?.options ||
        current.status !== "awaiting_review" ||
        !operation ||
        operation.operationId !== operationId ||
        operation.state !== "running"
      ) {
        throw new VideoJobInputError(
          "The Guided Story preview operation changed while it was running.",
        );
      }
      const nextOperation = { ...operation, ...patch };
      await tx.update(videoGenerationsTable).set({
        storyboard: nextBoard,
        options: { ...current.options, guidedPreviewRender: nextOperation },
        stage: nextOperation.state === "running"
          ? `Rendering missing previews (${nextOperation.completed} of ${nextOperation.total})`
          : null,
        error: nextOperation.error,
        updatedAt: new Date(),
      }).where(eq(videoGenerationsTable.id, jobId));
    });
  };

  try {
    const snapshot = claimed.options?.guidedStory;
    if (!snapshot) throw new VideoJobInputError("This Guided Story has no immutable generation snapshot.");
    if (
      !guidedStoryBackdropsAreApproved(snapshot)
    ) {
      throw new VideoJobInputError(
        "Review and approve the shared backdrop reference before generating scene previews.",
      );
    }
    const expected = guidedStoryStoryboard(snapshot);
    if (
      expected.scenes.length !== board.scenes.length ||
      expected.scenes.some(
        (scene, index) =>
          !guidedStorySceneImmutableInputsMatch(board.scenes[index], scene),
      )
    ) {
      throw new VideoJobInputError(
        "The Guided Story cast or storyboard fingerprint changed. Start a new immutable attempt.",
      );
    }

    const requiredUnits = videoJobUnits(claimed.engine, claimed.options);
    const funding = claimed.options?.storyboardFunding;
    if (
      !claimed.funding ||
      (claimed.funding !== "credits" && funding != null && (
        funding.requiredUnits == null ||
        funding.fundedUnits < funding.requiredUnits
      )) ||
      (claimed.funding === "wallet" &&
        (claimed.walletReservationId == null ||
          (claimed.walletReservedUnits ?? 0) < requiredUnits))
    ) {
      throw new VideoJobInputError(
        "The existing Guided Story reservation is invalid or insufficient for its saved storyboard.",
      );
    }

    let completed = board.scenes.filter((scene) =>
      Boolean(scene.previewPath &&
        (!scene.previewCheckpoint ||
          (scene.previewCheckpoint.status === "complete" &&
            scene.previewPath === scene.previewCheckpoint.targetPath))),
    ).length;
    const latestByRole = new Map<string, Buffer>();
    for (const sceneSnapshot of board.scenes) {
      let scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
      if (scene.previewPath && !scene.previewCheckpoint) {
        scene.previewCheckpoint = {
          targetPath: scene.previewPath,
          status: "complete",
        };
        await persist(board, { completed });
      }
      if (
        scene.previewCheckpoint?.status === "complete" &&
        scene.previewPath &&
        scene.previewPath === scene.previewCheckpoint.targetPath
      ) {
        rememberGuidedContinuityImage(scene, (await loadTenantObject(
          scene.previewPath, claimed.tenantId, MAX_SOURCE_IMAGE_BYTES, "Guided Story preview",
        )).buffer, latestByRole);
        continue;
      }
      if (scene.previewCheckpoint?.status === "provider_succeeded") {
        const events = previewCheckpointEvents(scene.previewCheckpoint);
        if (events.length === 0) {
          throw new VideoGenProviderError("Preview checkpoint is missing its provider receipt.");
        }
        if (!(await objectExists(scene.previewCheckpoint.targetPath, claimed.tenantId))) {
          throw new PartialVideoProviderWorkError(events, new VideoGenProviderError(
            "A provider-succeeded Guided Story preview is unavailable and will not be regenerated.",
          ));
        }
        scene.previewPath = scene.previewCheckpoint.targetPath;
        scene.previewCheckpoint = { ...scene.previewCheckpoint, status: "complete" };
        completed += 1;
        await persist(board, { completed });
        rememberGuidedContinuityImage(scene, (await loadTenantObject(
          scene.previewPath, claimed.tenantId, MAX_SOURCE_IMAGE_BYTES, "Guided Story preview",
        )).buffer, latestByRole);
        continue;
      }
      if (scene.previewCheckpoint?.status === "provider_started") {
        throw new VideoGenProviderError(
          `Guided Story scene ${scene.id} has an uncertain provider outcome. It was not regenerated to avoid a duplicate charge.`,
        );
      }

      // A prepared checkpoint proves no provider receipt exists. Minting a new
      // signed target is safe after restart because no paid work is discarded.
      const uploadURL = await objectStorageService.getObjectEntityUploadURL(claimed.tenantId);
      const targetPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
      scene.previewPath = null;
      scene.previewCheckpoint = { targetPath, status: "prepared" };
      await persist(board, { completed });

      const previewPath = await regenerateStoryboardPreview({
        tenantId: claimed.tenantId,
        storyboard: board,
        scene,
        aspectRatio: claimed.options?.aspectRatio ?? "9:16",
        meterCtx: videoMeterContext(claimed, `storyboard-preview:${scene.id}`),
        characterId: null,
        upload: (bytes, contentType) => uploadToStorage(claimed.tenantId, bytes, contentType),
        priorImages: guidedContinuityImages(scene, latestByRole),
        imageSelectionPolicy: claimed.options?.guidedStory?.imageModelSnapshot,
        onProviderStart: async () => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "prepared") {
            throw new VideoGenProviderError(
              "Guided Story preview was not safely prepared before provider dispatch.",
            );
          }
          scene.previewCheckpoint = { ...checkpoint, status: "provider_started" };
          await persist(board, { completed });
        },
        onProviderSuccess: async ({ attemptIndex, result }) => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "provider_started") {
            throw new VideoGenProviderError("Guided Story preview checkpoint was not prepared.");
          }
          const events = previewCheckpointEvents(checkpoint);
          const label = `storyboard_preview:${scene.id}:attempt:${events.length + 1}`;
          events.push({
            eventId: videoProviderEventId(claimed, label),
            provider: result.provider,
            model: result.model,
            durationSec: null,
            requestBytes: Buffer.byteLength(scene.visual),
            label,
            costPaise: await computeImageCostPaise({
              provider: result.provider,
              model: result.model,
              inputTokens: result.usage?.inputTokens,
              outputTokens: result.usage?.outputTokens,
              inputTokenDetails: result.usage?.inputTokenDetails,
            }).catch(() => null),
            unitWeight: attemptIndex === 0 ? videoModelMultiplier(claimed.options?.modelId) : 0,
          });
          scene.previewCheckpoint = {
            ...checkpoint,
            status: "provider_succeeded",
            events,
            event: undefined,
          };
          await persist(board, { completed });
        },
        onProviderFailure: async ({ error }) => {
          await recordSceneFailure(
            { ...claimed, storyboard: board },
            scene,
            "storyboard_preview",
            error,
          );
        },
        uploadGenerated: async (result) => {
          scene = board.scenes.find((candidate) => candidate.id === sceneSnapshot.id)!;
          const checkpoint = scene.previewCheckpoint;
          if (!checkpoint || checkpoint.status !== "provider_succeeded") {
            throw new VideoGenProviderError("Guided Story preview has no provider receipt.");
          }
          const path = await uploadToPreparedOrFreshStorage(
            claimed.tenantId, uploadURL, result.buffer, "image/png",
          );
          scene.previewPath = path;
          scene.previewCheckpoint = {
            ...checkpoint,
            targetPath: path,
            status: "complete",
            selectedEventId: checkpoint.events?.at(-1)?.eventId,
          };
          completed += 1;
          await persist(board, { completed });
          rememberGuidedContinuityImage(scene, result.buffer, latestByRole);
          return path;
        },
      });
      scene.previewPath = previewPath;
    }
    await persist(board, {
      state: "succeeded",
      completed: board.scenes.length,
      error: null,
      finishedAt: new Date().toISOString(),
    });
  } catch (error) {
    const cause = error instanceof PartialVideoProviderWorkError ? error.cause : error;
    const message = cause instanceof Error
      ? cause.message
      : "Guided Story preview rendering failed.";
    await persist(board, {
      state: "failed",
      error: message,
      finishedAt: new Date().toISOString(),
    }).catch((persistError) => {
      logger.error({ err: persistError, jobId }, "Failed to persist Guided Story preview failure");
    });
  }
}
*/

/** Execute one explicitly-confirmed Guided Story scene correction. */
export async function runGuidedSceneCorrectionJob(
  jobId: number,
  sceneId: string,
  attemptId: string,
): Promise<void> {
  const claimed = await db.transaction(async (tx) => {
    const [job] = await tx.select().from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
    const scene = job?.storyboard?.scenes.find((item) => item.id === sceneId);
    const attempts = scene?.guidedStory?.corrections?.attempts;
    const attempt = attempts?.find((item) => item.id === attemptId);
    if (
      !job || job.status !== "awaiting_review" ||
      job.storyboard?.mode !== "guided_story" || !scene?.guidedStory ||
      !attempt ||
      !(attempt.state === "queued" ||
        (attempt.state === "provider_succeeded" && attempt.replacementPath)) ||
      attempt.inputFingerprint !== scene.guidedStory.inputFingerprint ||
      attempt.originalPreviewPath !== scene.previewPath
    ) return null;
    const resumeSavedReplacement =
      attempt.state === "provider_succeeded" && Boolean(attempt.replacementPath);
    if (!resumeSavedReplacement) {
      attempt.state = "running";
      attempt.startedAt = new Date().toISOString();
    }
    await tx.update(videoGenerationsTable).set({
      storyboard: job.storyboard,
      stage: `Correcting Guided Story scene ${sceneId}`,
      updatedAt: new Date(),
    }).where(eq(videoGenerationsTable.id, job.id));
    return { job, resumeSavedReplacement };
  });
  if (!claimed?.job.storyboard) return;
  const resumeSavedReplacement = claimed.resumeSavedReplacement;
  const claimedJob = claimed.job;
  const claimedStoryboard = claimedJob.storyboard!;
  const immutableSnapshot = claimedJob.options?.guidedStory;
  const immutableBackdropValid =
    Boolean(immutableSnapshot && guidedStoryBackdropsAreApproved(immutableSnapshot));
  if (
    immutableSnapshot &&
    !guidedCastApprovalsMatch({
      draftRevision: immutableSnapshot.draftRevision,
      cast: immutableSnapshot.cast,
      approvals: immutableSnapshot.castApprovals,
    })
  ) {
    // Continue through the ordinary immutable-input failure path below, which
    // returns reserved correction funding before any provider call.
  }
  const expectedBoard = immutableSnapshot
    && immutableBackdropValid
    && guidedCastApprovalsMatch({
      draftRevision: immutableSnapshot.draftRevision,
      cast: immutableSnapshot.cast,
      approvals: immutableSnapshot.castApprovals,
    })
    ? guidedStoryStoryboard(immutableSnapshot)
    : null;
  if (
    !expectedBoard ||
    expectedBoard.scenes.length !== claimedStoryboard.scenes.length ||
    expectedBoard.scenes.some((expected, index) =>
      !guidedStorySceneImmutableInputsMatch(claimedStoryboard.scenes[index], expected))
  ) {
    const scene = claimedStoryboard.scenes.find((item) => item.id === sceneId);
    const attempt = scene?.guidedStory?.corrections?.attempts.find((item) => item.id === attemptId);
    if (attempt) {
      if (attempt.funding === "wallet" && attempt.walletReservation) {
        await refundWallet(
          claimedJob.tenantId,
          attempt.walletReservation,
          "Guided correction immutable inputs changed",
        ).catch(() => {});
      } else if (attempt.funding === "credit") {
        await refundCredits(
          claimedJob.tenantId,
          "image",
          1,
          "Guided correction immutable inputs changed",
        ).catch(() => {});
      }
      attempt.state = "failed";
      attempt.error = "The immutable Guided Story inputs changed; no provider call was made.";
      attempt.finishedAt = new Date().toISOString();
      await setJob(jobId, { storyboard: claimedStoryboard, stage: null });
    }
    return;
  }

  const persistAttempt = async (
    mutate: (attempt: NonNullable<VideoStoryboardScene["guidedStory"]>["corrections"] extends infer C
      ? C extends { attempts: Array<infer A> } ? A : never : never,
      scene: VideoStoryboardScene) => void,
  ): Promise<VideoGeneration> => db.transaction(async (tx) => {
    const [job] = await tx.select().from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, jobId)).for("update").limit(1);
    const scene = job?.storyboard?.scenes.find((item) => item.id === sceneId);
    const attempt = scene?.guidedStory?.corrections?.attempts.find((item) => item.id === attemptId);
    if (!job?.storyboard || !scene?.guidedStory || !attempt) {
      throw new VideoJobInputError("Guided scene correction no longer exists.");
    }
    mutate(attempt, scene);
    const [saved] = await tx.update(videoGenerationsTable).set({
      storyboard: job.storyboard,
      stage: attempt.state === "succeeded" || attempt.state === "failed" ||
        attempt.state === "outcome_unknown" ? null : job.stage,
      updatedAt: new Date(),
    }).where(and(
      eq(videoGenerationsTable.id, jobId),
      eq(videoGenerationsTable.status, "awaiting_review"),
    )).returning();
    if (!saved) throw new VideoJobInputError("Guided Story is no longer awaiting review.");
    return saved;
  });
  if (!immutableBackdropValid) {
    const attempt = claimedStoryboard.scenes
      .find((item) => item.id === sceneId)
      ?.guidedStory?.corrections?.attempts.find((item) => item.id === attemptId);
    if (attempt?.funding === "wallet" && attempt.walletReservation) {
      await refundWallet(
        claimedJob.tenantId,
        attempt.walletReservation,
        "Guided correction missing approved backdrop",
      ).catch(() => {});
    } else if (attempt?.funding === "credit") {
      await refundCredits(
        claimedJob.tenantId,
        "image",
        1,
        "Guided correction missing approved backdrop",
      ).catch(() => {});
    }
    await persistAttempt((current) => {
      current.state = "failed";
      current.error =
        "Review and approve the shared backdrop reference before retrying this scene correction.";
      current.finishedAt = new Date().toISOString();
    });
    return;
  }
  if (resumeSavedReplacement) {
    await persistAttempt((attempt, scene) => {
      scene.previewPath = attempt.replacementPath;
      scene.previewCheckpoint = { targetPath: attempt.replacementPath!, status: "complete" };
      scene.guidedStory!.inconsistencyFlags = scene.guidedStory!.inconsistencyFlags
        .filter((flag) => !flag.startsWith("user_reported:"));
      attempt.state = "succeeded";
      attempt.error = null;
      attempt.finishedAt = new Date().toISOString();
    });
    return;
  }

  let providerStarted = false;
  let provider = "";
  let model = "";
  let actualCostPaise: number | null = null;
  let responseBytes = 0;
  try {
    const guidedSnapshot = claimedJob.options?.guidedStory;
    if (
      guidedSnapshot &&
      !guidedCastApprovalsMatch({
        draftRevision: guidedSnapshot.draftRevision,
        cast: guidedSnapshot.cast,
        approvals: guidedSnapshot.castApprovals,
      })
    ) {
      throw new VideoJobInputError(GUIDED_CAST_APPROVAL_REQUIRED_MESSAGE);
    }
    if (guidedSnapshot) {
      await verifyGuidedBackdropBytesBeforeRender(guidedSnapshot, claimedJob.tenantId);
    }
    const scene = claimedStoryboard.scenes.find((item) => item.id === sceneId)!;
    const attempt = scene.guidedStory!.corrections!.attempts.find((item) => item.id === attemptId)!;
    const correctedScene: VideoStoryboardScene = {
      ...scene,
      visual: `${scene.visual}\nBackdrop policy: ${
        attempt.backdropMode === "scene_only_background"
          ? "Change only this scene's background as requested; do not alter the frozen cast or outfit references."
          : "Keep the frozen approved shared backdrop unchanged."
      }\nCorrection request (${attempt.category}): ${attempt.note}`,
    };
    const priorImages = await loadGuidedContinuityBeforeScene(
      claimedStoryboard,
      scene.id,
      claimedJob.tenantId,
    );
    let walletOperationId: number | null = null;
    const generate = async (
      confirmSuccess?: (meta?: { provider?: string; model?: string; costPaise?: number }) => Promise<void>,
    ) => regenerateStoryboardPreview({
      tenantId: claimedJob.tenantId,
      storyboard: claimedStoryboard,
      scene: correctedScene,
      aspectRatio: claimedJob.options?.aspectRatio ?? "9:16",
      meterCtx: {
        ...videoMeterContext(claimedJob, `storyboard-correction:${scene.id}:${attempt.id}`),
        funding: videoFundingSnapshot({
          tenantId: claimedJob.tenantId,
          funding: attempt.funding,
          options: { meterFunding: attempt.meterFunding },
        }),
      },
      upload: (bytes, contentType) => uploadToStorage(claimedJob.tenantId, bytes, contentType),
      priorImages,
      imageSelectionPolicy: claimedJob.options?.guidedStory?.imageModelSnapshot,
      onProviderStart: async () => {
        providerStarted = true;
        await persistAttempt((current) => { current.state = "provider_started"; });
      },
      onProviderSuccess: async ({ result }) => {
        provider = result.provider;
        model = result.model;
        responseBytes = result.buffer.length;
        actualCostPaise = await computeImageCostPaise({
          provider, model,
          inputTokens: result.usage?.inputTokens,
          outputTokens: result.usage?.outputTokens,
          inputTokenDetails: result.usage?.inputTokenDetails,
        }).catch(() => null);
        await confirmSuccess?.({
          provider, model,
          ...(actualCostPaise !== null ? { costPaise: actualCostPaise } : {}),
        });
        await persistAttempt((current) => {
          current.state = "provider_succeeded";
          current.provider = provider;
          current.model = model;
          current.actualCostPaise = actualCostPaise;
        });
      },
      uploadGenerated: async (result) => {
        const path = await uploadToStorage(claimedJob.tenantId, result.buffer, "image/png");
        await persistAttempt((current) => {
          current.replacementPath = path;
          current.state = "provider_succeeded";
        });
        return path;
      },
    });
    let replacementPath: string;
    if (attempt.funding === "wallet" && attempt.walletReservation) {
      const executed = await executeWalletProviderOperation({
        tenantId: claimedJob.tenantId,
        reservation: attempt.walletReservation,
        operationKind: "guided_scene_correction",
        operationKey: attempt.id,
        settlement: {
          kind: "image",
          costPaise: null,
          provider: null,
          model: null,
          refKind: "videoJob",
          refId: `${jobId}:guided-correction:${sceneId}:${attempt.version}`,
        },
      }, (confirmSuccess) => generate(confirmSuccess), () => ({
        provider, model,
        ...(actualCostPaise !== null ? { costPaise: actualCostPaise } : {}),
      }), {
        requireExplicitSuccessConfirmation: true,
        isFailureConfirmed: () => !providerStarted,
      });
      walletOperationId = executed.operationId;
      replacementPath = executed.value;
      await settleWalletProviderOperationDurably(executed.operationId);
    } else {
      replacementPath = await generate();
    }
    await persistAttempt((current, currentScene) => {
      // Commit the selected scene only after upload and this transaction are durable.
      currentScene.previewPath = replacementPath;
      currentScene.previewCheckpoint = {
        targetPath: replacementPath,
        status: "complete",
      };
      currentScene.guidedStory!.inconsistencyFlags =
        currentScene.guidedStory!.inconsistencyFlags.filter((flag) =>
          !flag.startsWith("user_reported:"));
      current.state = "succeeded";
      current.replacementPath = replacementPath;
      current.walletOperationId = walletOperationId;
      current.provider = provider;
      current.model = model;
      current.actualCostPaise = actualCostPaise;
      current.error = null;
      current.finishedAt = new Date().toISOString();
    });
    await recordUsage(claimedJob.tenantId, "image", {
      durationMs: 0,
      responseBytes,
      model,
      provider,
      funding: attempt.funding,
    }).catch((error) =>
      logger.error({ err: error, jobId, sceneId }, "Failed to record Guided correction usage"));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Guided scene correction failed.";
    const failedScene = claimedStoryboard.scenes.find((item) => item.id === sceneId);
    const failedAttempt = failedScene?.guidedStory?.corrections?.attempts.find(
      (item) => item.id === attemptId,
    );
    if (!providerStarted && failedAttempt) {
      if (failedAttempt.funding === "wallet" && failedAttempt.walletReservation) {
        await refundWallet(
          claimedJob.tenantId,
          failedAttempt.walletReservation,
          "Guided scene correction failed before provider dispatch",
        ).catch((refundError) =>
          logger.error({ err: refundError, jobId, sceneId }, "Failed to refund Guided correction wallet"));
      } else if (failedAttempt.funding === "credit") {
        await refundCredits(
          claimedJob.tenantId,
          "image",
          1,
          "Guided scene correction failed before provider dispatch",
        ).catch((refundError) =>
          logger.error({ err: refundError, jobId, sceneId }, "Failed to refund Guided correction credit"));
      }
    }
    await persistAttempt((attempt) => {
      attempt.state = providerStarted ? "outcome_unknown" : "failed";
      attempt.error = providerStarted
        ? `${message} The original preview was kept; provider outcome needs reconciliation before retrying.`
        : message;
      attempt.finishedAt = new Date().toISOString();
    }).catch((persistError) =>
      logger.error({ err: persistError, jobId, sceneId }, "Failed to persist Guided correction failure"));
  }
}

/** Requeue preview-only operations whose in-process callback was lost. */
export async function resumeInterruptedGuidedPreviewRenders(): Promise<number> {
  const rows = await db.select().from(videoGenerationsTable).where(
    eq(videoGenerationsTable.status, "awaiting_review"),
  );
  let resumed = 0;
  for (const row of rows) {
    const operation = row.options?.guidedPreviewRender;
    if (!operation || (operation.state !== "queued" && operation.state !== "running")) continue;
    if (operation.state === "running") {
      await db.transaction(async (tx) => {
        const [fresh] = await tx.select().from(videoGenerationsTable)
          .where(eq(videoGenerationsTable.id, row.id)).for("update").limit(1);
        const current = fresh?.options?.guidedPreviewRender;
        if (
          !fresh?.options ||
          fresh.status !== "awaiting_review" ||
          current?.operationId !== operation.operationId ||
          current.state !== "running"
        ) return;
        await tx.update(videoGenerationsTable).set({
          options: {
            ...fresh.options,
            guidedPreviewRender: {
              ...current,
              state: "failed",
              error:
                "Preview rendering was interrupted by a server restart. Retry the missing previews; uncertain provider work will remain safely blocked.",
              finishedAt: new Date().toISOString(),
            },
          },
          stage: null,
          error:
            "Preview rendering was interrupted by a server restart. Retry the missing previews.",
          updatedAt: new Date(),
        }).where(eq(videoGenerationsTable.id, row.id));
      });
      continue;
    }
    const { enqueueBackgroundJob } = await import("../backgroundJobs");
    if (enqueueBackgroundJob(() => runGuidedPreviewRenderJob(row.id))) resumed += 1;
  }
  return resumed;
}

/** Recover queued correction callbacks; uncertain dispatched calls fail closed. */
export async function resumeInterruptedGuidedSceneCorrections(): Promise<number> {
  const rows = await db.select().from(videoGenerationsTable).where(
    eq(videoGenerationsTable.status, "awaiting_review"),
  );
  let resumed = 0;
  for (const row of rows) {
    for (const scene of row.storyboard?.scenes ?? []) {
      for (const attempt of scene.guidedStory?.corrections?.attempts ?? []) {
        if (
          attempt.state === "queued" ||
          (attempt.state === "provider_succeeded" && attempt.replacementPath)
        ) {
          const { enqueueBackgroundJob } = await import("../backgroundJobs");
          if (enqueueBackgroundJob(() =>
            runGuidedSceneCorrectionJob(row.id, scene.id, attempt.id))) resumed += 1;
        } else if (
          attempt.state === "running" ||
          attempt.state === "provider_started" ||
          (attempt.state === "provider_succeeded" && !attempt.replacementPath)
        ) {
          attempt.state = "outcome_unknown";
          attempt.error =
            "Correction was interrupted. The original preview was kept and the provider outcome must be reconciled before retrying.";
          attempt.finishedAt = new Date().toISOString();
          await setJob(row.id, { storyboard: row.storyboard, stage: null });
        }
      }
    }
  }
  return resumed;
}

/**
 * Recompose a completed Topic Video strictly from tenant-owned checkpoints.
 * This path intentionally has no funding argument and never records usage.
 */
export async function runVideoRepairJob(jobId: number): Promise<void> {
  const claimed = (
    await db
      .update(videoGenerationsTable)
      .set({ status: "processing", stage: "Loading saved repair assets" })
      .where(and(eq(videoGenerationsTable.id, jobId), eq(videoGenerationsTable.status, "queued")))
      .returning()
  )[0];
  if (!claimed) return;
  const startedAt = Date.now();
  const repair = claimed.options?.repair;
  const board = claimed.storyboard;
  try {
    if (!repair || claimed.engine !== "topic_to_video" || !board?.narration) {
      throw new VideoJobInputError(
        "This video no longer has the saved narration and storyboard required for repair.",
      );
    }
    const options = claimed.options!;
    const completeVisuals =
      board.visualsSource === "ai"
        ? board.scenes.every((scene) => Boolean(scene.previewPath))
        : (board.visualsSource === "ai_video" || board.visualsSource === "character") &&
          board.scenes.every(
            (scene) => Boolean(scene.previewPath && scene.providerCheckpoint?.path),
          );
    if (!completeVisuals) {
      throw new VideoJobInputError(
        "One or more saved scene assets are missing. The original video is still available.",
      );
    }
    const latestOptions = structuredClone(options);
    latestOptions.repair!.state = "processing";
    await setJob(jobId, { options: latestOptions });

    const branding = await loadVideoBranding(claimed.tenantId, options.brandKitId ?? null).catch(
      () => null,
    );
    let watermark: Buffer | null = null;
    if (branding?.watermarkPath) {
      watermark = (
        await loadTenantObject(
          branding.watermarkPath,
          claimed.tenantId,
          MAX_SOURCE_IMAGE_BYTES,
          "Saved brand logo",
        )
      ).buffer;
    }
    const music = await resolveMusic(
      claimed,
      options,
      board.narration.totalDurationSec,
      (stage) => void setJob(jobId, { stage }).catch(() => {}),
    );
    const result = await renderTopicStoryboard({
      storyboard: board,
      meterCtx: lipSyncMeterContext(claimed, "repair_character_lip_sync"),
      aspectRatio: options.aspectRatio ?? "9:16",
      lipSyncedSceneIds: new Set(
        (options.studioLipSync?.plan ?? []).map((scene) => scene.sceneId),
      ),
      subtitles: options.subtitles ?? false,
      subtitleLocale:
        options.guidedStory?.locale === "te" ||
        options.guidedStory?.locale === "ta" ||
        options.guidedStory?.locale === "hi"
          ? options.guidedStory.locale
          : undefined,
      captionStyle: options.captionStyle === "dynamic" ? "dynamic" : "classic",
      music,
      accentColor: branding?.accentColor ?? null,
      watermark,
      motionPreset: options.motionPreset ?? null,
      cinematography: options.cinematography ?? null,
      seed: options.seed ?? null,
      modelOptions: resolveModelOptions(options, 5),
      guidedStory: options.guidedStory ?? null,
      load: async (objectPath) =>
        (
          await loadTenantObject(
            objectPath,
            claimed.tenantId,
            MAX_SOURCE_VIDEO_BYTES,
            "Saved repair asset",
          )
        ).buffer,
      onStage: (stage) => void setJob(jobId, { stage }).catch(() => {}),
      // Eligibility requires every paid scene checkpoint, so this callback is
      // a hard guard: local repair must never create provider output.
      onCheckpoint: async () => {
        throw new VideoJobInputError(
          "A saved scene render is incomplete, so this video cannot be repaired without new AI generation.",
        );
      },
    });
    await setJob(jobId, { stage: "Validating repaired video" });
    const finalCueEnd = Math.max(
      0,
      ...board.narration.cues.map((cue) => cue.endSec),
    );
    let { durationSec } = await verifyRepairedVideo(result.buffer, {
      expectedDurationSec: result.durationSec,
      finalNarrationEndSec: finalCueEnd,
    });
    let storyBuffer = result.buffer;
    const repairPromoText = options.guidedStory?.promoOverlays?.textOverlays ?? [];
    if (repairPromoText.length) {
      storyBuffer = await applyPromoTextOverlays(storyBuffer, repairPromoText, {
        width: options.guidedStory!.platform.width,
        height: options.guidedStory!.platform.height,
      });
    }
    let finalBuffer = await appendFrozenBrandOutro(
      storyBuffer, frozenBrandOutro(latestOptions), claimed.tenantId, false,
    );
    if (frozenBrandOutro(latestOptions)?.enabled) {
      durationSec = (await verifyRenderedVideo(finalBuffer, {
        minDurationSec: 0.1, label: "repaired video with branded outro",
      })).durationSec;
    }
    if (await shouldApplyAppWatermark(claimed.tenantId)) {
      finalBuffer = await applyAppWatermarkToVideo(finalBuffer, options.aspectRatio ?? "9:16");
    }
    const videoPath = await uploadToStorage(claimed.tenantId, finalBuffer, "video/mp4");
    let thumbnailPath: string | null = null;
    try {
      thumbnailPath = await uploadToStorage(
        claimed.tenantId,
        await extractPosterFrame(finalBuffer),
        "image/png",
      );
    } catch (error) {
      logger.warn({ err: error, jobId }, "Repair poster frame extraction failed");
    }
    const succeededOptions = structuredClone(latestOptions);
    succeededOptions.repair!.state = "succeeded";
    succeededOptions.renderCheckpoint = {
      stage: "final",
      path: videoPath,
      provider: "ffmpeg",
      model: "local-recomposition",
      durationSec,
      providerEvents: [],
    };
    const repairTerminal = {
      options: succeededOptions,
      videoPath,
      thumbnailPath,
      provider: "ffmpeg",
      model: "local-recomposition",
      durationMs: Date.now() - startedAt,
      spendPaise: 0,
      stage: null,
      error: null,
    };
    if (succeededOptions.billingPolicyVersion === 2) {
      const deliveryJob = { ...claimed, options: succeededOptions } as VideoGeneration;
      const acceptedReservationIds = (succeededOptions.acceptedInputs ?? [])
        .map((item) => item.reservationId).filter((id): id is number => id != null);
      const { chainId, reservationIds } =
        await allVideoBillingChainReservationIds(deliveryJob, acceptedReservationIds);
      await finalizeVideoDeliveryBillingAndSuccess({
        tenantId: claimed.tenantId,
        jobId,
        chainId,
        items: buildVideoDeliveryBillingItems(
          deliveryJob,
          [],
        ),
        reservationIds: [
          ...reservationIds,
        ],
        terminal: repairTerminal,
      });
    } else {
      await setJob(jobId, { ...repairTerminal, status: "succeeded" });
    }
  } catch (error) {
    const [terminal] = await db.select({ status: videoGenerationsTable.status })
      .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).limit(1);
    if (terminal?.status === "succeeded") {
      logger.warn({ err: error, jobId }, "Ignoring post-commit repair finalization error");
      return;
    }
    const failedOptions = structuredClone(
      claimed.options ?? { aspectRatio: "9:16" as const },
    );
    if (failedOptions.repair) failedOptions.repair.state = "failed";
    const message =
      error instanceof Error
        ? error.message
        : "Local repair failed. The original video is still available.";
    await setJob(jobId, {
      status: "failed",
      options: failedOptions,
      durationMs: Date.now() - startedAt,
      stage: null,
      error: message,
      providerRequestId: providerRequestIdFromError(error),
      errorHistory: appendFailureHistory(claimed.errorHistory, failureEntry({
        job: claimed, scope: "job", operation: "local_recomposition",
        error, provider: "ffmpeg", outcome: "stopped",
      })),
    });
  }
}

/**
 * Render an approved storyboard. Takes the row the approve route already
 * claimed (flipping awaiting_review → processing in one conditional UPDATE, so
 * two approvals cannot both start a render) rather than claiming again here.
 *
 * Funding was reserved when the job was first enqueued, so this settles exactly
 * as the straight-through path does.
 */
export async function resumeVideoGenerationJob(job: VideoGeneration): Promise<void> {
  await executeVideoJob(job, job.funding ?? "quota");
}

/**
 * Regenerate one storyboard scene's preview still from its current prompt and
 * return the updated plan. Lives here rather than in the route because the
 * bridge to object storage belongs to the runner, not to topicVideo.
 *
 * Throws VideoGenProviderError when the provider (or the character behind a
 * character scene) fails.
 */
export async function refreshStoryboardScenePreview(
  job: VideoGeneration,
  storyboard: VideoStoryboard,
  scene: VideoStoryboardScene,
): Promise<VideoStoryboard> {
  const priorImages = await loadGuidedContinuityBeforeScene(
    storyboard,
    scene.id,
    job.tenantId,
  );
  const previewPath = await regenerateStoryboardPreview({
    tenantId: job.tenantId,
    storyboard,
    scene,
    aspectRatio: job.options?.aspectRatio ?? "9:16",
    meterCtx: videoMeterContext(job, `storyboard-preview:${scene.id}:regeneration:${storyboard.regenerations}`),
    characterId: job.options?.characterId ?? null,
    selectedOutfitId: job.options?.outfitId ?? null,
    characterSnapshot: job.options?.characterSnapshot,
    imageSelectionPolicy: job.options?.guidedStory?.imageModelSnapshot,
    upload: (bytes, contentType) => uploadToStorage(job.tenantId, bytes, contentType),
    priorImages,
  });
  // Note: does NOT touch the regenerations counter — the preview route spends
  // a re-roll with an atomic conditional UPDATE before calling this, so
  // incrementing here as well would double-count.
  return {
    ...storyboard,
    scenes: storyboard.scenes.map((s) => (s.id === scene.id ? {
      ...s,
      previewPath,
      guidedStory: s.guidedStory
        ? {
            ...s.guidedStory,
            inconsistencyFlags: s.guidedStory.inconsistencyFlags.filter(
              (flag) => flag !== "visual_edited_preview_required",
            ),
          }
        : s.guidedStory,
    } : s)),
  };
}

async function loadGuidedContinuityBeforeScene(
  storyboard: VideoStoryboard,
  sceneId: string,
  tenantId: number,
): Promise<Buffer[]> {
  const target = storyboard.scenes.find((scene) => scene.id === sceneId);
  if (!target?.guidedStory) return [];
  const latestByRole = new Map<string, Buffer>();
  for (const scene of storyboard.scenes) {
    if (scene.id === sceneId) break;
    const accepted =
      scene.guidedStory &&
      scene.previewPath &&
      (!scene.previewCheckpoint ||
        (scene.previewCheckpoint.status === "complete" &&
          scene.previewCheckpoint.targetPath === scene.previewPath));
    if (!accepted) continue;
    const image = (await loadTenantObject(
      scene.previewPath!,
      tenantId,
      MAX_SOURCE_IMAGE_BYTES,
      "Guided Story continuity preview",
    )).buffer;
    rememberGuidedContinuityImage(scene, image, latestByRole);
  }
  return guidedContinuityImages(target, latestByRole);
}

/**
 * Whether the tenant's plan carries the app watermark, subject to the
 * platform-wide "freeWatermark" kill switch (default-ON: a transient
 * flag-read error fails OPEN). Tenant/plan lookup errors fail soft to no
 * watermark — this must never break a render.
 */
async function shouldApplyAppWatermark(tenantId: number): Promise<boolean> {
  try {
    const tenant = (
      await db
        .select({ plan: tenantsTable.plan })
        .from(tenantsTable)
        .where(eq(tenantsTable.id, tenantId))
        .limit(1)
    )[0];
    if (!tenant) return false;
    const plan = await getPlan(tenant.plan);
    if (!plan.watermark) return false;
  } catch (error) {
    logger.warn({ err: error, tenantId }, "Watermark plan lookup failed; skipping watermark");
    return false;
  }
  return await isFeatureEnabled("freeWatermark").catch(() => true);
}

async function extractNativeAudio(video: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "kokao-studio-lipsync-"));
  try {
    await writeFile(join(dir, "base.mp4"), video);
    await runFfmpeg([
      "-y",
      "-i",
      "base.mp4",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "24000",
      "-c:a",
      "pcm_s16le",
      "native.wav",
    ], dir);
    return await readLocalFile(join(dir, "native.wav"));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function usesGuidedProviderSpeechOptions(options: VideoJobOptions | null | undefined): boolean {
  const resolved = options?.resolvedVideoModel;
  return Boolean(
    options?.guidedStoryRenderFlow?.version === 1 &&
    options.guidedStoryRenderFlow.mode === "direct_video" &&
    options.guidedStory?.locale != null &&
    resolved?.generateAudio === true &&
    hasNativeSynchronizedAudio(resolved.provider, resolved.model),
  );
}

async function verifyGuidedProviderSpeech(job: VideoGeneration, video: Buffer): Promise<void> {
  const snapshot = job.options?.guidedStory;
  if (!snapshot?.locale || !usesGuidedProviderSpeechOptions(job.options)) return;
  const expectedDialogue = guidedSpokenText(snapshot.script);
  const expectedPhoneticDialogue = guidedSpokenPhoneticText(snapshot.script);
  if (!expectedDialogue.trim()) return;

  let audio: Buffer;
  try {
    audio = await extractNativeAudio(video);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "";
    if (!/no usable audio|no audio|does not contain any stream|matches no streams|stream.*not found/i.test(detail)) {
      throw new NativeAudioQualityError(
        "native_audio_unverified",
        `The completed video's spoken language could not be verified before delivery. The completed provider work was saved; retry when speech verification is available.`,
      );
    }
    throw new NativeAudioQualityError(
      "native_audio_missing_speech",
      `The video provider returned no usable spoken audio for the approved ${snapshot.locale} dialogue. The completed provider work was saved; start a fresh video attempt.`,
    );
  }
  let transcript;
  try {
    transcript = await transcribeAudio({
      buffer: audio,
      mimeType: "audio/wav",
      filename: `guided-native-audio-${job.id}.wav`,
      detectLanguage: true,
    }, {
      tenantId: job.tenantId,
      refKind: "videoInternalQa",
      refId: String(job.id),
      funding: { tenantId: job.tenantId, rail: "quota", mode: "shadow" },
      operationKey: `video-job:${job.id}:native-audio-asr:auto`,
    });
  } catch {
    throw new NativeAudioQualityError(
      "native_audio_unverified",
      `The completed video's spoken language could not be verified before delivery. The completed provider work was saved; retry when speech verification is available.`,
    );
  }
  let selectedTranscript = transcript;
  let assessment = assessNativeAudioTranscript({
    expectedLocale: snapshot.locale,
    expectedDialogue,
    expectedPhoneticDialogue,
    transcript: transcript.text,
    providerDetectedLanguage: transcript.detectedLanguage,
  });
  let diagnostics = nativeAudioTranscriptDiagnostics({
    expectedDialogue,
    expectedPhoneticDialogue,
    transcript: transcript.text,
    providerDetectedLanguage: transcript.detectedLanguage,
  });
  let transcriptionMode: "automatic" | "locale_hinted" = "automatic";
  if (
    assessment.outcome !== "pass" &&
    assessment.outcome !== "no_speech" &&
    ["te", "ta", "hi"].includes(snapshot.locale)
  ) {
    let hintedTranscript;
    try {
      hintedTranscript = await transcribeAudio({
        buffer: audio,
        mimeType: "audio/wav",
        filename: `guided-native-audio-${job.id}-${snapshot.locale}.wav`,
        detectLanguage: true,
        language: snapshot.locale,
      }, {
        tenantId: job.tenantId,
        refKind: "videoInternalQa",
        refId: String(job.id),
        funding: { tenantId: job.tenantId, rail: "quota", mode: "shadow" },
        operationKey: `video-job:${job.id}:native-audio-asr:hint:${snapshot.locale}`,
      });
    } catch {
      throw new NativeAudioQualityError(
        "native_audio_unverified",
        `The completed video's spoken language could not be verified before delivery. The completed provider work was saved; retry when speech verification is available.`,
      );
    }
    const hintedAssessment = assessNativeAudioTranscript({
      expectedLocale: snapshot.locale,
      expectedDialogue,
      expectedPhoneticDialogue,
      transcript: hintedTranscript.text,
      providerDetectedLanguage: hintedTranscript.detectedLanguage,
    });
    if (hintedAssessment.outcome === "pass") {
      selectedTranscript = hintedTranscript;
      assessment = hintedAssessment;
      diagnostics = nativeAudioTranscriptDiagnostics({
        expectedDialogue,
        expectedPhoneticDialogue,
        transcript: hintedTranscript.text,
        providerDetectedLanguage: hintedTranscript.detectedLanguage,
      });
      transcriptionMode = "locale_hinted";
    }
  }
  const latestOptions = structuredClone(
    (
      await db.select({ options: videoGenerationsTable.options })
        .from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, job.id))
        .limit(1)
    )[0]?.options ?? job.options!,
  );
  latestOptions.guidedNativeAudioQa = {
    version: 1,
    checkedAt: new Date().toISOString(),
    asrProvider: selectedTranscript.provider.slice(0, 120),
    asrModel: selectedTranscript.model.slice(0, 120),
    transcriptionMode,
    expectedLocale: snapshot.locale,
    providerDetectedLocale: diagnostics.providerDetectedLocale,
    transcriptDetectedLocale: diagnostics.transcriptDetectedLocale,
    transcriptWordCount: diagnostics.transcriptWordCount,
    dialogueSimilarity: diagnostics.dialogueSimilarity,
    outcome: assessment.outcome,
  };
  await setJob(job.id, { options: latestOptions });
  if (assessment.outcome === "wrong_language") {
    throw new NativeAudioQualityError(
      "native_audio_wrong_language",
      `The video provider spoke the wrong language (detected ${assessment.detectedLocale}; expected ${snapshot.locale}). The completed provider work was saved; start a fresh video attempt.`,
    );
  }
  if (assessment.outcome === "dialogue_drift") {
    throw new NativeAudioQualityError(
      "native_audio_dialogue_drift",
      `The video provider changed the approved ${snapshot.locale} dialogue. The language was not the problem, but the spoken words did not match the frozen script. The completed provider work was saved; start a fresh video attempt.`,
    );
  }
  if (assessment.outcome === "no_speech") {
    throw new NativeAudioQualityError(
      "native_audio_missing_speech",
      `The video provider returned audio but no speech could be detected for the approved ${snapshot.locale} dialogue. The completed provider work was saved; start a fresh video attempt.`,
    );
  }
}

async function extractStudioLipSyncSegment(
  video: Buffer,
  startSec: number,
  durationSec: number,
): Promise<Buffer> {
  if (startSec <= 0 && !Number.isFinite(durationSec)) return video;
  const dir = await mkdtemp(join(tmpdir(), "kokao-studio-lipsync-segment-"));
  try {
    await writeFile(join(dir, "base.mp4"), video);
    await runFfmpeg([
      "-y", "-ss", Math.max(0, startSec).toFixed(3), "-i", "base.mp4",
      "-t", Math.max(0.1, durationSec).toFixed(3),
      "-map", "0:v:0", "-map", "0:a?", "-c:v", "libx264", "-c:a", "aac",
      "-movflags", "+faststart", "segment.mp4",
    ], dir);
    return await readLocalFile(join(dir, "segment.mp4"));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Automatic Guided Story dialogue finishing. Unlike the optional Studio pass,
 * this uses the frozen role voice and approved still, then the same controlled
 * image-to-video + Sync Lipsync 2 primitives as Character Dialogue.
 */
async function finishGuidedStoryIntrinsicDialogue(
  job: VideoGeneration,
  base: Buffer,
  baseEvents: VideoProviderEvent[],
  onStage: (stage: string) => void,
): Promise<{ buffer: Buffer; events: VideoProviderEvent[] }> {
  const snapshot = job.options?.guidedStoryIntrinsicLipSync;
  if (!snapshot?.scenes.length) return { buffer: base, events: [] };
  const resolved = job.options?.resolvedVideoModel;
  if (
    resolved?.generateAudio === true &&
    hasNativeSynchronizedAudio(resolved.provider, resolved.model)
  ) {
    return { buffer: base, events: [] };
  }
  const board = job.storyboard;
  if (!board || board.mode !== "guided_story" || board.timelineLocked !== true) {
    throw new VideoJobInputError("Automatic Guided Story dialogue requires its locked storyboard.");
  }
  if (snapshot.checkpoint?.state === "complete" && snapshot.checkpoint.outputPath) {
    return {
      buffer: (await loadTenantObject(
        snapshot.checkpoint.outputPath,
        job.tenantId,
        MAX_SOURCE_VIDEO_BYTES,
        "Saved automatic Guided Story dialogue",
      )).buffer,
      events: snapshot.checkpoint.scenes.flatMap((scene) =>
        [scene.animationEvent, scene.lipSyncEvent].filter(
          (event): event is VideoProviderEvent => Boolean(event),
        )
      ),
    };
  }

  const basePath = snapshot.checkpoint?.basePath ??
    await uploadToStorage(job.tenantId, base, "video/mp4");
  let options = structuredClone(job.options!);
  const prior = new Map(
    (snapshot.checkpoint?.scenes ?? []).map((scene) => [scene.sceneId, scene]),
  );
  options.renderCheckpoint = {
    stage: "final",
    path: basePath,
    provider: null,
    model: null,
    durationSec: job.options?.guidedStory?.platform.durationSeconds ?? 0,
    providerEvents: baseEvents,
  };
  options.guidedStoryIntrinsicLipSync = {
    ...snapshot,
    checkpoint: {
      state: "prepared",
      basePath,
      scenes: snapshot.scenes.map((scene) =>
        prior.get(scene.sceneId) ?? { sceneId: scene.sceneId, state: "prepared" }
      ),
    },
  };
  const save = async () => setJob(job.id, { options });
  await save();

  const clips: Buffer[] = [];
  const events: VideoProviderEvent[] = [];
  const finishedSceneDurations = new Map<string, number>();
  let cursor = 0;
  const model = resolveModelOptions(options, 5);
  if (!options.renderedTimeline && Math.abs((await actualClipDuration(base)) - Math.max(...snapshot.scenes.map((scene) => scene.endMs / 1000))) > 0.15) {
    throw new VideoJobInputError("This saved Guided render has no measured scene timeline. Its full footage was retained; finishing cannot safely reuse planned scene boundaries.");
  }
  const replicateDef = getVideoGenProviderDef("replicate");
  const replicateKey = replicateDef ? await resolveVideoGenApiKey(replicateDef) : null;

  for (const planned of snapshot.scenes) {
    const scene = board.scenes.find((candidate) => candidate.id === planned.sceneId);
    const rendered = job.options?.renderedTimeline?.scenes.find((entry) => entry.sceneId === planned.sceneId);
    const startSec = rendered?.startSec ?? planned.startMs / 1000;
    const durationSec = (planned.endMs - planned.startMs) / 1000;
    const endSec = rendered?.endSec ?? startSec + durationSec;
    if (startSec > cursor) {
      clips.push(await extractStudioLipSyncSegment(base, cursor, startSec - cursor));
    }
    const checkpoint = () =>
      options.guidedStoryIntrinsicLipSync!.checkpoint!.scenes.find(
        (item) => item.sceneId === planned.sceneId,
      )!;
    const update = async (
      patch: Partial<ReturnType<typeof checkpoint>>,
    ) => {
      Object.assign(checkpoint(), patch);
      await save();
    };
    if (
      !scene?.guidedStory ||
      scene.guidedStory.inputFingerprint !== planned.inputFingerprint ||
      scene.guidedStory.inconsistencyFlags.length ||
      scene.guidedStory.roleIds.length !== 1 ||
      scene.guidedStory.roleIds[0] !== planned.roleId ||
      !scene.previewPath ||
      scene.previewCheckpoint?.status !== "complete" ||
      scene.previewCheckpoint.targetPath !== scene.previewPath
    ) {
      await update({ state: "skipped", skipReason: "The approved one-face storyboard still is unavailable." });
      clips.push(await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
      cursor = endSec;
      continue;
    }
    const existing = checkpoint();
    if (existing.state === "complete" && existing.outputPath) {
      const savedClip = (await loadTenantObject(
        existing.outputPath, job.tenantId, MAX_SOURCE_VIDEO_BYTES,
        "Saved automatic Guided Story dialogue scene",
      )).buffer;
      clips.push(savedClip);
      finishedSceneDurations.set(planned.sceneId, await actualClipDuration(savedClip));
      if (existing.animationEvent) events.push(existing.animationEvent);
      if (existing.lipSyncEvent) events.push(existing.lipSyncEvent);
      cursor = endSec;
      continue;
    }
    if (existing.state === "skipped") {
      clips.push(await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
      cursor = endSec;
      continue;
    }
    if (
      existing.state === "animation_succeeded" ||
      existing.state === "lipsync_succeeded"
    ) {
      throw new VideoGenProviderError(
        `Automatic Guided Story dialogue scene ${planned.sceneId} has a provider receipt without saved output; provider outcome is unknown.`,
      );
    }

    try {
      onStage(`Voicing Guided Story scene ${planned.sceneId}`);
      const narrationBilling: {
        rawProviderCostPaise: number | null; reservationId: number | null;
        provider: string | null; model: string | null;
      } = { rawProviderCostPaise: null, reservationId: null, provider: null, model: null };
      const narration = existing.audioPath
        ? (await loadTenantObject(
            existing.audioPath, job.tenantId, MAX_NARRATION_BYTES,
            "Saved Guided Story dialogue audio",
          )).buffer
        : await fitGuidedReplayWavToSlot(
            planned.voiceProvider === "stock"
              ? (await synthesizeNarration(
                  [planned.text],
                  resolveNarrationVoice(planned.voiceId, null),
                  { meterContext: {
                    tenantId: job.tenantId,
                    refKind: "videoJob",
                    refId: String(job.id),
                    funding: videoMeterContext(job, "guided-native-fallback-tts").funding,
                    operationKey: `video-job:${job.id}:guided-native-fallback-tts:${snapshot.scenes.indexOf(planned)}`,
                  } },
                )).wav
              : await speakLocalizedBrandVoiceCue({
                  tenantId: job.tenantId,
                  jobId: job.id,
                  cueIndex: snapshot.scenes.indexOf(planned),
                  operationStage: "guided-intrinsic-brand",
                  funding: videoMeterContext(
                    job,
                    `guided-intrinsic-brand:${snapshot.scenes.indexOf(planned)}`,
                  ).funding,
                  voice: {
                    provider: planned.voiceProvider,
                    voiceId: planned.providerVoiceId!,
                  },
                  text: planned.text,
                  modelId: "eleven_v3",
                  languageCode: snapshot.locale,
                  onReceipt: (value) => { Object.assign(narrationBilling, value); },
                }),
            Math.round(durationSec * 1000),
          );
      if (!existing.audioPath) {
        const audioPath = await uploadToStorage(job.tenantId, narration, "audio/wav");
        await update({
          audioPath,
          narrationReceipt: {
            stableIdentity: `guided-intrinsic-narration:${job.id}:${planned.sceneId}`,
            cueIdentity: planned.sceneId,
            rawProviderCostPaise: narrationBilling.rawProviderCostPaise,
            provider: narrationBilling.provider ?? "stock",
            model: narrationBilling.model ?? "stock",
            reservationId: narrationBilling.reservationId,
            artifactPath: audioPath,
            artifactHash: createHash("sha256").update(narration).digest("hex"),
            unmetered: false,
          },
        });
      }
      const approved = await loadTenantObject(
        scene.previewPath, job.tenantId, MAX_SOURCE_IMAGE_BYTES,
        "Approved Guided Story still",
      );
      if (!ALLOWED_IMAGE_TYPES.has(approved.mimeType)) {
        throw new VideoJobInputError("Approved Guided Story still is not a supported image.");
      }
      const permitted = options.resolvedVideoModel?.permittedDurationSec ?? [model.durationSec];
      const animationDurationSec = [...permitted]
        .filter((value) => value >= durationSec)
        .sort((a, b) => a - b)[0];
      if (!animationDurationSec) {
        throw new VideoJobInputError(`No funded animation duration covers scene ${planned.sceneId}.`);
      }
      let plate: Buffer;
      let animationEvent = existing.animationEvent;
      if (existing.platePath) {
        if (!animationEvent) {
          throw new VideoGenProviderError(
            `Automatic Guided Story dialogue scene ${planned.sceneId} has a saved plate without its provider receipt.`,
          );
        }
        plate = (await loadTenantObject(
          existing.platePath, job.tenantId, MAX_SOURCE_VIDEO_BYTES,
          "Saved Guided Story dialogue plate",
        )).buffer;
      } else {
        onStage(`Animating Guided Story scene ${planned.sceneId}`);
        const animated = await generateVideo({
          mode: "image",
          prompt: [
            "Animate this exact approved composition without reframing or replacement.",
            `Only ${planned.characterName} (${planned.roleId}) is visible and speaking.`,
            `Match the approved identity exactly: ${planned.characterDescription}.`,
            `Keep the approved outfit unchanged: ${planned.outfitDescription}.`,
            "One person, one face, fully visible mouth. Stable backdrop, camera, lighting and body position. No text or subtitles.",
          ].join(" "),
          aspectRatio: options.aspectRatio ?? "9:16",
          image: { buffer: approved.buffer, mimeType: approved.mimeType },
          ...model,
          durationSec: animationDurationSec,
          // A selected model must not re-enable provider-native audio after
          // this silent approved-still plate contract was chosen.
          generateAudio: false,
          operationKey: `guided_intrinsic_animation:${planned.sceneId}`,
          meterCtx: videoMeterContext(job, `guided_intrinsic_animation:${planned.sceneId}`),
        });
        animationEvent = {
          eventId: videoProviderEventId(job, `guided_intrinsic_animation:${planned.sceneId}`),
          provider: animated.provider,
          model: animated.model,
          durationSec: animationDurationSec,
          requestBytes: approved.buffer.length,
          label: `guided_intrinsic_animation:${planned.sceneId}`,
          criteria: videoPriceCriteria({
            resolution: model.resolution,
            quality: model.quality,
            generateAudio: false,
          }),
          costPaise: await computeVideoCostPaise({
            provider: animated.provider,
            model: animated.model,
            durationSec: animationDurationSec,
            variantCriteria: videoPriceCriteria({
              resolution: model.resolution,
              quality: model.quality,
              generateAudio: false,
            }),
            providerReportedActualUsd: animated.providerReportedActualUsd,
            videoTokens: animated.videoTokens,
          }).catch(() => null),
          ...(animated.providerReportedActualUsd !== undefined
            ? { providerReportedActualUsd: animated.providerReportedActualUsd } : {}),
          ...(animated.videoTokens !== undefined ? { videoTokens: animated.videoTokens } : {}),
        };
        await update({ state: "animation_succeeded", animationEvent });
        await verifyRenderedVideo(animated.buffer, {
          minDurationSec: 0.1,
          label: "Guided Story intrinsic animation",
        });
        plate = animated.buffer;
        await update({
          state: "animation_complete",
          platePath: await uploadToStorage(job.tenantId, plate, "video/mp4"),
        });
      }
      onStage(`Syncing Guided Story scene ${planned.sceneId}`);
      const synced = await generateLipSyncWithReplicate({
        source: {
          buffer: await loopVideoPlateToDuration(plate, durationSec),
          mimeType: "video/mp4",
        },
        audio: { buffer: narration, mimeType: "audio/wav" },
        def: SYNC_LIPSYNC_2,
        durationSec,
        meterCtx: lipSyncMeterContext(job, `guided_intrinsic_lipsync:${planned.sceneId}`),
      }, replicateKey);
      const lipSyncEvent: VideoProviderEvent = {
        eventId: videoProviderEventId(job, `guided_intrinsic_lipsync:${planned.sceneId}`),
        provider: synced.provider,
        model: synced.model,
        durationSec,
        requestBytes: narration.length,
        label: `guided_intrinsic_lipsync:${planned.sceneId}`,
        criteria: videoPriceCriteria({ hasReferenceVideo: true }),
        costPaise: planned.estimatedLipSyncPaise,
      };
      await update({ state: "lipsync_succeeded", animationEvent, lipSyncEvent });
      await verifyRenderedVideo(synced.buffer, {
        minDurationSec: 0.1,
        label: "Guided Story intrinsic lip-sync",
      });
      const output = await trimCharacterDialogueClipStrict(
        await normalizeVideo(
          await preserveLipSyncTail(await preserveLipSyncTail(synced.buffer, plate), await extractStudioLipSyncSegment(base, startSec, endSec - startSec)),
          options.aspectRatio ?? "9:16",
        ),
        durationSec,
        narration,
      );
      // The base soundtrack contains mixed dialogue and has no guaranteed
      // music-only stem. Preserve the exact WAV submitted to Sync Lipsync 2
      // rather than muxing potentially different speech back over its mouth.
      const outputPath = await uploadToStorage(job.tenantId, output, "video/mp4");
      await update({ state: "complete", outputPath, animationEvent, lipSyncEvent });
      clips.push(output);
      finishedSceneDurations.set(planned.sceneId, await actualClipDuration(output));
      events.push(animationEvent!, lipSyncEvent);
    } catch (error) {
      const current = checkpoint();
      if (
        current.state === "animation_succeeded" ||
        current.state === "lipsync_succeeded"
      ) throw error;
      logger.warn(
        { err: error, jobId: job.id, sceneId: planned.sceneId },
        "automatic Guided Story dialogue failed without receipt; retaining base scene",
      );
      await update({
        state: "skipped",
        skipReason: error instanceof Error ? error.message.slice(0, 300) : "Dialogue finishing failed.",
      });
      clips.push(await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
    }
    cursor = endSec;
  }
  const totalSec = await actualClipDuration(base);
  if (cursor < totalSec) {
    clips.push(await extractStudioLipSyncSegment(base, cursor, totalSec - cursor));
  }
  const output = clips.length === 1 ? clips[0]! : await concatClips(clips);
  if (options.renderedTimeline) {
    options.renderedTimeline = measuredSceneTimeline(
      options.renderedTimeline.scenes.map((scene) => scene.sceneId),
      options.renderedTimeline.scenes.map((scene) => finishedSceneDurations.get(scene.sceneId) ?? scene.endSec - scene.startSec),
    );
    job.options = { ...job.options!, renderedTimeline: options.renderedTimeline };
  }
  const outputPath = await uploadToStorage(job.tenantId, output, "video/mp4");
  options.guidedStoryIntrinsicLipSync!.checkpoint = {
    ...options.guidedStoryIntrinsicLipSync!.checkpoint!,
    state: "complete",
    outputPath,
  };
  await save();
  return {
    buffer: output,
    events: options.guidedStoryIntrinsicLipSync!.checkpoint!.scenes.flatMap(
      (scene) => [scene.animationEvent, scene.lipSyncEvent].filter(
        (event): event is VideoProviderEvent => Boolean(event),
      ),
    ),
  };
}

/**
 * Shared post-render finishing pass. Its input audio is extracted from the
 * completed base render, so approved narration/dialogue timing remains the
 * only timing authority. Dedicated lip-sync engines never enter this stage.
 */
async function finishWithStudioLipSync(
  job: VideoGeneration,
  base: Buffer,
  baseEvents: VideoProviderEvent[],
  onStage: (stage: string) => void,
): Promise<{
  buffer: Buffer;
  events: VideoProviderEvent[];
  outputPath: string | null;
}> {
  const snapshot = job.options?.studioLipSync;
  if (!snapshot) return { buffer: base, events: [], outputPath: null };
  if (job.engine === "lip_sync" || job.engine === "dialogue_lip_sync") {
    throw new VideoJobInputError("A dedicated lip-sync job cannot run the optional finishing pass.");
  }
  if (snapshot.checkpoint?.state === "complete" && snapshot.checkpoint.outputPath) {
    return {
      buffer: (
        await loadTenantObject(
          snapshot.checkpoint.outputPath,
          job.tenantId,
          MAX_SOURCE_VIDEO_BYTES,
          "Saved optional lip-sync output",
        )
      ).buffer,
      events: snapshot.checkpoint.scenes?.flatMap((scene) => scene.event ? [scene.event] : []) ??
        (snapshot.checkpoint.event ? [snapshot.checkpoint.event] : []),
      outputPath: snapshot.checkpoint.outputPath,
    };
  }
  // Retain the completed base before the optional provider starts. A finishing
  // failure can therefore be recovered or surfaced without regenerating scenes.
  const basePath = await uploadToStorage(job.tenantId, base, "video/mp4");
  const latest = (
    await db.select({ options: videoGenerationsTable.options })
      .from(videoGenerationsTable)
      .where(eq(videoGenerationsTable.id, job.id))
      .limit(1)
  )[0];
  const preparedOptions = structuredClone(latest?.options ?? job.options!);
  preparedOptions.renderCheckpoint = {
    stage: "final",
    path: basePath,
    provider: null,
    model: null,
    durationSec: snapshot.plan.reduce((sum, scene) => sum + scene.durationSec, 0),
    providerEvents: baseEvents,
  };
  const sceneCheckpoints = new Map(
    (snapshot.checkpoint?.scenes ?? []).map((scene) => [scene.sceneId, scene]),
  );
  preparedOptions.studioLipSync = {
    ...snapshot,
    checkpoint: { state: "prepared", scenes: snapshot.plan.map((scene) =>
      sceneCheckpoints.get(scene.sceneId) ?? { sceneId: scene.sceneId, state: "prepared" },
    ) },
  };
  await setJob(job.id, { options: preparedOptions });

  if (job.storyboard && !preparedOptions.renderedTimeline &&
      Math.abs((await actualClipDuration(base)) - job.storyboard.scenes.reduce((sum, scene) => sum + scene.durationSec, 0)) > 0.15) {
    throw new VideoJobInputError("This saved render has no measured scene timeline. Full footage is retained, but optional lip-sync cannot safely use old planned boundaries.");
  }

  const clips: Buffer[] = [];
  let cursor = 0;
  let latestOptions = preparedOptions;
  const finishedSceneDurations = new Map<string, number>();
  for (const scene of snapshot.plan) {
    const existing = latestOptions.studioLipSync?.checkpoint?.scenes?.find(
      (item) => item.sceneId === scene.sceneId,
    );
    const rendered = job.options?.renderedTimeline?.scenes.find((entry) => entry.sceneId === scene.sceneId);
    const startSec = rendered?.startSec ?? scene.startSec ?? cursor;
    const endSec = rendered?.endSec ?? scene.endSec ?? startSec + scene.durationSec;
    if (startSec > cursor) clips.push(await extractStudioLipSyncSegment(base, cursor, startSec - cursor));
    if (existing?.state === "complete" && existing.outputPath) {
      const savedScene = (await loadTenantObject(existing.outputPath, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Saved optional lip-sync scene")).buffer;
      const completeScene = await preserveLipSyncTail(savedScene, await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
      clips.push(completeScene);
      finishedSceneDurations.set(scene.sceneId, await actualClipDuration(completeScene));
    } else {
      if (existing?.state === "provider_succeeded") {
        throw new VideoGenProviderError(`Optional lip-sync scene ${scene.sceneId} succeeded but its output was not retained; it will not be charged twice.`);
      }
      // A kill switch is intentionally checked immediately before each paid
      // dispatch, not only when the job was accepted.
      if (!(await isFeatureEnabled("studioLipSync"))) {
        throw new VideoJobInputError("Optional Studio lip-sync was turned off before provider dispatch.");
      }
      onStage(`Syncing eligible scene ${scene.sceneId} for video #${job.id}`);
      const replicateDef = getVideoGenProviderDef("replicate");
      const apiKey = replicateDef ? await resolveVideoGenApiKey(replicateDef) : null;
      let source: Buffer | null = null;
      let audioBytes = 0;
      let result: Awaited<ReturnType<typeof generateLipSyncWithReplicate>>;
      try {
        // The optional-scene boundary includes its local ffmpeg preparation.
        // A bad span or missing audio stream must preserve the finished base
        // video just like a provider refusal does.
        source = await extractStudioLipSyncSegment(
          base,
          startSec,
          Math.min(scene.durationSec, endSec - startSec),
        );
        const audio = await extractNativeAudio(source);
        audioBytes = audio.byteLength;
        result = await generateLipSyncWithReplicate({
          source: { buffer: source, mimeType: "video/mp4" },
          audio: { buffer: audio, mimeType: "audio/wav" },
          def: LATENT_SYNC,
          durationSec: scene.durationSec,
          meterCtx: lipSyncMeterContext(job, `studio_lip_sync:${scene.sceneId}`),
        }, apiKey);
      } catch (err) {
        const concurrentOptions = (
          await db.select({ options: videoGenerationsTable.options })
            .from(videoGenerationsTable)
            .where(eq(videoGenerationsTable.id, job.id))
            .limit(1)
        )[0]?.options;
        const concurrentCheckpoint =
          concurrentOptions?.studioLipSync?.checkpoint?.state === "complete" &&
          concurrentOptions.studioLipSync.checkpoint.outputPath
            ? concurrentOptions.studioLipSync.checkpoint
            : null;
        if (concurrentCheckpoint) {
          logger.warn(
            { jobId: job.id, sceneId: scene.sceneId },
            "Adopting Studio lip-sync output completed by a newer worker",
          );
          return {
            buffer: (
              await loadTenantObject(
                concurrentCheckpoint.outputPath!,
                job.tenantId,
                MAX_SOURCE_VIDEO_BYTES,
                "Concurrently completed optional lip-sync output",
              )
            ).buffer,
            events:
              concurrentCheckpoint.scenes?.flatMap((item) =>
                item.event ? [item.event] : []
              ) ??
              (concurrentCheckpoint.event ? [concurrentCheckpoint.event] : []),
            outputPath: concurrentCheckpoint.outputPath!,
          };
        }
        // This is optional finishing work over a completed base render. A
        // provider refusal costs this scene its sync, not the whole video.
        // Receipt-bearing provider_succeeded checkpoints still fail above.
        logger.warn(
          { err, jobId: job.id, sceneId: scene.sceneId },
          "optional lip-sync scene refused; shipping that scene unsynced",
        );
        const skipped = latestOptions.studioLipSync!.checkpoint!.scenes!.map((item) =>
          item.sceneId === scene.sceneId
            ? {
                ...item,
                state: "skipped" as const,
                skipReason:
                  err instanceof Error
                    ? err.message.slice(0, 300)
                    : "the provider refused this scene",
              }
            : item,
        );
        latestOptions = structuredClone(latestOptions);
        latestOptions.studioLipSync = {
          ...snapshot,
          checkpoint: { state: "prepared", scenes: skipped },
        };
        await setJob(job.id, { options: latestOptions });
        // If segment extraction succeeded, retain that exact unsynced span and
        // advance normally. If it failed, leave the cursor in place so the next
        // gap fill (or trailing fill) copies the original span from the base.
        if (source) {
          clips.push(await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
          cursor = endSec;
        }
        continue;
      }
      // Persist the durable provider receipt before *any* fallible work on the
      // returned bytes. A QA/upload crash is therefore a hard no-redispatch
      // barrier for this exact scene.
      const receiptEvent: VideoProviderEvent = {
        eventId: videoProviderEventId(job, `studio_lip_sync:${scene.sceneId}`), provider: snapshot.provider, model: snapshot.model,
        durationSec: scene.durationSec,
        requestBytes: source!.byteLength + audioBytes, label: `studio_lip_sync:${scene.sceneId}`,
        criteria: videoPriceCriteria({ hasReferenceVideo: true }),
        costPaise: scene.estimatedPricePaise,
      };
      const providerScenes = latestOptions.studioLipSync!.checkpoint!.scenes!.map((item) => item.sceneId === scene.sceneId ? { ...item, state: "provider_succeeded" as const, event: receiptEvent } : item);
      latestOptions = structuredClone(latestOptions);
      latestOptions.studioLipSync = { ...snapshot, checkpoint: { state: "prepared", scenes: providerScenes } };
      await setJob(job.id, { options: latestOptions });
      const durationSec = (await verifyRenderedVideo(result.buffer, { minDurationSec: 0.1, label: "optional Studio lip-sync output" })).durationSec;
      const event: VideoProviderEvent = {
        ...receiptEvent,
        durationSec,
        // Catalog price is immutable for this job: an admin price edit after
        // enqueue cannot change this acknowledged provider receipt.
        costPaise: scene.estimatedPricePaise,
      };
      const fullScene = await preserveLipSyncTail(result.buffer, await extractStudioLipSyncSegment(base, startSec, endSec - startSec));
      const outputPath = await uploadToStorage(job.tenantId, fullScene, "video/mp4");
      latestOptions.studioLipSync!.checkpoint!.scenes = providerScenes.map((item) => item.sceneId === scene.sceneId ? { ...item, state: "complete" as const, outputPath, event } : item);
      await setJob(job.id, { options: latestOptions });
      clips.push(fullScene);
      finishedSceneDurations.set(scene.sceneId, await actualClipDuration(fullScene));
    }
    cursor = endSec;
  }
  // Guided plans can intentionally skip ambiguous scenes; keep those base
  // intervals byte-for-byte out of the provider path.
  const baseDurationSec = await actualClipDuration(base);
  if (cursor < baseDurationSec) {
    clips.push(await extractStudioLipSyncSegment(base, cursor, baseDurationSec - cursor));
  }
  const output = clips.length === 1 ? clips[0]! : await concatClips(clips);
  const events = latestOptions.studioLipSync!.checkpoint!.scenes!.flatMap((scene) => scene.event ? [scene.event] : []);
  if (latestOptions.renderedTimeline) {
    latestOptions.renderedTimeline = measuredSceneTimeline(
      latestOptions.renderedTimeline.scenes.map((scene) => scene.sceneId),
      latestOptions.renderedTimeline.scenes.map((scene) => finishedSceneDurations.get(scene.sceneId) ?? scene.endSec - scene.startSec),
    );
  }
  const outputPath = await uploadToStorage(job.tenantId, output, "video/mp4");
  latestOptions.studioLipSync = { ...snapshot, checkpoint: { state: "complete", outputPath, event: events[events.length - 1], scenes: latestOptions.studioLipSync!.checkpoint!.scenes } };
  await setJob(job.id, { options: latestOptions });
  return { buffer: output, events, outputPath };
}

async function executeVideoJob(
  job: VideoGeneration,
  funding: "quota" | "credit" | "wallet" | "credits",
): Promise<void> {
  const jobId = job.id;
  const startedAt = Date.now();
  let completedProviderEvents: VideoProviderEvent[] = [];
  // Identifies a finishing output completed by this worker. If the database
  // later contains a different completed output while this worker is failing,
  // a newer recovery worker won the race and this stale worker must not
  // overwrite that progress with a terminal failure.
  let completedStudioLipSyncOutputPath: string | null = null;

  // Live progress: fire-and-forget stage writes; clients poll them. A stage
  // write must never fail (or slow down) the actual pipeline.
  const onStage = (stage: string): void => {
    void setJob(jobId, { stage }).catch(() => {});
  };

  try {
    const guidedSnapshot = job.options?.guidedStory;
    if (job.options?.freeStockVideo &&
      (job.options.meterFunding?.rail !== "credits" || job.options.meterFunding?.mode !== "enforce")) {
      throw new VideoJobInputError("Stock video scripts and narration require a credit-funded job.");
    }
    if (await isFreeVideoTenant(job.tenantId) &&
      (!job.options?.freeStockVideo || !isStockOnlyVideo(job.engine, job.options))) {
      throw new FreeVideoPolicyError();
    }
    const verificationOnly = isNativeAudioVerificationOnlyRecovery(job.options);
    // Final checkpoints already contain the approved ending. Otherwise verify
    // the upload before spending on any remaining story scenes.
    if (job.options?.guidedBrandEnding && job.options.renderCheckpoint?.stage !== "final") {
      await verifyFrozenBrandOutro(frozenBrandOutro(job.options), job.tenantId);
    }
    await validateNativeAudioRecoveryInputs(job);
    if (guidedSnapshot && !verificationOnly) {
      if (job.options?.guidedFootageReuse) {
        validateGuidedFootageReuse(job.options.guidedFootageReuse, guidedSnapshot.script.scenes.map(scene => scene.id));
      }
      const referencePreflightError = guidedStoryboardReferenceError(
        job.options ?? {},
        job.storyboard,
      );
      if (referencePreflightError) {
        throw new VideoJobInputError(referencePreflightError);
      }
      const approvedBackdrops = guidedStoryBackdropsAreApproved(guidedSnapshot);
      const expectedBoard = approvedBackdrops
        ? guidedStoryStoryboard(guidedSnapshot)
        : null;
      if (
        !approvedBackdrops ||
        (job.storyboard != null && (
          !expectedBoard ||
          expectedBoard.scenes.length !== job.storyboard.scenes.length ||
          expectedBoard.scenes.some((scene, index) =>
            !guidedStorySceneImmutableInputsMatch(job.storyboard!.scenes[index], scene))
        ))
      ) {
        throw new VideoJobInputError(
          "Guided Story execution is blocked: review and approve the shared backdrop reference, then start again.",
        );
      }
    }
    if (
      !verificationOnly &&
      guidedSnapshot &&
      !guidedCastApprovalsMatch({
        draftRevision: guidedSnapshot.draftRevision,
        cast: guidedSnapshot.cast,
        approvals: guidedSnapshot.castApprovals,
      })
    ) {
      throw new VideoJobInputError(GUIDED_CAST_APPROVAL_REQUIRED_MESSAGE);
    }
    if (guidedSnapshot && !verificationOnly) {
      await verifyGuidedBackdropBytesBeforeRender(guidedSnapshot, job.tenantId);
    }
    // The long-standing Video Studio master switch overrides every engine,
    // including lip sync. Re-check it here so a queued or paused job cannot
    // outlive an admin shutdown and spend after the whole studio is disabled.
    if (
      !verificationOnly &&
      !(await isFeatureEnabled("videoGen").catch(() => true))
    ) {
      throw new VideoJobInputError("Video Studio is currently turned off.");
    }
    // Re-check at execution time so jobs queued just before an admin flips a
    // mode off fail through the normal terminal/refund path without rendering.
    // Flag-read failures deliberately fail open, matching all kill switches.
    const modeFeature = videoModeFeature(job.engine);
    if (
      modeFeature &&
      !verificationOnly &&
      !(await isFeatureEnabled(modeFeature).catch(() => true))
    ) {
      throw new VideoJobInputError(VIDEO_MODE_DISABLED_MESSAGES[modeFeature]);
    }
    // This is intentionally before produceVideo: an optional snapshot carries
    // an extra paid operation, so its own emergency switch must prevent even
    // base provider work from beginning after it is disabled.
    if (
      job.options?.studioLipSync &&
      !(await isFeatureEnabled("studioLipSync").catch(() => true))
    ) {
      throw new VideoJobInputError("Optional Studio lip-sync is currently turned off.");
    }
    await verifyFrozenCharacterSnapshotProvenance(job);
    const savedRender =
      job.options?.renderCheckpoint ??
      job.options?.recovery?.rendered;
    const savedFinal = Boolean(savedRender && "stage" in savedRender && savedRender.stage === "final");
    const produced: ProduceResult = savedRender?.path && (!("stage" in savedRender) || savedRender.stage !== "provider_raw")
      ? {
          buffer: (
            await loadTenantObject(
              savedRender.path,
              job.tenantId,
              MAX_SOURCE_VIDEO_BYTES,
              "Saved completed render",
            )
          ).buffer,
          provider: savedRender.provider,
          model: savedRender.model,
          providerEvents: [],
          qa: { minDurationSec: 0.5, label: "saved completed render" },
        }
      : await withVideoProviderTaskStore(
          providerTaskStoreForJob(job.id),
          () => produceVideo(job, onStage),
        );
    completedProviderEvents =
      ("providerEvents" in produced ? produced.providerEvents : undefined) ?? [];
    // Music/raw-provider checkpoints can be written by a nested stage after
    // this worker claimed its snapshot. Include them once for settlement and
    // usage; event ids make a resumed chain idempotent.
    const currentCheckpointRow = (
      await db.select({
        options: videoGenerationsTable.options,
        storyboard: videoGenerationsTable.storyboard,
        errorHistory: videoGenerationsTable.errorHistory,
        stage: videoGenerationsTable.stage,
      })
        .from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId))
        .limit(1)
    )[0];
    const currentCheckpointEvents = [
      ...durableCheckpointEvents(currentCheckpointRow?.options),
      ...(job.options?.guidedStoryDialogueReplay
        ? []
        : currentCheckpointRow?.storyboard?.scenes.flatMap((scene) =>
          [
            ...(scene.providerCheckpoint?.event ? [scene.providerCheckpoint.event] : []),
            ...previewCheckpointEvents(scene.previewCheckpoint),
          ],
        ) ?? []),
    ];
    completedProviderEvents = mergeLiveAndCheckpointProviderEvents(
      completedProviderEvents,
      currentCheckpointEvents,
    );

    // The storyboard pause. Nothing is metered and nothing is refunded: the
    // reservation stays reserved against the render the user is about to
    // approve, and the sweep gives it back if they never do.
    if (produced.paused) {
      await setJob(jobId, {
        status: "awaiting_review",
        storyboard: produced.storyboard,
        storyboardExpiresAt: new Date(Date.now() + STORYBOARD_TTL_MS),
        durationMs: Date.now() - startedAt,
        error: produced.fundingError ?? null,
        stage: null,
      });
      return;
    }
    let { buffer } = produced;
    if (produced.renderedTimeline) {
      const latest = (await db.select({ options: videoGenerationsTable.options }).from(videoGenerationsTable).where(eq(videoGenerationsTable.id, job.id)).limit(1))[0];
      job.options = { aspectRatio: "9:16", ...(latest?.options ?? job.options), renderedTimeline: produced.renderedTimeline };
      await setJob(job.id, { options: job.options });
    }
    const { provider, model, qa, localizedResult } = produced;

    // Quality gate: never deliver (or charge for) a broken render. A failure
    // here throws VideoGenProviderError and lands in the refund path below.
    onStage("Running quality checks");
    let { durationSec: clipDurationSec } = await verifyRenderedVideo(buffer, qa);
    // Engines that return one provider render rather than a scene event list
    // still need a durable event before any downstream storage/DB operation.
    // Otherwise an upload failure could refund work the provider completed.
    if (
      !savedRender &&
      videoJobUnits(job.engine, job.options) > 0 &&
      completedProviderEvents.length === 0 &&
      provider &&
      provider !== "uploaded" &&
      model &&
      !isKnownFreeStockTopicRender(
        job.engine,
        job.options?.visualsSource,
        provider,
      )
    ) {
      completedProviderEvents = [{
        eventId: videoProviderEventId(job, "render"),
        provider,
        model,
        durationSec: clipDurationSec,
        requestBytes: job.prompt ? Buffer.byteLength(job.prompt) : 0,
        label: "render",
        criteria: jobVideoPriceCriteria(
          job,
          job.engine === "lip_sync" || job.engine === "dialogue_lip_sync",
        ),
        costPaise: await computeVideoCostPaise({
          provider,
          model,
          durationSec: clipDurationSec,
          variantCriteria: jobVideoPriceCriteria(
            job,
            job.engine === "lip_sync" || job.engine === "dialogue_lip_sync",
          ),
        }).catch(() => null),
      }];
    }
    if (!savedFinal && job.options?.guidedStoryIntrinsicLipSync) {
      const finished = await withVideoProviderTaskStore(
        providerTaskStoreForJob(job.id),
        () => finishGuidedStoryIntrinsicDialogue(
          job,
          buffer,
          completedProviderEvents,
          onStage,
        ),
      );
      buffer = finished.buffer;
      completedProviderEvents = [...completedProviderEvents, ...finished.events];
      clipDurationSec = (
        await verifyRenderedVideo(buffer, {
          ...qa,
          expectedDurationSec: await actualClipDuration(buffer),
          label: "automatic Guided Story dialogue output",
        })
      ).durationSec;
    }
    if (!savedFinal && job.options?.studioLipSync) {
      const finished = await finishWithStudioLipSync(
        job,
        buffer,
        completedProviderEvents,
        onStage,
      );
      buffer = finished.buffer;
      completedStudioLipSyncOutputPath = finished.outputPath;
      if (finished.events.length > 0) {
        completedProviderEvents = [...completedProviderEvents, ...finished.events];
      }
      clipDurationSec = (
        await verifyRenderedVideo(buffer, {
          ...qa,
          expectedDurationSec: await actualClipDuration(buffer),
          label: "optional Studio lip-sync output",
        })
      ).durationSec;
    }

    if (!savedFinal && usesGuidedProviderSpeechOptions(job.options)) {
      onStage("Checking spoken language");
      await verifyGuidedProviderSpeech(job, buffer);
    }

    // Story uploads (footage inserts, music, voiceover, sound effects) are
    // mixed locally after every speech/lip-sync gate, so QA keeps judging the
    // provider's own audio. A final checkpoint already contains them.
    let guidedUploadsMixed = false;
    if (!savedFinal && job.options?.guidedStory?.references?.items.length) {
      const plan = planGuidedFinishing(
        job.options.guidedStory,
        clipDurationSec,
        job.options.renderedTimeline,
      );
      if (plan) {
        onStage("Adding your uploaded footage and audio");
        buffer = await applyGuidedFinishing({
          buffer,
          plan,
          load: async (path) =>
            (await loadTenantObject(path, job.tenantId, MAX_SOURCE_VIDEO_BYTES, "Story upload")).buffer,
        });
        clipDurationSec = (
          await verifyRenderedVideo(buffer, {
            ...qa,
            expectedDurationSec: await actualClipDuration(buffer),
            label: "video with your uploads",
          })
        ).durationSec;
        guidedUploadsMixed = true;
      }
    }

    // Shop-promo on-screen text (hook, offer, shop name) is local finishing
    // on the story itself: after uploads are mixed, before any branded outro,
    // so the outro stays clean. Fail-soft inside — never fails a paid render.
    const promoText = job.options?.guidedStory?.promoOverlays?.textOverlays ?? [];
    if (!savedFinal && promoText.length) {
      onStage("Adding your on-screen text");
      const platform = job.options!.guidedStory!.platform;
      buffer = await applyPromoTextOverlays(buffer, promoText, {
        width: platform.width,
        height: platform.height,
      });
    }

    // Speech QA and billable provider durations refer to the original render.
    // The outro is local finishing, after every speech/lip-sync gate and before
    // watermark, upload, and poster extraction. A final checkpoint is already
    // finished, so a retry may never append it a second time.
    if (!savedFinal && job.options?.directedVideo) {
      const { finishDirectedVideo } = await import("./directedVideo");
      await setJob(job.id, { stage: "Applying your brand assets" });
      buffer = await finishDirectedVideo(buffer, job.options.directedVideo, job.tenantId);
    }
    buffer = await appendFrozenBrandOutro(buffer, frozenBrandOutro(job.options), job.tenantId, savedFinal);
    if (!savedFinal && frozenBrandOutro(job.options)?.enabled) {
      clipDurationSec = (await verifyRenderedVideo(buffer, {
        minDurationSec: 0.1,
        label: "video with branded outro",
      })).durationSec;
    }

    // Plans with the watermark switch ON get a "Made with KOKAO.in" pill in
    // the corner, subject to the platform-wide kill switch. Every step fails
    // SOFT to the unwatermarked video — this must never fail a paid render.
    if (!savedFinal && await shouldApplyAppWatermark(job.tenantId)) {
      const aspect = job.options?.aspectRatio ?? "9:16";
      buffer = await applyAppWatermarkToVideo(buffer, aspect);
    }

    onStage("Saving to your library");
    let videoPath = savedFinal
      ? savedRender!.path
      : frozenBrandOutro(job.options)?.enabled || guidedUploadsMixed
        ? null
        : (completedStudioLipSyncOutputPath ?? savedRender?.path ?? null);
    if (!videoPath) {
      videoPath = await uploadToStorage(job.tenantId, buffer, "video/mp4");
      const latest = (
        await db
          .select({ options: videoGenerationsTable.options })
          .from(videoGenerationsTable)
          .where(eq(videoGenerationsTable.id, jobId))
          .limit(1)
      )[0];
      const checkpointOptions = structuredClone(
        latest?.options ?? job.options ?? { aspectRatio: "9:16" as const },
      );
      checkpointOptions.renderCheckpoint = {
        stage: "final",
        path: videoPath,
        provider,
        model,
        durationSec: clipDurationSec,
        providerEvents: completedProviderEvents,
      };
      // Persist the completed bytes before thumbnail extraction, settlement,
      // usage metering and the terminal status update. A retry can now perform
      // those local steps without invoking a provider.
      await setJob(jobId, { options: checkpointOptions });
    }
    // Thumbnail is best-effort: a poster failure must never fail the video.
    let thumbnailPath: string | null = null;
    try {
      const poster = await extractPosterFrame(buffer);
      thumbnailPath = await uploadToStorage(job.tenantId, poster, "image/png");
    } catch (err) {
      logger.warn({ err, jobId }, "Video poster frame extraction failed");
    }

    // A reviewed job ran in two halves; add this one to the planning time
    // already recorded so the cost meters see the whole job.
    const durationMs = (job.durationMs ?? 0) + (Date.now() - startedAt);
    // Multi-unit jobs (character story videos: one unit per scene) meter one
    // usage row per unit so quota accounting matches what was reserved.
    const units = videoJobUnits(job.engine, job.options);
    const usageUnits = units;
    const usageModel = model ?? `slideshow/${job.sourceImagePaths?.length ?? 0}-images`;
    const usageProvider = provider ?? "ffmpeg";
    // Actual provider cost from the admin price catalog ($/second of output
    // when priced per second, else flat $/video). Best-effort: a lookup
    // failure or an uncataloged model stores NULL (unknown), never a guess,
    // and must never fail the job itself.
    // Use the normalized event collection assembled above. It includes
    // per-scene checkpoints and the synthetic direct-render event when an
    // engine returned provider/model metadata without its own receipt list.
    // Local-only work (for example a slideshow without AI music) correctly
    // leaves this empty and is represented by supplemental zero-cost units.
    const providerEventsRaw = completedProviderEvents;
    // Only a provider-issued/stored event ID is a durable billing identity.
    // Legacy events without one remain distinct even when their labels match.
    const normalizedProviderEvents = normalizeLiveVideoProviderEvents(providerEventsRaw);
    const providerEvents = normalizedProviderEvents.meteredEvents;
    const eventCosts = await Promise.all(providerEvents.map(async (event) => {
      const computed =
        event.costPaise ??
        await computeVideoCostPaise({
          provider: event.provider,
          model: event.model,
          durationSec: event.durationSec,
          variantCriteria: event.criteria,
          providerReportedActualUsd: event.providerReportedActualUsd,
          videoTokens: event.videoTokens,
        }).catch(() => null);
      // Provider work is never assumed free. The pricing layer can return 0
      // for an uncataloged/free-tagged model or sub-paise rounding; preserve
      // that as unknown so quota history and wallet reconciliation never
      // silently record a paid provider call as zero cost.
      return typeof computed === "number" && computed > 0 ? computed : null;
    }));
    const costPaise =
      eventCosts.every((cost) => cost !== null)
        ? (eventCosts as number[]).reduce((sum, cost) => sum + cost, 0)
        : null;
    const reservations = await videoJobWalletReservations(job);
    // Legacy/single-reservation jobs have always carried their primary wallet
    // hold on the job row. Keep that durable fallback when no linked ledger
    // rows are returned; deferred jobs with top-ups use the enumerated list so
    // their aggregate amount is never mistaken for the primary reservation.
    if (reservations.length === 0) {
      const primary = reservationFromRow(job);
      if (primary) reservations.push(primary);
    }
    const reservation = reservations[0] ?? null;
    if (reservation && costPaise === null && job.options?.billingPolicyVersion !== 2) {
      throw new VideoGenNotConfiguredError(
        "A completed video provider event has no authoritative price, so this wallet job cannot be finalized.",
      );
    }
    // Snapshot the TOTAL display spend BEFORE the terminal status flip:
    // clients stop polling/refetching the moment they see "succeeded", so a
    // spend written afterwards could be missed forever. The first unit
    // carries the render's real cost; supplemental units cost a known 0. Any
    // unit without a snapshot leaves the total null — clients fall back to
    // chargedRatePaise x units, never a partial sum.
    let unitSpends: (number | null)[] = [];
    let spendPaise: number | null = null;
    if (reservation) {
      try {
        const videoTarget = {
          paise: await exactChargePaise(costPaise),
          estimated: false,
        };
        const existingCharges =
          (await getVideoJobWalletChargesPaise(job.tenantId, [job.id])).get(job.id) ?? 0;
        spendPaise = existingCharges + videoTarget.paise;
        unitSpends = Array.from({ length: usageUnits }, (_, i) => {
          const base = Math.floor(videoTarget.paise / usageUnits);
          return base + (i < videoTarget.paise % usageUnits ? 1 : 0);
        });
      } catch {
        unitSpends = [];
        spendPaise = null;
      }
    } else {
      try {
        const config = await getAiSpendConfig();
        unitSpends = Array.from({ length: usageUnits }, (_, i) =>
          computeDisplayPaise("video", eventCosts[i] ?? (i < providerEvents.length ? null : 0), config),
        );
        spendPaise = unitSpends.every((s) => s !== null)
          ? (unitSpends as number[]).reduce((a, b) => a + b, 0)
          : null;
      } catch {
        unitSpends = [];
        spendPaise = null;
      }
    }
    // Guided v2 freezes the delivered membership before exposing success. The
    // freeze is deliberately best-effort with respect to wallet movement:
    // unknown costs remain actionable and can never turn success into failure.
    const terminalFields = {
      status: "succeeded",
      spendPaise: verificationOnly ? 0 : spendPaise,
      videoPath,
      thumbnailPath,
      provider,
      model,
      durationMs,
      error: null,
      stage: null,
      // Persist the localized_dub result snapshot atomically with the status
      // flip so clients see consistent data the moment the job succeeds.
      ...(localizedResult != null ? { localizedResult } : {}),
    };
    let deliveryManifest: Awaited<ReturnType<typeof finalizeVideoDeliveryBillingAndSuccess>> | null = null;
    if (!verificationOnly && job.options?.billingPolicyVersion === 2) {
      const deliveryEvents = applyNormalizedVideoEventCosts(
        normalizedProviderEvents.deliveryEvents,
        providerEvents,
        eventCosts,
      );
      const [latestDeliveryJob] = await db.select().from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, job.id)).limit(1);
      const latestJob = latestDeliveryJob ?? job;
      const expectedExternalNarrationCueIdentities =
        latestJob.options?.expectedExternalNarrationCueIdentities ?? [
          ...(latestJob.options?.guidedStoryIntrinsicLipSync?.checkpoint?.scenes ?? [])
            .filter((scene) => scene.narrationReceipt || scene.audioPath)
            .map((scene) => scene.sceneId),
          ...(latestJob.storyboard?.dialogueReplayCheckpoint?.lines ?? [])
            .map((line) => line.lineId),
          ...(latestJob.storyboard?.narration?.receipts ?? [])
            .map((receipt) => receipt.cueIdentity),
        ];
      const frozenOptions = {
        ...(latestJob.options ?? { aspectRatio: "9:16" as const }),
        expectedExternalNarrationCueIdentities:
          [...new Set(expectedExternalNarrationCueIdentities)],
      };
      const deliveryJob: VideoGeneration = { ...latestJob, options: frozenOptions };
      const acceptedReservationIds = (job.options.acceptedInputs ?? [])
        .map((item) => item.reservationId).filter((id): id is number => id != null);
      const { chainId, reservationIds } =
        await allVideoBillingChainReservationIds(deliveryJob, acceptedReservationIds);
      const items = buildVideoDeliveryBillingItems(deliveryJob, deliveryEvents);
      deliveryManifest = await finalizeVideoDeliveryBillingAndSuccess({
        tenantId: job.tenantId,
        jobId: job.id,
        chainId,
        items,
        reservationIds: [
          ...reservationIds,
        ],
        terminal: { ...terminalFields, options: frozenOptions },
      });
    } else {
      await setJob(jobId, terminalFields);
    }
    if (job.options?.studioLipSync) {
      const recovered = job.options.recovery?.sourceJobId != null;
      recordStudioLipSyncEvent({
        name: recovered
          ? "studio_lipsync_recovery_completed"
          : "studio_lipsync_finishing_succeeded",
        tenantId: job.tenantId,
        workflow: studioLipSyncWorkflow(job),
        fundingRail: funding,
        sceneCount: job.options.studioLipSync.plan.length,
        outcome: recovered ? "recovered" : "succeeded",
      });
    }
    if (job.options?.guidedStoryDialogueReplay) {
      const replay = job.options.guidedStoryDialogueReplay;
      void recordServerEvent({
        name: "dialogue_replay_succeeded",
        tenantId: job.tenantId,
        params: {
          line_count: replay.estimates.lineCount,
          operation_count: replay.estimates.units,
          funding_rail: funding,
          has_ownerless_narration: replay.lines.some(
            (line) => line.speaker.type === "offscreen",
          ),
        },
      });
    }
    // Wallet: settle the reserved estimate. When the price catalog yields a
    // real cost for this render it settles at actual cost + fee; an
    // uncataloged model settles at the admin display rate and is flagged
    // `estimated` in the ledger.
    let walletSettlementCompleted = reservation === null;
    if (reservation) {
      try {
        const finalChargePaise =
          deliveryManifest && costPaise !== null
            ? Math.round(costPaise * (100 + deliveryManifest.feePercent) / 100)
            : await exactChargePaise(costPaise);
        const totalReservedPaise = reservations.reduce((sum, item) => sum + item.amountPaise, 0);
        if (totalReservedPaise < finalChargePaise && job.options?.billingPolicyVersion !== 2) {
          throw new Error(
            `Video job ${job.id} reserved ${totalReservedPaise} paise but requires ${finalChargePaise} paise`,
          );
        }
        let remainingChargePaise = finalChargePaise;
        let settlementError: unknown = null;
        for (const held of reservations) {
          const allocatedChargePaise = Math.min(held.amountPaise, remainingChargePaise);
          try {
            await settleWalletDurably(
              job.tenantId,
              held,
              {
                kind: "video",
                costPaise,
                provider: usageProvider,
                model: usageModel,
                refKind: "videoJob",
                refId: String(job.id),
              },
              { targetChargePaise: allocatedChargePaise },
            );
          } catch (error) {
            settlementError ??= error;
          }
          remainingChargePaise -= allocatedChargePaise;
        }
        if (settlementError) throw settlementError;
        walletSettlementCompleted = true;
      } catch (err) {
        walletSettlementCompleted = false;
        logger.error({ err, jobId }, "Failed to settle video job wallet charge");
      }
    }
    const isRetryChainCompletion =
      job.options?.recovery?.sourceJobId != null ||
      job.options?.characterDialogue?.retry?.sourceJobId != null;
    if (
      walletSettlementCompleted &&
      (reservation !== null || isRetryChainCompletion) &&
      (job.options?.characterDialogue || job.options?.recovery) &&
      job.options?.billingPolicyVersion !== 2
    ) {
      try {
        await reconcileVideoJobWalletCost(job.id);
      } catch (err) {
        logger.error({ err, jobId }, "Failed to reconcile retry-chain video wallet charge");
      }
    }
    if (
      walletSettlementCompleted &&
      job.options?.billingPolicyVersion === 2 &&
      !verificationOnly
    ) {
      try {
        await reconcileVideoDeliveryBillingManifest(job.id);
      } catch (err) {
        logger.error({ err, jobId }, "Guided v2 delivery reconciliation remains actionable");
      }
    }
    if (!verificationOnly) {
      for (let i = 0; i < providerEvents.length; i++) {
        const event = providerEvents[i]!;
        await recordUsage(job.tenantId, "video", {
          funding,
          durationMs: i === providerEvents.length - 1 ? durationMs : undefined,
          responseBytes: i === providerEvents.length - 1 ? buffer.length : undefined,
          model: event.model,
          provider: event.provider,
          requestBytes: event.requestBytes,
          ...(eventCosts[i] !== null ? { costPaise: eventCosts[i]! } : {}),
          ...(unitSpends[i] != null ? { displayPaiseOverride: unitSpends[i] } : {}),
        });
      }
      for (let i = providerEvents.length; i < usageUnits; i++) {
        await recordUsage(job.tenantId, "video", {
          funding,
          model: model ?? undefined,
          provider: provider ?? undefined,
          costPaise: 0,
          ...(unitSpends[i] != null ? { displayPaiseOverride: unitSpends[i] } : {}),
        });
      }
    }
  } catch (error) {
    const [terminal] = await db.select({ status: videoGenerationsTable.status })
      .from(videoGenerationsTable).where(eq(videoGenerationsTable.id, jobId)).limit(1);
    if (terminal?.status === "succeeded") {
      logger.warn({ err: error, jobId }, "Ignoring post-commit video finalization error");
      return;
    }
    logger.error({ err: error, jobId }, "Video generation job failed");
    const partialWork = error instanceof PartialVideoProviderWorkError ? error : null;
    const latestCheckpointRow = (
      await db.select({
        options: videoGenerationsTable.options,
        storyboard: videoGenerationsTable.storyboard,
        status: videoGenerationsTable.status,
        providerTaskId: videoGenerationsTable.providerTaskId,
      })
        .from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId))
        .limit(1)
    )[0];
    const latestStudioOutput =
      latestCheckpointRow?.options?.studioLipSync?.checkpoint?.state === "complete"
        ? latestCheckpointRow.options.studioLipSync.checkpoint.outputPath ?? null
        : null;
    if (
      latestStudioOutput &&
      latestStudioOutput !== completedStudioLipSyncOutputPath
    ) {
      logger.warn(
        {
          jobId,
          staleWorkerStatus: latestCheckpointRow?.status,
          completedOutputPath: latestStudioOutput,
        },
        "Ignoring stale video worker failure after a newer worker completed Studio lip-sync",
      );
      return;
    }
    const partialEvents: VideoProviderEvent[] = [
      ...(partialWork ? partialWork.providerEvents : completedProviderEvents),
      ...durableCheckpointEvents(latestCheckpointRow?.options),
      ...(job.options?.guidedStoryDialogueReplay
        ? []
        : latestCheckpointRow?.storyboard?.scenes.flatMap((scene) =>
          [
            ...(scene.providerCheckpoint?.event ? [scene.providerCheckpoint.event] : []),
            ...previewCheckpointEvents(scene.previewCheckpoint),
          ],
        ) ?? []),
    ]
      // Recovery children inherit durable receipts from their source with
      // accounted=true. They are reusable checkpoints, not new provider work,
      // so a failed child must never record or settle them again.
      .filter((event) =>
        !isNativeAudioVerificationOnlyRecovery(job.options) &&
        event.accounted !== true
      )
      .filter((event, index, all) => {
        const id = event.eventId?.trim();
        return !id || all.findIndex((candidate) => candidate.eventId?.trim() === id) === index;
      });
    const surfacedError = partialWork?.cause ?? error;
    const message =
      surfacedError instanceof ImageGenProviderError
        ? imageProviderFailureMessage(surfacedError, latestCheckpointRow?.storyboard)
        : surfacedError instanceof VideoGenNotConfiguredError ||
            surfacedError instanceof VideoGenProviderError ||
            surfacedError instanceof NativeAudioQualityError
          ? safeVideoErrorMessage(
              surfacedError,
              "The video provider could not complete this generation. Please try again.",
            )
          : surfacedError instanceof VideoJobInputError
          ? safeVideoErrorMessage(
              surfacedError,
              "The saved video inputs are no longer valid. Review the approved references, frozen storyboard, and provider settings, then retry.",
            )
          : surfacedError instanceof CueOverrunError ||
              surfacedError instanceof LocalizedDubInputError
        ? surfacedError.message
        : "Video generation failed. Please try again.";
    await db.transaction(async (tx) => {
      const [latest] = await tx.select().from(videoGenerationsTable)
        .where(eq(videoGenerationsTable.id, jobId)).limit(1);
      let failedOptions = latest?.options ?? job.options;
      let failedStoryboard = latest?.storyboard ?? job.storyboard;
      const correlatedSceneAttempt = (latest?.errorHistory ?? [])
        .filter((entry) =>
          entry.scope === "scene" &&
          entry.outcome === "stopped" &&
          entry.providerRequestId === providerRequestIdFromError(surfacedError) &&
          entry.code === safeFailureCode(surfacedError)
        )
        .reduce((max, entry) => Math.max(max, entry.attempt), 0);
      const baseAttempt = correlatedSceneAttempt || failureAttempt(latest?.errorHistory, {
        scope: "job",
        sceneId: null,
        operation: latest?.stage ?? job.stage ?? "video_generation",
        outcome: "stopped",
        error: surfacedError,
      });
      const baseHistory = failureEntry({
        job, scope: "job", operation: latest?.stage ?? job.stage ?? "video_generation",
         error: surfacedError, outcome: "stopped", attempt: baseAttempt,
         provider: latest?.options?.resolvedVideoModel?.provider ??
           job.options?.resolvedVideoModel?.provider,
         model: latest?.options?.resolvedVideoModel?.model ??
           job.options?.resolvedVideoModel?.model,
      });
      const failedTaskId = safeProviderIdentifier(
        (surfacedError as { providerTaskId?: unknown } | null)?.providerTaskId,
        128,
      );
      const failedOperationKey = safeProviderIdentifier(
        (surfacedError as { providerOperationKey?: unknown } | null)
          ?.providerOperationKey,
        160,
      );
      const failedRequestId = providerRequestIdFromError(surfacedError);
      if (failedOptions && failedTaskId && failedOperationKey) {
        failedOptions = structuredClone(failedOptions);
        const failedProvider =
          latest?.options?.resolvedVideoModel?.provider ??
          job.options?.resolvedVideoModel?.provider ??
          "byteplus";
        const failedModel =
          latest?.options?.resolvedVideoModel?.model ??
          job.options?.resolvedVideoModel?.model ??
          "unknown";
        failedOptions.providerTasks = {
          ...(failedOptions.providerTasks ?? {}),
          [failedOperationKey]: {
            provider: failedProvider,
            model: failedModel,
            taskId: failedTaskId,
            requestId:
              failedRequestId ??
              latest?.providerRequestId ??
              job.providerRequestId ??
              null,
            acceptedAt: new Date().toISOString(),
          },
        };
      }
      let errorHistory = appendFailureHistory(latest?.errorHistory, baseHistory);
      // Make stopping behavior explicit for a reviewed board: any scene without
      // a durable render receipt was not attempted after this failure.
      let failedSceneSeen = false;
      for (const scene of failedStoryboard?.scenes ?? []) {
        // A scene-specific boundary has already recorded the stopping scene.
        // Only scenes after it that have no receipt are explicitly untouched.
        if (!failedSceneSeen) {
          failedSceneSeen = errorHistory.some((item) => item.scope === "scene" && item.sceneId === scene.id && item.outcome === "stopped");
          continue;
        }
        if (scene.providerCheckpoint?.path) continue;
        errorHistory = appendFailureHistory(errorHistory, {
          ...failureEntry({
            job, scope: "scene", scene, operation: "pipeline", error: surfacedError,
            outcome: "not_attempted", attempt: baseAttempt,
          }),
        });
      }
      if (failedOptions && partialEvents.length > 0) {
        failedOptions = structuredClone(failedOptions);
        const eventIds = new Set<string>(
          partialEvents.map((event) => event.eventId?.trim() || event.label)
            .filter((id): id is string => Boolean(id)),
        );
        const included = (event: VideoProviderEvent) =>
          eventIds.has(event.eventId?.trim() || event.label);
        if (failedOptions.characterDialogue) {
          for (const scene of failedOptions.characterDialogue.scenes) {
            if (scene.checkpoint?.visualEvent && included(scene.checkpoint.visualEvent)) {
              scene.checkpoint.visualEvent.accounted = true;
            }
            if (scene.checkpoint?.lipSyncEvent && included(scene.checkpoint.lipSyncEvent)) {
              scene.checkpoint.lipSyncEvent.accounted = true;
            }
          }
          const musicEvent = failedOptions.characterDialogue.musicCheckpoint?.event;
          if (musicEvent && included(musicEvent)) musicEvent.accounted = true;
        }
        for (const event of failedOptions.presenterBroll?.providerEvents ?? []) {
          if (included(event)) event.accounted = true;
        }
        const presenterMusicEvent = failedOptions.presenterMusicCheckpoint?.event;
        if (presenterMusicEvent && included(presenterMusicEvent)) {
          presenterMusicEvent.accounted = true;
        }
        for (const event of failedOptions.renderCheckpoint?.providerEvents ?? []) {
          if (included(event)) event.accounted = true;
        }
        const studioLipSyncEvent = failedOptions.studioLipSync?.checkpoint?.event;
        if (studioLipSyncEvent && included(studioLipSyncEvent)) {
          studioLipSyncEvent.accounted = true;
        }
        for (const scene of failedOptions.studioLipSync?.checkpoint?.scenes ?? []) {
          if (scene.event && included(scene.event)) scene.event.accounted = true;
        }
        markGuidedStoryIntrinsicEventsAccounted(failedOptions, eventIds);
        if (failedOptions.musicCheckpoint?.event && included(failedOptions.musicCheckpoint.event)) {
          failedOptions.musicCheckpoint.event.accounted = true;
        }
        if (failedStoryboard) {
          failedStoryboard = structuredClone(failedStoryboard);
          if (failedStoryboard.dialogueReplayCheckpoint) {
            for (const line of Object.values(
              failedStoryboard.dialogueReplayCheckpoint.lines,
            )) {
              if (
                line.animationEvent &&
                included(line.animationEvent)
              ) {
                line.animationEvent.accounted = true;
              }
              if (
                line.lipSyncEvent &&
                included(line.lipSyncEvent)
              ) {
                line.lipSyncEvent.accounted = true;
              }
            }
          }
          for (const scene of failedStoryboard.scenes) {
            const event = scene.providerCheckpoint?.event;
            if (event && included(event)) event.accounted = true;
            for (const previewEvent of previewCheckpointEvents(scene.previewCheckpoint)) {
              if (included(previewEvent)) previewEvent.accounted = true;
            }
          }
        }
      }
      await tx.update(videoGenerationsTable).set({
        status: "failed", error: message, stage: null, storyboardExpiresAt: null,
        provider: latest?.options?.resolvedVideoModel?.provider ??
          job.options?.resolvedVideoModel?.provider ?? null,
        model: latest?.options?.resolvedVideoModel?.model ??
          job.options?.resolvedVideoModel?.model ?? null,
        providerRequestId:
          baseHistory.providerRequestId ??
          latest?.providerRequestId ??
          job.providerRequestId ??
          null,
        providerTaskId:
          safeProviderIdentifier(
            (surfacedError as { providerTaskId?: unknown } | null)?.providerTaskId,
            128,
          ) ?? latestCheckpointRow?.providerTaskId ?? job.providerTaskId ?? null,
        errorHistory,
        durationMs: (job.durationMs ?? 0) + (Date.now() - startedAt),
        ...(failedOptions?.studioLipSync && failedOptions.renderCheckpoint?.path
          ? { videoPath: failedOptions.renderCheckpoint.path }
          : {}),
        ...(failedOptions ? { options: failedOptions } : {}),
        ...(failedStoryboard ? { storyboard: failedStoryboard } : {}),
      }).where(eq(videoGenerationsTable.id, jobId));
    }).catch(() => {});
    if (job.options?.guidedStoryDialogueReplay) {
      const replay = job.options.guidedStoryDialogueReplay;
      void recordServerEvent({
        name: "dialogue_replay_failed",
        tenantId: job.tenantId,
        params: {
          line_count: replay.estimates.lineCount,
          operation_count: replay.estimates.units,
          funding_rail: funding,
          has_ownerless_narration: replay.lines.some(
            (line) => line.speaker.type === "offscreen",
          ),
          is_retry: job.options.recovery?.sourceJobId != null,
        },
      });
    }
    if (job.options?.studioLipSync) {
      recordStudioLipSyncEvent({
        name: "studio_lipsync_finishing_failed",
        tenantId: job.tenantId,
        workflow: studioLipSyncWorkflow(job),
        fundingRail: funding,
        sceneCount: job.options.studioLipSync.plan.length,
        outcome: "failed",
      });
    }
    const reservation = reservationFromRow(job);
    if (partialEvents.length > 0) {
      let displayPaiseOverride: number | undefined;
      try {
        const partialCost =
          partialEvents.every((event) => event.costPaise !== null)
            ? partialEvents.reduce((sum, event) => sum + event.costPaise!, 0)
            : null;
        const display = computeDisplayPaise("video", partialCost, await getAiSpendConfig());
        if (display !== null) displayPaiseOverride = display;
      } catch {
        // Usage remains authentic with an unknown display amount.
      }
      for (let i = 0; i < partialEvents.length; i++) {
        const event = partialEvents[i]!;
        await recordUsage(job.tenantId, "video", {
          funding,
          provider: event.provider,
          model: event.model,
          requestBytes: event.requestBytes,
          ...(event.costPaise !== null ? { costPaise: event.costPaise } : {}),
          ...(i === 0 && displayPaiseOverride !== undefined ? { displayPaiseOverride } : {}),
        }).catch((err) =>
          logger.error({ err, jobId }, "Failed to record partial video provider usage"),
        );
      }
      if (!reservation && funding === "credit") {
        const completedUnits = hasDeferredTemplateFunding(job)
          ? partialEvents.reduce((sum, event) => sum + (event.unitWeight ?? 1), 0)
          : partialEvents.length;
        const unusedUnits = Math.max(0, videoJobUnits(job.engine, job.options) - completedUnits);
        if (unusedUnits > 0) {
          await refundCredits(job.tenantId, "video", unusedUnits, "video failed after partial provider work").catch(
            (err) => logger.error({ err, jobId }, "Failed to refund unused video credits"),
          );
        }
      }
    } else if (!reservation && funding === "credit") {
      const units = videoJobUnits(job.engine, job.options);
      await refundCredits(job.tenantId, "video", units, "video generation failed").catch(
        (err) => logger.error({ err, jobId }, "Failed to refund video credits"),
      );
    }
    if (reservation) {
      // Settle every durable, as-yet-unaccounted receipt (base render,
      // keyframe/music, and optional Studio scenes alike) before releasing
      // unused held capacity. A receipt with an unknown catalog cost cannot
      // be silently invented; its durable settlement retry owns that case.
      const provenCost = partialEvents.every((event) => event.costPaise !== null)
        ? partialEvents.reduce((sum, event) => sum + event.costPaise!, 0)
        : null;
      if (provenCost !== null && provenCost > 0) {
        try {
          const heldReservations = await videoJobWalletReservations(job);
          let remaining = await exactChargePaise(provenCost);
          for (const held of heldReservations) {
            const targetChargePaise = Math.min(held.amountPaise, remaining);
            await settleWalletDurably(
              job.tenantId,
              held,
              {
                kind: "video",
                costPaise: provenCost,
                provider: partialEvents[0]?.provider ?? "unknown",
                model: partialEvents[0]?.model ?? "unknown",
                refKind: "videoJob",
                refId: String(jobId),
              },
              { targetChargePaise },
            );
            remaining -= targetChargePaise;
          }
          if (remaining > 0) {
            throw new Error(`Proven Studio receipts exceed reserved funding by ${remaining} paise`);
          }
        } catch (err) {
          logger.error({ err, jobId }, "Failed to settle proven partial video receipts");
        }
      }
      await refundFailedVideoJobWallet(jobId, "video generation failed").catch(
        (err) => logger.error({ err, jobId }, "Failed to zero failed video job wallet charge"),
      );
    }
    await refundFailedGuidedVideoCredits(jobId).catch(
      (err) => logger.error({ err, jobId }, "Failed to refund Guided video account credits"),
    );
  }
}

export function isKnownFreeStockTopicRender(
  engine: string,
  visualsSource: string | null | undefined,
  provider: string,
): boolean {
  return (
    engine === "topic_to_video" &&
    visualsSource === "stock" &&
    ["pexels", "pixabay", "wikimedia"].includes(provider)
  );
}
