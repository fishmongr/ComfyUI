/**
 * Offline regression tests for model/LoRA download opt-outs.
 *
 * Run: npm run test:lora-download-policy
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import {
  loadConfig,
  shouldRecoverNosanaModelInventory,
  type WorkerConfig,
} from '../src/config.js';
import { LoraManager, type LoraConfig } from '../src/loras/loraManager.js';
import type { ModelDownloadManager } from '../src/models/downloadManager.js';
import { SogniClient } from '../src/sogni/client.js';
import { getWorkflowConfigurationUrl } from '../src/workflows/configLoader.js';
import {
  verifyFileIntegritySync,
  writeIntegrityMarkerSync,
} from '../src/utils/fileIntegrity.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const MANAGED_ENV = [
  'API_KEY',
  'NFT_TOKEN_ID',
  'COMFY_ROOT',
  'COMFY_HOST',
  'GPU_INDEX',
  'NOSANA_GROUP_ID',
  'DISABLE_AUTOMATIC_DOWNLOADS',
  'DISABLE_LORA_DOWNLOADS',
  'ENABLE_LORA_DOWNLOADS',
  'MAX_MODEL_FOLDER_SIZE_GB',
  'MIN_FREE_DISK_GB',
] as const;

const originalEnv = new Map(MANAGED_ENV.map((key) => [key, process.env[key]]));

function restoreEnvironment(): void {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function configFor(comfyRoot: string, overrides: Record<string, string> = {}): WorkerConfig {
  for (const key of MANAGED_ENV) delete process.env[key];
  process.env.API_KEY = 'test-api-key';
  process.env.NFT_TOKEN_ID = 'test-token';
  process.env.COMFY_ROOT = comfyRoot;
  process.env.MIN_FREE_DISK_GB = '1';
  Object.assign(process.env, overrides);
  return loadConfig();
}

const CATALOG: LoraConfig = {
  loras: {
    krea2_turbo_fp8_scaled: [
      {
        loraId: 'krea2-realism-engine',
        name: 'Realism Engine v3.1',
        description: 'test fixture',
        files: [
          {
            tensorFile: 'realism_engine_krea2_v3.1.safetensors',
            destinationFolder: 'ComfyUI/models/loras',
            tensorDownload: 'https://invalid.example/realism_engine_krea2_v3.1.safetensors',
            bytes: 1024,
          },
        ],
      },
    ],
  },
};

function loraManager(
  config: WorkerConfig,
  downloadFile: (...args: unknown[]) => Promise<{ success: boolean; path?: string }>,
  catalog: LoraConfig = CATALOG,
): LoraManager {
  const manager = new LoraManager(
    config,
    { downloadFile } as unknown as ModelDownloadManager,
  );
  // Seed the catalog so this remains a deterministic offline test.
  (manager as unknown as { loraConfig: LoraConfig }).loraConfig = catalog;
  (manager as unknown as { loraConfigFetchedAt: number }).loraConfigFetchedAt = Date.now();
  return manager;
}

function workerInfoFor(config: WorkerConfig, loadedLoras: string[] = []): Record<string, unknown> {
  const payloads: Record<string, unknown>[] = [];
  const client = new SogniClient(config, 'test-worker');
  (client as unknown as { send: (type: string, payload: Record<string, unknown>) => void }).send =
    (_type, payload) => payloads.push(payload);
  client.setAvailableLoras(loadedLoras);
  (client as unknown as { sendWorkerInfo: () => void }).sendWorkerInfo();
  return payloads.at(-1) as Record<string, unknown>;
}

function workerModelChangeFor(config: WorkerConfig): Record<string, unknown> {
  const payloads: Record<string, unknown>[] = [];
  const client = new SogniClient(config, 'test-worker');
  (client as unknown as { send: (type: string, payload: Record<string, unknown>) => void }).send =
    (_type, payload) => payloads.push(payload);
  (
    client as unknown as {
      sendWorkerModelsChange: (payload: { added?: string[] }) => void;
    }
  ).sendWorkerModelsChange({ added: ['test-workflow'] });
  return payloads.at(-1) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-lora-policy-'));
  fs.mkdirSync(path.join(root, 'models', 'loras'), { recursive: true });

  try {
    const defaults = configFor(root);
    assert(!defaults.disableAutomaticDownloads, 'automatic model downloads default to enabled');
    assert(defaults.enableLoraDownloads, 'runtime LoRA downloads default to enabled');
    assert(!defaults.isNosanaWorker, 'ordinary workers are not classified as Nosana');

    const nosanaDefaults = configFor(root, { NOSANA_GROUP_ID: 'test-nosana-group' });
    assert(nosanaDefaults.disableAutomaticDownloads, 'Nosana disables workflow-model downloads by default');
    assert(nosanaDefaults.enableLoraDownloads, 'Nosana enables runtime LoRA downloads by default');
    assert(nosanaDefaults.isNosanaWorker, 'NOSANA_GROUP_ID classifies the worker as Nosana');
    assert(
      nosanaDefaults.nosanaDownloadOptOutWasDefaulted,
      'Nosana records when its cached-only workflow-model policy was implicit',
    );
    assert(process.env.DISABLE_AUTOMATIC_DOWNLOADS === '1', 'Nosana sets the workflow-download opt-out env default');
    assert(process.env.DISABLE_LORA_DOWNLOADS === '0', 'Nosana sets the runtime LoRA download env default');
    assert(
      shouldRecoverNosanaModelInventory(nosanaDefaults, 0),
      'default-cached Nosana workers recover when zero catalog files are verified',
    );
    assert(
      !shouldRecoverNosanaModelInventory(nosanaDefaults, 1),
      'Nosana keeps automatic downloads disabled when the installed catalog is fully verified',
    );
    assert(
      shouldRecoverNosanaModelInventory(nosanaDefaults, 1, 1),
      'default-cached Nosana workers repair corrupt files alongside verified catalog files',
    );
    const generalConfigUrl = `${nosanaDefaults.sogniHosts.api}/v1/worker/config/comfy`;
    assert(
      getWorkflowConfigurationUrl(nosanaDefaults.sogniHosts.api, true, 31) ===
        `${generalConfigUrl}?filter=minimax`,
      '31GB and larger Nosana GPUs use the reduced MiniMax workflow catalog',
    );
    assert(
      getWorkflowConfigurationUrl(nosanaDefaults.sogniHosts.api, true, 30) === generalConfigUrl,
      'Nosana GPUs below 31GB retain the general workflow catalog',
    );
    assert(
      getWorkflowConfigurationUrl(nosanaDefaults.sogniHosts.api, false, 32) === generalConfigUrl,
      'non-Nosana workers retain the general workflow catalog regardless of VRAM',
    );

    const nosanaOverrides = configFor(root, {
      NOSANA_GROUP_ID: 'test-nosana-group',
      DISABLE_AUTOMATIC_DOWNLOADS: '0',
      DISABLE_LORA_DOWNLOADS: 'false',
    });
    assert(!nosanaOverrides.disableAutomaticDownloads, 'Nosana preserves an explicit automatic-download override');
    assert(nosanaOverrides.enableLoraDownloads, 'Nosana preserves an explicit LoRA-download override');
    assert(
      !nosanaOverrides.nosanaDownloadOptOutWasDefaulted,
      'Nosana distinguishes an explicit workflow-model download policy',
    );
    assert(process.env.DISABLE_AUTOMATIC_DOWNLOADS === '0', 'Nosana does not replace the incoming automatic-download env value');
    assert(process.env.DISABLE_LORA_DOWNLOADS === 'false', 'Nosana does not replace the incoming LoRA-download env value');

    const explicitNosanaOptOut = configFor(root, {
      NOSANA_GROUP_ID: 'test-nosana-group',
      DISABLE_AUTOMATIC_DOWNLOADS: '1',
    });
    assert(
      !shouldRecoverNosanaModelInventory(explicitNosanaOptOut, 1, 1),
      'partial-cache recovery preserves an explicit Nosana automatic-download opt-out',
    );

    const workflowOptOut = configFor(root, { DISABLE_AUTOMATIC_DOWNLOADS: 'yes' });
    assert(workflowOptOut.disableAutomaticDownloads, 'workflow opt-out accepts yes');
    assert(!workflowOptOut.enableLoraDownloads, 'legacy workflow opt-out remains cached-only without an explicit LoRA override');

    const splitNosanaPolicy = configFor(root, {
      NOSANA_GROUP_ID: 'test-nosana-group',
      DISABLE_AUTOMATIC_DOWNLOADS: '1',
      DISABLE_LORA_DOWNLOADS: '0',
    });
    assert(splitNosanaPolicy.disableAutomaticDownloads, 'Nosana keeps workflow downloads disabled');
    assert(splitNosanaPolicy.enableLoraDownloads, 'Nosana explicitly enables runtime LoRA downloads');

    const selectiveOptOut = configFor(root, { DISABLE_LORA_DOWNLOADS: 'true' });
    assert(!selectiveOptOut.disableAutomaticDownloads, 'selective LoRA opt-out keeps workflow downloads enabled');
    assert(!selectiveOptOut.enableLoraDownloads, 'selective LoRA opt-out accepts true');

    const legacyOptOut = configFor(root, { ENABLE_LORA_DOWNLOADS: 'false' });
    assert(!legacyOptOut.enableLoraDownloads, 'legacy positive flag remains a compatible opt-out');

    const zeroCap = configFor(root, { MAX_MODEL_FOLDER_SIZE_GB: '0' });
    assert(zeroCap.disableAutomaticDownloads, 'zero model-folder cap disables automatic model downloads at policy level');
    assert(!zeroCap.enableLoraDownloads, 'zero model-folder cap disables runtime LoRA downloads');
    const negativeCap = configFor(root, { MAX_MODEL_FOLDER_SIZE_GB: '-1' });
    assert(negativeCap.disableAutomaticDownloads, 'negative model-folder cap fails closed instead of advertising downloads');
    assert(!negativeCap.enableLoraDownloads, 'negative model-folder cap also disables runtime LoRA downloads');
    const invalidCap = configFor(root, { MAX_MODEL_FOLDER_SIZE_GB: 'not-a-number' });
    assert(invalidCap.disableAutomaticDownloads, 'invalid model-folder cap fails closed instead of advertising downloads');
    assert(!invalidCap.enableLoraDownloads, 'invalid model-folder cap also disables runtime LoRA downloads');
    const cappedNosana = configFor(root, {
      NOSANA_GROUP_ID: 'test-nosana-group',
      MAX_MODEL_FOLDER_SIZE_GB: '0',
    });
    assert(
      !shouldRecoverNosanaModelInventory(cappedNosana, 1, 1),
      'Nosana recovery preserves a non-positive model-folder cap',
    );
    console.log('✓ environment flags produce one consistent download policy');

    const cachedPath = path.join(root, 'models', 'loras', 'realism_engine_krea2_v3.1.safetensors');
    fs.writeFileSync(cachedPath, Buffer.alloc(16));
    let verificationCalls = 0;
    const cachedOnlyManager = loraManager(selectiveOptOut, async () => {
      verificationCalls += 1;
      return { success: true };
    });
    const cached = await cachedOnlyManager.ensureLoraAvailable(
      'krea2_turbo_fp8_scaled',
      'krea2-realism-engine',
    );
    assert(cached.success, `cached LoRA remains usable: ${cached.error}`);
    assert(cached.paths.length === 1 && cached.paths[0] === cachedPath, 'cached LoRA returns its resolved local path');
    assert(
      verificationCalls === 1,
      'cached-only mode verifies a present file through the shared downloader without fetching it',
    );
    const filenames = await cachedOnlyManager.getLoraFilenames(
      'krea2_turbo_fp8_scaled',
      'krea2-realism-engine',
    );
    assert(filenames?.[0] === path.basename(cachedPath), 'cached-only mode still resolves logical IDs to filenames');
    console.log('✓ cached-only workers resolve and serve preinstalled LoRAs');

    const verifiedPayload = Buffer.from('verified catalog LoRA bytes\n');
    const corruptPayload = Buffer.from('corrupted catalog LoRA bytes');
    assert(
      verifiedPayload.length === corruptPayload.length,
      'same-size corrupt LoRA fixture is valid',
    );
    const verifiedSha = createHash('sha256').update(verifiedPayload).digest('hex');
    const integrityCatalog: LoraConfig = {
      loras: {
        integrity_model: [
          {
            loraId: 'integrity-lora',
            name: 'Integrity LoRA',
            description: 'inventory integrity fixture',
            files: [
              {
                tensorFile: 'integrity-lora.safetensors',
                destinationFolder: 'ComfyUI/models/loras',
                tensorDownload: 'https://invalid.example/integrity-lora.safetensors',
                bytes: verifiedPayload.length,
                bytesExact: true,
                sha256: verifiedSha,
              },
            ],
          },
        ],
      },
    };
    const integrityManager = new LoraManager(
      selectiveOptOut,
      { downloadFile: async () => ({ success: true }) } as unknown as ModelDownloadManager,
    );
    const catalogPath = path.join(root, 'models', 'loras', 'integrity-lora.safetensors');
    const customDir = path.join(root, 'models', 'loras', 'operator');
    const customPath = path.join(customDir, 'operator-custom.safetensors');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(catalogPath, verifiedPayload);
    fs.writeFileSync(customPath, Buffer.from('operator managed'));
    assert(
      integrityManager.listAdvertisableLocalLoraFilenames().length === 0,
      'socket LoRA inventory fails closed until the first authoritative catalog loads',
    );
    (integrityManager as unknown as { loraConfig: LoraConfig }).loraConfig = integrityCatalog;
    (integrityManager as unknown as { loraConfigFetchedAt: number }).loraConfigFetchedAt = Date.now();
    const verifiedCatalogFile = verifyFileIntegritySync(catalogPath, {
      expectedSize: verifiedPayload.length,
      expectedSizeExact: true,
      expectedSha256: verifiedSha,
    });
    assert(
      verifiedCatalogFile.valid && verifiedCatalogFile.verifiedFile,
      'catalog LoRA fixture is hash verified',
    );
    writeIntegrityMarkerSync(catalogPath, verifiedSha, verifiedCatalogFile.verifiedFile);
    const healthyInventory = integrityManager.listAdvertisableLocalLoraFilenames();
    assert(
      healthyInventory.includes(path.basename(catalogPath)),
      'integrity-valid cached catalog LoRA is advertised',
    );
    assert(
      healthyInventory.includes(path.basename(customPath)),
      'non-conflicting operator/custom LoRA is advertised after the catalog loads',
    );

    const corruptReplacement = `${catalogPath}.replacement`;
    fs.writeFileSync(corruptReplacement, corruptPayload);
    fs.renameSync(corruptReplacement, catalogPath);
    const corruptInventory = integrityManager.listAdvertisableLocalLoraFilenames();
    assert(
      !corruptInventory.includes(path.basename(catalogPath)),
      'same-size corrupt cached catalog LoRA is de-advertised despite its stale marker',
    );
    assert(
      corruptInventory.includes(path.basename(customPath)),
      'catalog corruption does not de-advertise operator/custom LoRAs',
    );
    const corruptWorkerInfo = workerInfoFor(selectiveOptOut, corruptInventory);
    assert(
      !(corruptWorkerInfo.loadedLoras as string[]).includes(path.basename(catalogPath)),
      'socket workerInfo does not advertise the cached corrupt catalog LoRA',
    );
    assert(
      (corruptWorkerInfo.loadedLoras as string[]).includes(path.basename(customPath)),
      'socket workerInfo continues to advertise the operator/custom LoRA',
    );
    console.log('✓ cached corrupt catalog LoRAs de-advertise while custom LoRAs remain visible');

    fs.unlinkSync(cachedPath);
    const missing = await cachedOnlyManager.ensureLoraAvailable(
      'krea2_turbo_fp8_scaled',
      'krea2-realism-engine',
    );
    assert(!missing.success, 'cached-only mode rejects a missing LoRA');
    assert(/downloads are disabled/.test(missing.error ?? ''), `missing-LoRA error explains policy: ${missing.error}`);
    assert(
      verificationCalls === 1,
      'cached-only mode does not invoke the downloader again for a missing file',
    );
    console.log('✓ missing LoRAs fail without any download attempt');

    const workerInfo = workerInfoFor(selectiveOptOut);
    assert(workerInfo.modelDownloadsEnabled === true, 'worker advertises workflow download capability independently');
    assert(workerInfo.loraDownloadsEnabled === false, 'worker advertises selective LoRA opt-out');
    const capacity = workerInfo.modelDownloadCapacity as {
      downloadHeadroomBytes?: number;
      availableBytes?: number;
      reserveBytes?: number;
    } | undefined;
    assert(capacity !== undefined, 'selective LoRA opt-out still reports workflow download storage');
    assert(
      capacity.downloadHeadroomBytes === Math.max(
        0,
        (capacity.availableBytes ?? 0) - (capacity.reserveBytes ?? 0),
      ),
      'selective LoRA opt-out does not falsely zero general model capacity',
    );
    assert(capacity.downloadHeadroomBytes > 0, 'selective LoRA opt-out retains positive storage headroom');

    const workflowOptOutInfo = workerInfoFor(workflowOptOut);
    assert(workflowOptOutInfo.modelDownloadsEnabled === false, 'workflow opt-out disables workflow downloads');
    assert(workflowOptOutInfo.loraDownloadsEnabled === false, 'legacy workflow opt-out remains fully cached-only');
    const splitNosanaInfo = workerInfoFor(splitNosanaPolicy);
    assert(splitNosanaInfo.modelDownloadsEnabled === false, 'Nosana advertises cached-only workflows');
    assert(splitNosanaInfo.loraDownloadsEnabled === true, 'Nosana advertises runtime LoRA capability independently');
    assert(
      ((splitNosanaInfo.modelDownloadCapacity as { downloadHeadroomBytes?: number } | undefined)
        ?.downloadHeadroomBytes ?? 0) > 0,
      'Nosana still reports download headroom available to runtime LoRAs',
    );

    const secondaryInfo = workerInfoFor(configFor(root, { GPU_INDEX: '1' }));
    assert(secondaryInfo.modelDownloadsEnabled === false, 'secondary workers never advertise workflow download capability');
    assert(secondaryInfo.loraDownloadsEnabled === true, 'secondary workers retain the existing runtime LoRA behavior');

    const remoteInfo = workerInfoFor(configFor(root, { COMFY_HOST: '10.0.0.2' }));
    assert(remoteInfo.modelDownloadsEnabled === false, 'remote-Comfy workers never advertise model download capability');
    assert(remoteInfo.loraDownloadsEnabled === false, 'remote-Comfy workers never advertise LoRA download capability');

    const modelChange = workerModelChangeFor(selectiveOptOut);
    assert(modelChange.modelDownloadsEnabled === true, 'workflow changes repeat model download capability');
    assert(modelChange.loraDownloadsEnabled === false, 'workflow changes repeat LoRA download policy');
    const changedCapacity = modelChange.modelDownloadCapacity as {
      downloadHeadroomBytes?: number;
      availableBytes?: number;
      reserveBytes?: number;
    } | undefined;
    assert(
      changedCapacity?.downloadHeadroomBytes === Math.max(
        0,
        (changedCapacity?.availableBytes ?? 0) - (changedCapacity?.reserveBytes ?? 0),
      ),
      'workflow changes refresh general download capacity without applying the LoRA opt-out to it',
    );
    console.log('✓ worker registration publishes model, LoRA, inventory, and capacity capabilities');

    console.log('\nAll LoRA download-policy checks passed.');
  } finally {
    restoreEnvironment();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  restoreEnvironment();
  console.error(error);
  process.exit(1);
});
