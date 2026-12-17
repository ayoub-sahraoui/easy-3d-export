/**
 * FBX Binary 7.4 exporter (standalone `.fbx` file with embedded textures).
 *
 * Writes standard Kaydara FBX Binary 7400 (compatible with Blender, Unity,
 * Unreal Engine, Maya, 3ds Max, and Three.js FBXLoader). Reads the decoded
 * GLB directly, applies node world transforms, preserves vertex normals,
 * UVs (V-flipped to FBX bottom-left origin), materials, and embeds diffuse
 * textures as `Video` `Content` blocks.
 */

import { ModelError } from '@/core/errors';
import type {
  DecodedModel,
  ExportOptions,
  ExportResult,
  ModelExporter,
} from '@/core/models/types';
import { parseGlb } from '@/conversion/glb/container';
import { AccessorReader } from '@/conversion/gltf/accessors';
import { collectSceneMeshes, normalMatrix, transformPoint } from '@/conversion/gltf/scene';
import { sniffImageMime } from '@/conversion/glb/texture-embed';

/* ------------------------------------------------------------------ */
/* Minimal FBX Binary 7.4 writer                                       */
/* ------------------------------------------------------------------ */

type FbxProp =
  | { t: 'C'; v: boolean }
  | { t: 'Y'; v: number }
  | { t: 'I'; v: number }
  | { t: 'F'; v: number }
  | { t: 'D'; v: number }
  | { t: 'L'; v: bigint | number }
  | { t: 'S'; v: string }
  | { t: 'R'; v: Uint8Array }
  | { t: 'd'; v: Float64Array }
  | { t: 'i'; v: Int32Array };

interface FbxNode {
  name: string;
  props?: FbxProp[];
  children?: FbxNode[];
}

const FBX_MAGIC = new TextEncoder().encode('Kaydara FBX Binary  \0');
const FBX_VERSION = 7400;
const NULL_RECORD = new Uint8Array(13);
const FOOTER_ID = new Uint8Array([
  0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66,
  0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e,
]);
const FOOTER_MAGIC = new Uint8Array([
  0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e,
  0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b,
]);

const textEncoder = new TextEncoder();

class ByteBuilder {
  private buf: Uint8Array;
  private view: DataView;
  length = 0;

  constructor(initialCapacity = 65536) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < needed) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.length++] = v & 0xff;
  }

  i16(v: number): void {
    this.ensure(2);
    this.view.setInt16(this.length, v, true);
    this.length += 2;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.length, v, true);
    this.length += 4;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.length, v >>> 0, true);
    this.length += 4;
  }

  patchU32(offset: number, v: number): void {
    this.view.setUint32(offset, v >>> 0, true);
  }

  f32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.length, v, true);
    this.length += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.length, v, true);
    this.length += 8;
  }

  i64(v: bigint | number): void {
    this.ensure(8);
    this.view.setBigInt64(this.length, typeof v === 'bigint' ? v : BigInt(Math.trunc(v)), true);
    this.length += 8;
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.byteLength);
    this.buf.set(data, this.length);
    this.length += data.byteLength;
  }

  zeros(count: number): void {
    if (count <= 0) return;
    this.ensure(count);
    this.buf.fill(0, this.length, this.length + count);
    this.length += count;
  }

  toArrayBuffer(): ArrayBuffer {
    return this.buf.slice(0, this.length).buffer;
  }
}

function writeProp(out: ByteBuilder, p: FbxProp): void {
  out.u8(p.t.charCodeAt(0));
  switch (p.t) {
    case 'C':
      out.u8(p.v ? 1 : 0);
      break;
    case 'Y':
      out.i16(p.v);
      break;
    case 'I':
      out.i32(p.v);
      break;
    case 'F':
      out.f32(p.v);
      break;
    case 'D':
      out.f64(p.v);
      break;
    case 'L':
      out.i64(p.v);
      break;
    case 'S': {
      const encoded = textEncoder.encode(p.v);
      out.u32(encoded.byteLength);
      out.bytes(encoded);
      break;
    }
    case 'R':
      out.u32(p.v.byteLength);
      out.bytes(p.v);
      break;
    case 'd': {
      const byteLen = p.v.byteLength;
      out.u32(p.v.length);
      out.u32(0); // uncompressed
      out.u32(byteLen);
      out.bytes(new Uint8Array(p.v.buffer, p.v.byteOffset, byteLen));
      break;
    }
    case 'i': {
      const byteLen = p.v.byteLength;
      out.u32(p.v.length);
      out.u32(0); // uncompressed
      out.u32(byteLen);
      out.bytes(new Uint8Array(p.v.buffer, p.v.byteOffset, byteLen));
      break;
    }
  }
}

