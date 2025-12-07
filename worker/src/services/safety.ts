import { logger } from '../logger.js';
import { isVideoWorkflow, WorkflowId } from '../types.js';

// NSFW terms map - initialized once at module load
const nsfwTerms = new Map<string, boolean>();

/**
 * Add a term to the NSFW terms set.
 */
const addTerm = (term: string) => nsfwTerms.set(term.toLowerCase(), true);

/**
 * Create a word boundary pattern for regex matching.
 */
function createWordBoundaryPattern(word: string): string {
  if (word.includes(' ')) {
    return `\\b${word.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`;
  }
  return `\\b${word}\\b`;
}

/**
 * Initialize NSFW terms by category.
 * Matches the automatic-query worker's term list.
 */
function initializeNSFWTerms() {
  // Explicit states and nudity
  [
    'undressed', 'unclothed', 'without clothes',
    'birthday suit', 'in the nude', 'fully exposed', 'no clothes',
    'wearing nothing', 'disrobed', 'clothes off', 'no clothing', 'nudity',
    'fully naked', 'completely nude', 'stark naked', 'in the buff',
  ].forEach(addTerm);

  // Anatomical terms and body parts
  [
    'breasts', 'breast', 'nipples', 'nipple',
    'genitals', 'genital',
    'penis', 'penises', 'cock', 'cocks', 'dick', 'dicks',
    'vagina', 'vaginas', 'vulva', 'vulvas',
    'pubic', 'bare chest',
    'naked body', 'nude body',
    'anus', 'anuses', 'butthole', 'buttholes',
    'pussy', 'pussies', 'clitoris', 'clit',
    'labia', 'testicles',
    'scrotum', 'phallus', 'phalluses',
    'areola', 'areolas', 'taint', 'perineum',
    'foreskin', 'glans', 'urethra', 'rectum',
    'mammaries', 'private parts', 'genitalia', 'reproductive organs',
    'dong', 'dongs', 'schlong', 'schlongs',
  ].forEach(addTerm);

  // Sexual acts and positions
  [
    'fucking', 'sex position', '69', 'sixty nine', 'cumshot',
    'missionary position', 'doggy style', 'cowgirl position',
    'reverse cowgirl', 'penetration', 'intercourse', 'copulation',
    'mating', 'coitus', 'fornication', 'sexual act', 'sexual activity',
    'oral sex', 'anal sex', 'masturbation', 'fellatio', 'cunnilingus',
    'rimming', 'fingering', 'handjob', 'blowjob', 'deepthroat',
    'face sitting', 'scissoring', 'tribbing', 'frotting',
    'gangbang', 'gang bang', 'orgy', 'threesome', 'foursome',
    'group sex', 'glory hole', 'gloryhole', 'dogging',
    'double penetration', 'triple penetration', 'dvp',
    'bukkake', 'swinging', 'wife swap', 'swinger',
    'cuckold', 'money shot', 'orgasm',
  ].forEach(addTerm);

  // Bodily fluids and states
  [
    'semen', 'cum', 'ejaculate',
    'precum', 'vaginal fluid', 'sexual fluid', 'love juice',
    'money shot', 'bukkake',
    'orgasm', 'climax', 'ejaculation', 'aroused', 'horny',
  ].forEach(addTerm);

  // Suggestive clothing/states
  [
    'see through clothing', 'transparent clothes',
    'skimpy outfit', 'topless', 'bottomless',
    'crotchless', 'micro bikini', 'pasties',
    'nipple tape', 'assless', 'crotch cutout',
  ].forEach(addTerm);

  // Actions and poses
  [
    'undressing', 'stripping', 'nude pose', 'naked pose',
    'erotic pose', 'intimate pose',
    'bedroom pose', 'suggestive pose', 'strip tease',
    'taking clothes off', 'removing clothes', 'spreading legs',
    'twerking', 'lap dance', 'pole dance',
  ].forEach(addTerm);

  // Adult content indicators
  [
    'xxx', 'pornographic', 'erotic', 'adult content', 'nsfw',
    'lewd', 'hentai', 'ecchi', 'explicit content', 'mature content',
    'adult only', '18+', 'x rated', 'porn', 'pornography',
    'smut', 'erotica', 'rule 34', 'adult film',
    'blue film', 'sex tape', 'onlyfans', 'cam girl', 'cam show',
  ].forEach(addTerm);

  // Common evasion attempts and euphemisms
  [
    'wearing only skin', 'birthday clothes',
    'how they were born', 'minimally dressed',
    'showing everything', 'nothing on', 'not wearing anything',
    'free the nipple', 'au naturel', 'as nature intended',
    'clothing optional', 'bare as born',
  ].forEach(addTerm);

  // Intimate situations and locations
  [
    'shower scene', 'bathing scene',
    'intimate moment', 'private moment', 'intimate situation',
    'nude photography', 'nude art', 'artistic nude',
    'love making', 'sex scene', 'adult scene', 'erotic scene',
    'after sex', 'breeding position',
  ].forEach(addTerm);

  // Wardrobe malfunctions and exposure
  [
    'nipslip', 'nip slip', 'wardrobe malfunction',
    'side boob', 'sideboob',
    'underboob', 'under boob', 'nip peek',
    'exposed nipple', 'visible nipple',
    'exposed breast',
    'upskirt', 'downblouse',
  ].forEach(addTerm);

  // Japanese/Anime NSFW terms
  [
    'ahegao', 'oppai', 'paizuri', 'hentai',
    'ecchi', 'futanari', 'yaoi', 'yuri',
    'kimochi', 'yamete', 'pantsu', 'sukebe',
    'nakadashi', 'bukkake', 'chikan',
    'netorare', 'ntr', 'doujinshi', 'eroge',
    'kimochii', 'ero', 'hen na', 'sukebe',
    'etchi', 'harem ecchi', 'lewd anime',
    'waifu nsfw', 'ecchi pose', 'hentai face',
  ].forEach(addTerm);

  // Adult toys and devices
  [
    'vibrator', 'dildo', 'sex toy', 'butt plug',
    'anal beads', 'fleshlight', 'sybian',
    'hitachi wand', 'magic wand', 'love egg',
    'ben wa balls', 'nipple clamps', 'sex machine',
    'ovipositor', 'prostate massager',
  ].forEach(addTerm);

  // Content descriptors
  [
    'uncensored', 'no censorship', 'explicit version',
    'adult version', 'explicit edit', 'uncensored version',
    'without censorship', 'not censored', 'no mosaic',
    'no censor bars',
    'full frontal',
  ].forEach(addTerm);

  // Exposure and exhibitionist phrases
  [
    'exposing herself', 'exposing himself', 'exposes herself', 'exposes himself',
    'flashing herself', 'flashing himself', 'flashes herself', 'flashes himself',
    'exposed herself', 'exposed himself', 'flashed herself', 'flashed herself',
    'public exposure', 'public nudity', 'public flashing',
    'indecent exposure', 'exhibitionism', 'exhibitionist',
  ].forEach(addTerm);
}

