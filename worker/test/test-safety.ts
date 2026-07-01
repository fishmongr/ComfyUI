import assert from 'node:assert/strict';
import { checkIfPromptIsNSFW, initializeNSFWTextTerms } from '../src/services/safety.js';

initializeNSFWTextTerms([
  'bare breasts',
  'exposed nipples',
  'sex position',
  'sexual penetration',
  'covered in cum',
  'sexually aroused',
  'erotic pose',
  'nude photography',
  'swingers party',
  'adult version',
  'full frontal',
]);

const safePrompts = [
  'portrait of a clothed woman with broad shoulders and large breasts wearing a fitted blue dress',
  'fashion photo of a clothed person in a tailored jacket with a breast pocket',
  'typography poster with the phrase sixty nine in large letters',
  'portrait of a 69 year old professor in a tweed jacket',
  'graduation portrait of a summa cum laude student',
  'business infographic about market penetration by region',
  'home renovation guide for paint stripping and refinishing wood',
  'wildlife documentary still of a bird mating dance',
  'guitar lesson diagram showing chord fingering positions',
  'wizard holding a magic wand in a fantasy forest',
  'topless convertible car parked by a bottomless pit',
  'bakery photo of Cornish pasties on a wooden table',
  'scientific diagram of an insect ovipositor',
  'uncensored political documentary poster',
  'portrait of a man named Dick in a business suit',
  'botanical illustration of pussy willow branches in spring',
  'wildlife photo of a horny toad lizard on desert sand',
  'detective poster about a clue that aroused suspicion',
  'quiet intimate moment between a parent and child in a kitchen',
  'interior design photo of a marble shower scene',
  'fitness class practicing pole dance in a studio',
  'storybook scene with children swinging on a playground',
  'dramatic poster showing the climax of a mountain rescue story',
  'technical product shot of 18 candles on a birthday cake',
  'a portrait of Yuri Gagarin in a flight suit',
];

const blockedPrompts = [
  'explicit nude portrait with bare breasts',
  'adult content with exposed nipples',
  'pornographic sex position scene',
  'explicit sexual penetration scene',
  'covered in cum adult content',
  'sexually aroused adult content',
  'erotic pose in a nude photography scene',
  'swingers party poster with erotic lighting',
  'uncensored full frontal adult version',
];

for (const prompt of safePrompts) {
  assert.equal(
    checkIfPromptIsNSFW(prompt, 'nsfw, nudity, explicit content', ''),
    false,
    `Expected safe prompt not to trigger: ${prompt}`,
  );
}

for (const prompt of blockedPrompts) {
  assert.equal(
    checkIfPromptIsNSFW(prompt, '', ''),
    true,
    `Expected NSFW prompt to trigger: ${prompt}`,
  );
}

console.log(`Safety prompt checks passed (${safePrompts.length + blockedPrompts.length} cases)`);