function writeNode(out: ByteBuilder, node: FbxNode): void {
  const nameBytes = textEncoder.encode(node.name);
  const props = node.props ?? [];
  const children = node.children;

  const endOffsetPos = out.length;
  out.u32(0); // EndOffset placeholder
  out.u32(props.length);
  const propLenPos = out.length;
  out.u32(0); // PropertyListLen placeholder
  out.u8(nameBytes.byteLength);
  out.bytes(nameBytes);

  const propsStart = out.length;
  for (const p of props) writeProp(out, p);
  out.patchU32(propLenPos, out.length - propsStart);

  if (children !== undefined) {
    for (const child of children) writeNode(out, child);
    out.bytes(NULL_RECORD);
  }

  out.patchU32(endOffsetPos, out.length);
}

function serializeFbx(roots: FbxNode[]): ArrayBuffer {
  const out = new ByteBuilder();
  out.bytes(FBX_MAGIC);
  out.u8(0x1a);
  out.u8(0x00);
  out.u32(FBX_VERSION);

  for (const root of roots) writeNode(out, root);
  out.bytes(NULL_RECORD);

  // Standard FBX 7.4 footer
  out.bytes(FOOTER_ID);
  const pad = ((out.length + 15) & ~15) - out.length;
  out.zeros(pad === 0 ? 16 : pad);
  out.zeros(4);
  out.u32(FBX_VERSION);
  out.zeros(120);
  out.bytes(FOOTER_MAGIC);

  return out.toArrayBuffer();
}

/* ------------------------------------------------------------------ */
/* FBX prop helpers                                                    */
/* ------------------------------------------------------------------ */

const S = (v: string): FbxProp => ({ t: 'S', v });
const I = (v: number): FbxProp => ({ t: 'I', v });
const D = (v: number): FbxProp => ({ t: 'D', v });
const L = (v: number | bigint): FbxProp => ({ t: 'L', v });
const C = (v: boolean): FbxProp => ({ t: 'C', v });
const R = (v: Uint8Array): FbxProp => ({ t: 'R', v });
const DA = (v: Float64Array): FbxProp => ({ t: 'd', v });
const IA = (v: Int32Array): FbxProp => ({ t: 'i', v });

function prop70(name: string, type1: string, type2: string, flags: string, ...values: FbxProp[]): FbxNode {
  return { name: 'P', props: [S(name), S(type1), S(type2), S(flags), ...values] };
}

function cleanName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? fallback)
    .replace(/[\x00-\x1f]+/g, '_')
    .replace(/[^\w.-]/g, '_')
    .slice(0, 60);
  return cleaned || fallback;
}

function extForMime(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    default:
      return 'bin';
  }
}

/* ------------------------------------------------------------------ */
/* Exporter implementation                                             */
/* ------------------------------------------------------------------ */

interface TextureData {
  name: string;
  filename: string;
  bytes: Uint8Array;
}

interface MaterialInfo {
  id: number;
  name: string;
  kd: [number, number, number];
  texture?: TextureData & { texId: number; videoId: number };
}