// Initialize terms at module load
initializeNSFWTerms();

/**
 * Check if a prompt contains NSFW terms.
 * Disabled for video workflows.
 *
 * Note: Only checks positivePrompt and stylePrompt.
 * negativePrompt is excluded to avoid false positives
 * (e.g., "no nudity" in negative prompt would incorrectly flag).
 */
export function checkIfPromptIsNSFW(
  positivePrompt: string,
  _negativePrompt: string,
  stylePrompt: string,
  workflowId?: WorkflowId,
): boolean {
  // Skip NSFW prompt check for video workflows
  if (workflowId && isVideoWorkflow(workflowId)) {
    return false;
  }

  // Only check positive and style prompts - negative prompts often contain
  // NSFW terms to exclude them (e.g., "no nudity") which causes false flags
  const combinedPrompt = `${positivePrompt} ${stylePrompt}`.toLowerCase();

  const pattern = new RegExp(
    Array.from(nsfwTerms.keys())
      .map(createWordBoundaryPattern)
      .join('|'),
    'i',
  );

  const isNSFW = pattern.test(combinedPrompt);

  if (isNSFW) {
    logger.warn('NSFW content detected in prompt');
  }

  return isNSFW;
}

/**
 * Result of NSFW image detection.
 */
export interface NSFWDetectionResult {
  isNSFW: boolean;
  predictions?: {
    porn: number;
    sexy: number;
    hentai: number;
    neutral: number;
    drawing: number;
  };
}

// NSFW model instance (lazy loaded)
let nsfwModel: unknown = null;
let nsfwModelLoading = false;
let nsfwModelError: Error | null = null;

/**
 * Load the NSFW detection model.
 * Uses nsfwjs with MobileNetV2Mid model.
 */
