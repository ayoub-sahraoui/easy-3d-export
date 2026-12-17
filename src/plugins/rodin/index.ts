import type { ModelStatus, ModelVariant, NormalizedModel, TextureAsset, TextureRole } from '@/core/models/types';
import type { ProviderPlugin } from '../types';
import { isSafeAssetUrl, parseSignedUrlExpiry } from '../../core/security/url';
import { isRodinEndpoint, rodinUuidFromPageUrl } from './urls';
import { parseRodinTask } from './schema';

const RODIN_ORIGINS = ['https://hyper3d.ai', 'https://www.hyper3d.ai', 'https://api.hyper3d.com'];

function safeUrl(value: string | undefined): string | undefined {
  return value && isSafeAssetUrl(value) ? value : undefined;
}

function urlWithExt(value: string | undefined, ext: string): string | undefined {
  const safe = safeUrl(value);
  if (!safe) return undefined;
  try {
    return new URL(safe).pathname.toLowerCase().endsWith(ext) ? safe : undefined;
  } catch {
    return undefined;
  }
}

function imageExt(url: string): string {
  try {
    const m = /\.(png|jpe?g|webp)$/i.exec(new URL(url).pathname);
    return m ? m[1]!.toLowerCase() : 'jpg';
  } catch {
    return 'jpg';
  }
}

function textureAsset(
  taskId: string,
  key: string,
  role: TextureRole,
  rawUrl: string | undefined,
): TextureAsset | null {
  const url = safeUrl(rawUrl);
  if (!url) return null;
  const ext = imageExt(url);
  return {
    id: `${taskId}:tex-${key}`,
    role,
    url,
    filename: `Rodin_${taskId}_${key}.${ext}`,
    expiresAt: parseSignedUrlExpiry(url),
  };
}

export const rodinPlugin: ProviderPlugin = {
  id: 'rodin',
  displayName: 'Hyper3D Rodin',
  description: 'Detect Rodin models, preview geometry, and textures.',
  defaultEnabled: true,
  hostPermissions: [...RODIN_ORIGINS, 'https://file.hyper3d.com'].map((origin) => `${origin}/*`),
  detection: {
    matches: ['https://hyper3d.ai/*', 'https://www.hyper3d.ai/*'],
    isEndpoint: isRodinEndpoint,
  },
  pageRequest(url) {
    const id = rodinUuidFromPageUrl(url.href);
    return id ? {
      url: `https://api.hyper3d.com/api/task/card/${id}`, method: 'POST', body: '{}',
      loginMessage: 'This Rodin task requires your workspace login. Open its page and refresh it to detect the model.',
    } : undefined;
  },
  supportedOrigins: RODIN_ORIGINS,
  capabilities: {
    automaticDetection: true, localConversion: true, textures: true,
    originalDownload: true, supportedExports: ['original', 'glb', 'obj', 'fbx'],
  },
  matchesUrl(url) {
    return RODIN_ORIGINS.includes(url.origin);
  },
  modelIdFromPage: rodinUuidFromPageUrl,
  recognizesPayload(payload) { return !!parseRodinTask(payload); },
  normalize(payload, provenance): NormalizedModel | null {
    const task = parseRodinTask(payload);
    if (!task) return null;
    const id = task.task_uuid.toLowerCase();
    const info = task.model_preview_info;
    const glbUrl = urlWithExt(info?.model, '.glb');
    const drcUrl = urlWithExt(info?.preview_sdf, '.drc');
    const previewUrl = safeUrl(task.image_url) ?? safeUrl(task.card_poster_info?.preview_image);
    const status: ModelStatus = (glbUrl || drcUrl) ? 'succeeded' :
      /fail|error/i.test(task.user_state ?? task.step ?? '') ? 'failed' :
      task.pending_jobs?.length ? 'processing' : 'pending';
    const timestamp = task.generate_time ?? task.time;
    const at = timestamp ? Date.parse(timestamp) : NaN;

    const textures: TextureAsset[] = [
      textureAsset(id, 'diffuse', 'baseColor', info?.texture_diffuse),
      textureAsset(id, 'normal', 'normal', info?.texture_normal),
      textureAsset(id, 'pbr', 'roughness', info?.texture_pbr),
      textureAsset(id, 'shaded', 'unknown', info?.texture_shaded),
    ].filter((t): t is TextureAsset => t !== null);

    const previewAssets = previewUrl
      ? [{ id: `${id}:preview-image`, kind: 'preview' as const, format: 'webp', url: previewUrl }]
      : [];

    const variants: ModelVariant[] = [];
    if (glbUrl) {
      variants.push({
        id: `${id}:textured`,
        label: textures.length > 0 ? 'Textured Model' : 'Generated Model',
        kind: 'textured',
        status: 'succeeded',
        sourceTaskId: id,
        phase: task.step,
        textures,
        assets: [
          {
            id: `${id}:model`, kind: 'model' as const, format: 'glb', url: glbUrl,
            filename: `Rodin_${id}.glb`, expiresAt: parseSignedUrlExpiry(glbUrl),
          },
          ...previewAssets,
        ],
      });
    }
    if (drcUrl || variants.length === 0) {
      variants.push({
        id: `${id}:preview`,
        label: 'Preview geometry',
        kind: 'generated',
        status: drcUrl ? 'succeeded' : status,
        sourceTaskId: id,
        phase: task.step,
        textures: [],
        assets: [
          ...(drcUrl ? [{
            id: `${id}:geometry`, kind: 'model' as const, format: 'drc', url: drcUrl,
            filename: `Rodin_${id}.drc`, expiresAt: parseSignedUrlExpiry(drcUrl),
          }] : []),
          ...previewAssets,
        ],
      });
    }

    return {
      id, provider: 'rodin', name: `Rodin model ${id.slice(0, 8)}`, status,
      previewUrl, provenance,
      ...(Number.isFinite(at) ? { updatedAt: at } : {}),
      variants,
    };
  },
  mergeTask(existing, incoming) { return { ...existing, ...incoming }; },
  preferVariant(model) {
    return model.variants.find((v) => v.kind === 'textured' && v.assets.some((a) => a.kind === 'model'))
      ?? model.variants[0];
  },
  async resolveAssets(model) { return model; },
};