export const fbxExporter: ModelExporter = {
  format: 'fbx',
  label: 'FBX',
  capabilities: {
    geometry: true,
    uv: true,
    textures: true,
    materials: true,
    animation: false,
    vertexColors: false,
  },
  async export(model: DecodedModel, options: ExportOptions): Promise<ExportResult> {
    const warnings: string[] = [...model.warnings];
    const parsed = parseGlb(model.glb);
    const reader = new AccessorReader(parsed);
    const { meshes: sceneMeshes, warnings: sceneWarnings } = collectSceneMeshes(parsed);
    warnings.push(...sceneWarnings);

    const json = parsed.json;
    const materials = json.materials ?? [];

    let nextId = 1000000;
    const allocId = () => ++nextId;

    // Collect used materials + resolve embedded textures
    const usedMaterialIndices = new Set<number>();
    let anyPrimitiveUnmaterialized = false;
    let anyUv = false;
    for (const sm of sceneMeshes) {
      for (const p of sm.mesh.primitives) {
        if (p.attributes.TEXCOORD_0 !== undefined) anyUv = true;
        if (p.material !== undefined) usedMaterialIndices.add(p.material);
        else anyPrimitiveUnmaterialized = true;
      }
    }

    const imageBytesCache = new Map<number, { bytes: Uint8Array; mime: string } | null>();
    const imageForTexture = (texIndex: number): { bytes: Uint8Array; mime: string } | null => {
      const tex = json.textures?.[texIndex];
      if (!tex || tex.source === undefined) return null;
      const img = json.images?.[tex.source];
      if (!img || img.bufferView === undefined) return null;
      if (!imageBytesCache.has(tex.source)) {
        const bv = json.bufferViews?.[img.bufferView];
        if (!bv) {
          imageBytesCache.set(tex.source, null);
        } else {
          const off = bv.byteOffset ?? 0;
          const len = bv.byteLength;
          const slice = parsed.bin.slice(off, off + len);
          const mime = img.mimeType || sniffImageMime(slice.buffer) || 'image/png';
          imageBytesCache.set(tex.source, { bytes: slice, mime });
        }
      }
      return imageBytesCache.get(tex.source) ?? null;
    };

    const materialInfos: MaterialInfo[] = [];
    const matInfoByGlbIndex = new Map<number, MaterialInfo>();

    for (const matIndex of usedMaterialIndices) {
      const mat = materials[matIndex];
      const name = cleanName(mat?.name, `material_${matIndex + 1}`);
      const factor = mat?.pbrMetallicRoughness?.baseColorFactor;
      const kd: [number, number, number] = [factor?.[0] ?? 1, factor?.[1] ?? 1, factor?.[2] ?? 1];
      let texture: MaterialInfo['texture'];
      if (options.includeTextures && mat?.pbrMetallicRoughness?.baseColorTexture) {
        const img = imageForTexture(mat.pbrMetallicRoughness.baseColorTexture.index);
        if (img) {
          const texName = `texture_${matIndex}`;
          texture = {
            name: texName,
            filename: `${texName}.${extForMime(img.mime)}`,
            bytes: img.bytes,
            texId: allocId(),
            videoId: allocId(),
          };
        }
      }
      const info: MaterialInfo = { id: allocId(), name, kd, texture };
      materialInfos.push(info);
      matInfoByGlbIndex.set(matIndex, info);
    }

    let defaultMatInfo: MaterialInfo | undefined;
    if (anyPrimitiveUnmaterialized || materialInfos.length === 0) {
      defaultMatInfo = { id: allocId(), name: 'model_default', kd: [1, 1, 1] };
      materialInfos.push(defaultMatInfo);
    }

    // Attach external textures when materials lack embedded textures
    const externals = (options.includeTextures ? options.textures ?? [] : []).filter(
      (t) => sniffImageMime(t.bytes) === t.mimeType,
    );
    if (externals.length > 0 && !anyUv) {
      warnings.push('The model has no UV coordinates, so textures were not attached to the FBX.');
    } else if (externals.length > 0) {
      const untextured = materialInfos.filter((m) => !m.texture);
      if (untextured.length > 0 && (externals.length === 1 || externals.length === untextured.length)) {
        untextured.forEach((m, i) => {
          const extTex = externals.length === 1 ? externals[0]! : externals[i]!;
          const texName = cleanName(extTex.name.replace(/\.[a-z0-9]+$/i, ''), `texture_${i}`);
          m.texture = {
            name: texName,
            filename: `${texName}.${extForMime(extTex.mimeType)}`,
            bytes: new Uint8Array(extTex.bytes),
            texId: allocId(),
            videoId: allocId(),
          };
        });
        warnings.push('Attached external texture(s) to material(s) that had none.');
      } else if (untextured.length > 0) {
        warnings.push(
          `${externals.length} external textures for ${untextured.length} untextured materials — ambiguous, none attached.`,
        );
      }
    }

    // Build Geometry + Model nodes per triangle primitive
    const geometryNodes: FbxNode[] = [];
    const modelNodes: FbxNode[] = [];
    const connections: FbxNode[] = [];

    let totalTriangles = 0;
    let skippedModes = 0;
    let skinnedWarned = false;
    let meshIdx = 0;

    for (const sm of sceneMeshes) {
      if (sm.skinned && !skinnedWarned) {
        skinnedWarned = true;
        warnings.push('The model is skinned; FBX export uses the bind-pose transforms.');
      }
      const nMat = normalMatrix(sm.worldMatrix);

      for (const primitive of sm.mesh.primitives) {
        if (primitive.mode !== undefined && primitive.mode !== 4) {
          skippedModes++;
          continue;
        }
        const positions = reader.readFloats(primitive.attributes.POSITION);
        if (!positions) continue;
        const normals = reader.readFloats(primitive.attributes.NORMAL);
        const uvs = reader.readFloats(primitive.attributes.TEXCOORD_0);
        const indices = reader.readIndices(primitive.indices);

        const vertexCount = positions.length / 3;
        const faceCount = Math.floor((indices ? indices.length : vertexCount) / 3);
        if (faceCount === 0) continue;

        const vertices = new Float64Array(vertexCount * 3);
        for (let i = 0; i < vertexCount; i++) {
          const p = transformPoint(sm.worldMatrix, [
            positions[i * 3]!,
            positions[i * 3 + 1]!,
            positions[i * 3 + 2]!,
          ]);
          vertices[i * 3] = p[0];
          vertices[i * 3 + 1] = p[1];
          vertices[i * 3 + 2] = p[2];
        }

        const polyVertexIndex = new Int32Array(faceCount * 3);
        const polyNormals = normals ? new Float64Array(faceCount * 9) : null;
        const uvIndices = uvs ? new Int32Array(faceCount * 3) : null;

        for (let f = 0; f < faceCount; f++) {
          const i0 = indices ? indices[f * 3]! : f * 3;
          const i1 = indices ? indices[f * 3 + 1]! : f * 3 + 1;
          const i2 = indices ? indices[f * 3 + 2]! : f * 3 + 2;
          if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
            throw new ModelError('MODEL_DECODE_FAILED', { detail: 'face index exceeds vertex count' });
          }
          polyVertexIndex[f * 3] = i0;
          polyVertexIndex[f * 3 + 1] = i1;
          polyVertexIndex[f * 3 + 2] = ~i2; // FBX end-of-polygon marker

          if (polyNormals && normals) {
            const tri = [i0, i1, i2];
            for (let c = 0; c < 3; c++) {
              const vi = tri[c]!;
              let x = nMat[0]! * normals[vi * 3]! + nMat[4]! * normals[vi * 3 + 1]! + nMat[8]! * normals[vi * 3 + 2]!;
              let y = nMat[1]! * normals[vi * 3]! + nMat[5]! * normals[vi * 3 + 1]! + nMat[9]! * normals[vi * 3 + 2]!;
              let z = nMat[2]! * normals[vi * 3]! + nMat[6]! * normals[vi * 3 + 1]! + nMat[10]! * normals[vi * 3 + 2]!;
              const len = Math.hypot(x, y, z);
              if (len > 1e-9) {
                x /= len;
                y /= len;
                z /= len;
              }
              const base = f * 9 + c * 3;
              polyNormals[base] = x;
              polyNormals[base + 1] = y;
              polyNormals[base + 2] = z;
            }
          }
          if (uvIndices) {
            uvIndices[f * 3] = i0;
            uvIndices[f * 3 + 1] = i1;
            uvIndices[f * 3 + 2] = i2;
          }
        }

        const geomId = allocId();
        const modelId = allocId();
        const partName = cleanName(sm.name, `mesh_${++meshIdx}`) + (sm.mesh.primitives.length > 1 ? `_${meshIdx}` : '');

        const geomChildren: FbxNode[] = [
          { name: 'Vertices', props: [DA(vertices)] },
          { name: 'PolygonVertexIndex', props: [IA(polyVertexIndex)] },
          { name: 'GeometryVersion', props: [I(124)] },
        ];

        const layerRefs: FbxNode[] = [];

        if (polyNormals) {
          geomChildren.push({
            name: 'LayerElementNormal',
            props: [I(0)],
            children: [
              { name: 'Version', props: [I(101)] },
              { name: 'Name', props: [S('')] },
              { name: 'MappingInformationType', props: [S('ByPolygonVertex')] },
              { name: 'ReferenceInformationType', props: [S('Direct')] },
              { name: 'Normals', props: [DA(polyNormals)] },
            ],
          });
          layerRefs.push({
            name: 'LayerElement',
            children: [
              { name: 'Type', props: [S('LayerElementNormal')] },
              { name: 'TypedIndex', props: [I(0)] },
            ],
          });
        }

        if (uvs && uvIndices) {
          const uvCount = uvs.length / 2;
          const fbxUvs = new Float64Array(uvCount * 2);
          for (let i = 0; i < uvCount; i++) {
            fbxUvs[i * 2] = uvs[i * 2]!;
            fbxUvs[i * 2 + 1] = 1 - uvs[i * 2 + 1]!; // glTF top-left → FBX bottom-left
          }
          geomChildren.push({
            name: 'LayerElementUV',
            props: [I(0)],
            children: [
              { name: 'Version', props: [I(101)] },
              { name: 'Name', props: [S('UVMap')] },
              { name: 'MappingInformationType', props: [S('ByPolygonVertex')] },
              { name: 'ReferenceInformationType', props: [S('IndexToDirect')] },
              { name: 'UV', props: [DA(fbxUvs)] },
              { name: 'UVIndex', props: [IA(uvIndices)] },
            ],
          });
          layerRefs.push({
            name: 'LayerElement',
            children: [
              { name: 'Type', props: [S('LayerElementUV')] },
              { name: 'TypedIndex', props: [I(0)] },
            ],
          });
        }

        geomChildren.push({
          name: 'LayerElementMaterial',
          props: [I(0)],
          children: [
            { name: 'Version', props: [I(101)] },
            { name: 'Name', props: [S('')] },
            { name: 'MappingInformationType', props: [S('AllSame')] },
            { name: 'ReferenceInformationType', props: [S('IndexToDirect')] },
            { name: 'Materials', props: [IA(new Int32Array([0]))] },
          ],
        });
        layerRefs.push({
          name: 'LayerElement',
          children: [
            { name: 'Type', props: [S('LayerElementMaterial')] },
            { name: 'TypedIndex', props: [I(0)] },
          ],
        });

        geomChildren.push({
          name: 'Layer',
          props: [I(0)],
          children: [{ name: 'Version', props: [I(100)] }, ...layerRefs],
        });

        geometryNodes.push({
          name: 'Geometry',
          props: [L(geomId), S(`${partName}\x00\x01Geometry`), S('Mesh')],
          children: geomChildren,
        });

        modelNodes.push({
          name: 'Model',
          props: [L(modelId), S(`${partName}\x00\x01Model`), S('Mesh')],
          children: [
            { name: 'Version', props: [I(232)] },
            {
              name: 'Properties70',
              children: [
                prop70('Lcl Translation', 'Lcl Translation', '', 'A', D(0), D(0), D(0)),
                prop70('Lcl Rotation', 'Lcl Rotation', '', 'A', D(0), D(0), D(0)),
                prop70('Lcl Scaling', 'Lcl Scaling', '', 'A', D(1), D(1), D(1)),
              ],
            },
            { name: 'Shading', props: [C(true)] },
            { name: 'Culling', props: [S('CullingOff')] },
          ],
        });

        const matInfo =
          (primitive.material !== undefined ? matInfoByGlbIndex.get(primitive.material) : undefined) ??
          defaultMatInfo ??
          materialInfos[0]!;

        connections.push(
          { name: 'C', props: [S('OO'), L(modelId), L(0)] },
          { name: 'C', props: [S('OO'), L(geomId), L(modelId)] },
          { name: 'C', props: [S('OO'), L(matInfo.id), L(modelId)] },
        );

        totalTriangles += faceCount;
      }
    }

    if (totalTriangles === 0) {
      throw new ModelError('EXPORT_FAILED', { message: 'No triangle geometry could be written to the FBX file.' });
    }
    if (skippedModes > 0) {
      warnings.push(`${skippedModes} non-triangle primitive(s) were skipped (FBX export writes triangle meshes).`);
    }
    if (!model.stats.hasNormals) {
      warnings.push('No vertex normals were present; imported meshes may look faceted until normals are recomputed.');
    }

    // Build Material, Texture, and Video nodes
    const materialNodes: FbxNode[] = [];
    const textureNodes: FbxNode[] = [];
    const videoNodes: FbxNode[] = [];

    for (const mat of materialInfos) {
      materialNodes.push({
        name: 'Material',
        props: [L(mat.id), S(`${mat.name}\x00\x01Material`), S('')],
        children: [
          { name: 'Version', props: [I(102)] },
          { name: 'ShadingModel', props: [S('phong')] },
          { name: 'MultiLayer', props: [I(0)] },
          {
            name: 'Properties70',
            children: [
              prop70('DiffuseColor', 'Color', '', 'A', D(mat.kd[0]), D(mat.kd[1]), D(mat.kd[2])),
              prop70('DiffuseFactor', 'Number', '', 'A', D(1)),
              prop70('EmissiveColor', 'Color', '', 'A', D(0), D(0), D(0)),
              prop70('SpecularColor', 'Color', '', 'A', D(0.2), D(0.2), D(0.2)),
              prop70('Opacity', 'Number', '', 'A', D(1)),
            ],
          },
        ],
      });

      if (mat.texture) {
        const tex = mat.texture;
        videoNodes.push({
          name: 'Video',
          props: [L(tex.videoId), S(`${tex.name}\x00\x01Video`), S('Clip')],
          children: [
            { name: 'Type', props: [S('Clip')] },
            {
              name: 'Properties70',
              children: [prop70('Path', 'KString', 'XRefUrl', '', S(tex.filename))],
            },
            { name: 'UseMipMap', props: [I(0)] },
            { name: 'Filename', props: [S(tex.filename)] },
            { name: 'RelativeFilename', props: [S(tex.filename)] },
            { name: 'Content', props: [R(tex.bytes)] },
          ],
        });

        textureNodes.push({
          name: 'Texture',
          props: [L(tex.texId), S(`${tex.name}\x00\x01Texture`), S('')],
          children: [
            { name: 'Type', props: [S('TextureVideoClip')] },
            { name: 'Version', props: [I(202)] },
            { name: 'TextureName', props: [S(`${tex.name}\x00\x01Texture`)] },
            {
              name: 'Properties70',
              children: [
                prop70('UVSet', 'KString', '', '', S('UVMap')),
                prop70('UseMaterial', 'bool', '', '', I(1)),
              ],
            },
            { name: 'Media', props: [S(`${tex.name}\x00\x01Video`)] },
            { name: 'FileName', props: [S(tex.filename)] },
            { name: 'RelativeFilename', props: [S(tex.filename)] },
            { name: 'ModelUVTranslation', props: [D(0), D(0)] },
            { name: 'ModelUVScaling', props: [D(1), D(1)] },
            { name: 'Texture_Alpha_Source', props: [S('None')] },
            { name: 'Cropping', props: [I(0), I(0), I(0), I(0)] },
          ],
        });

        connections.push(
          { name: 'C', props: [S('OP'), L(tex.texId), L(mat.id), S('DiffuseColor')] },
          { name: 'C', props: [S('OO'), L(tex.videoId), L(tex.texId)] },
        );
      }
    }

    const totalObjects =
      1 + geometryNodes.length + modelNodes.length + materialNodes.length + textureNodes.length + videoNodes.length;

    const definitionsChildren: FbxNode[] = [
      { name: 'Version', props: [I(100)] },
      { name: 'Count', props: [I(totalObjects)] },
      { name: 'ObjectType', props: [S('GlobalSettings')], children: [{ name: 'Count', props: [I(1)] }] },
      { name: 'ObjectType', props: [S('Geometry')], children: [{ name: 'Count', props: [I(geometryNodes.length)] }] },
      { name: 'ObjectType', props: [S('Model')], children: [{ name: 'Count', props: [I(modelNodes.length)] }] },
      { name: 'ObjectType', props: [S('Material')], children: [{ name: 'Count', props: [I(materialNodes.length)] }] },
    ];
    if (textureNodes.length > 0) {
      definitionsChildren.push({
        name: 'ObjectType',
        props: [S('Texture')],
        children: [{ name: 'Count', props: [I(textureNodes.length)] }],
      });
    }
    if (videoNodes.length > 0) {
      definitionsChildren.push({
        name: 'ObjectType',
        props: [S('Video')],
        children: [{ name: 'Count', props: [I(videoNodes.length)] }],
      });
    }

    const fbxRoots: FbxNode[] = [
      {
        name: 'FBXHeaderExtension',
        children: [
          { name: 'FBXHeaderVersion', props: [I(1003)] },
          { name: 'FBXVersion', props: [I(FBX_VERSION)] },
          { name: 'Creator', props: [S('Easy 3D Export')] },
        ],
      },
      {
        name: 'GlobalSettings',
        children: [
          { name: 'Version', props: [I(1000)] },
          {
            name: 'Properties70',
            children: [
              prop70('UpAxis', 'int', 'Integer', '', I(1)),
              prop70('UpAxisSign', 'int', 'Integer', '', I(1)),
              prop70('FrontAxis', 'int', 'Integer', '', I(2)),
              prop70('FrontAxisSign', 'int', 'Integer', '', I(1)),
              prop70('CoordAxis', 'int', 'Integer', '', I(0)),
              prop70('CoordAxisSign', 'int', 'Integer', '', I(1)),
              prop70('OriginalUpAxis', 'int', 'Integer', '', I(1)),
              prop70('OriginalUpAxisSign', 'int', 'Integer', '', I(1)),
              prop70('UnitScaleFactor', 'double', 'Number', '', D(100)),
              prop70('OriginalUnitScaleFactor', 'double', 'Number', '', D(100)),
            ],
          },
        ],
      },
      {
        name: 'Documents',
        children: [
          { name: 'Count', props: [I(1)] },
          {
            name: 'Document',
            props: [L(allocId()), S(''), S('Scene')],
            children: [
              {
                name: 'Properties70',
                children: [prop70('SourceObject', 'object', '', '')],
              },
              { name: 'RootNode', props: [L(0)] },
            ],
          },
        ],
      },
      { name: 'References', children: [] },
      { name: 'Definitions', children: definitionsChildren },
      {
        name: 'Objects',
        children: [
          ...geometryNodes,
          ...modelNodes,
          ...materialNodes,
          ...textureNodes,
          ...videoNodes,
        ],
      },
      { name: 'Connections', children: connections },
    ];

    const data = serializeFbx(fbxRoots);
    return {
      format: 'fbx',
      filename: `${options.basename}.fbx`,
      data,
      mimeType: 'application/octet-stream',
      files: [{ path: `${options.basename}.fbx`, mimeType: 'application/octet-stream', byteLength: data.byteLength }],
      packaged: false,
      warnings,
      stats: {
        ...model.stats,
        triangles: totalTriangles,
        hasTextures: materialInfos.some((m) => !!m.texture),
      },
    };
  },
};