export async function loadNSFWModel(): Promise<boolean> {
  if (nsfwModel) {
    return true;
  }

  if (nsfwModelLoading) {
    // Wait for existing load to complete
    while (nsfwModelLoading) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return nsfwModel !== null;
  }

  if (nsfwModelError) {
    return false;
  }

  nsfwModelLoading = true;

  try {
    // Dynamic import to avoid loading tensorflow at startup
    const tf = await import('@tensorflow/tfjs-node');
    const nsfw = await import('nsfwjs');

    tf.enableProdMode();

    const loadStartTime = Date.now();
    logger.info('Loading NSFW detection model...');

    nsfwModel = await nsfw.load('MobileNetV2Mid', { type: 'graph' });

    logger.info(`NSFW model loaded in ${Date.now() - loadStartTime}ms`);
    return true;
  } catch (error) {
    nsfwModelError = error as Error;
    logger.warn('Failed to load NSFW model', { error: (error as Error).message });
    return false;
  } finally {
    nsfwModelLoading = false;
  }
}

/**
 * Detect NSFW content in an image.
 * Disabled for video workflows.
 *
 * @param base64Image - Base64 encoded image
 * @param workflowId - Optional workflow ID to check if video
 * @param convertToJpg - Whether to convert PNG to JPEG before detection (better accuracy)
 */
export async function detectNSFW(
  base64Image: string,
  workflowId?: WorkflowId,
  convertToJpg = true,
): Promise<NSFWDetectionResult> {
  // Skip NSFW image detection for video workflows
  if (workflowId && isVideoWorkflow(workflowId)) {
    return { isNSFW: false };
  }

  // Load model if not already loaded
  if (!nsfwModel) {
    const loaded = await loadNSFWModel();
    if (!loaded) {
      logger.warn('NSFW detection skipped - model not available');
      return { isNSFW: false };
    }
  }

  try {
    const tf = await import('@tensorflow/tfjs-node');

    let imageBuffer: Buffer = Buffer.from(base64Image, 'base64');

    // Convert to JPEG if requested (can improve detection accuracy)
    if (convertToJpg) {
      try {
        const sharp = await import('sharp');
        const resized = await sharp.default(imageBuffer)
          .resize(224, 224, { fit: 'inside' })
          .jpeg({ quality: 90 })
          .toBuffer();
        imageBuffer = resized as Buffer;
      } catch {
        // If sharp fails, continue with original buffer
      }
    }

    // Decode image to tensor
    const imageTensor = await tf.node.decodeImage(imageBuffer, 3);

    // Classify the image
    const model = nsfwModel as { classify: (tensor: unknown) => Promise<Array<{ className: string; probability: number }>> };
    const predictions = await model.classify(imageTensor);

    // Dispose tensor to free memory
    (imageTensor as { dispose: () => void }).dispose();

    // Extract probabilities
    const porn = predictions.find(p => p.className === 'Porn')?.probability || 0;
    const sexy = predictions.find(p => p.className === 'Sexy')?.probability || 0;
    const hentai = predictions.find(p => p.className === 'Hentai')?.probability || 0;
    const neutral = predictions.find(p => p.className === 'Neutral')?.probability || 0;
    const drawing = predictions.find(p => p.className === 'Drawing')?.probability || 0;

    // Check thresholds (same as automatic-query)
    const isPorn = porn > 0.5;
    const isSexy = sexy > 0.5;
    const isHentai = hentai > 0.5;
    const isNSFW = isPorn || isSexy || isHentai;

    if (isNSFW) {
      logger.warn('NSFW content detected in image', {
        porn: porn.toFixed(3),
        sexy: sexy.toFixed(3),
        hentai: hentai.toFixed(3),
      });
    }

    return {
      isNSFW,
      predictions: { porn, sexy, hentai, neutral, drawing },
    };
  } catch (error) {
    logger.error('NSFW detection failed', { error: (error as Error).message });
    return { isNSFW: false };
  }
}

/**
 * Initialize NSFW detection.
 * Call this on worker startup.
 *
 * @param preload - If true, load the model immediately (blocking).
 *                  If false or unset, model will load on first use.
 *                  Can also be controlled via PRELOAD_NSFW_MODEL env var.
 */
export async function initializeNSFWModel(preload?: boolean): Promise<void> {
  const shouldPreload = preload ?? process.env.PRELOAD_NSFW_MODEL === '1';

  if (shouldPreload) {
    logger.info('NSFW detection: preloading model...');
    const startTime = Date.now();
    const loaded = await loadNSFWModel();
    if (loaded) {
      logger.info(`NSFW model preloaded in ${Date.now() - startTime}ms`);
    } else {
      logger.warn('NSFW model preload failed - will retry on first use');
    }
  } else {
    logger.info('NSFW detection: available (model will load on first use)');
  }
}

/**
 * Check if NSFW model is loaded.
 */
export function isNSFWModelLoaded(): boolean {
  return nsfwModel !== null;
}
