import type {
  BlobMultipartUploadAdapter,
  BlobObjectAdapter,
  BlobStoreAdapter,
} from "./storage-contract";

/**
 * Cloudflare KV backed blob store used when no R2 bucket is bound.
 * Values are stored in 20 MiB chunks because KV limits one value to 25 MiB.
 */
const CHUNK_BYTES = 20 * 1024 * 1024;
const META_PREFIX = "note:blob:meta:";
const CHUNK_PREFIX = "note:blob:chunk:";
const UPLOAD_PREFIX = "note:blob:upload:";

type BlobMetadata = {
  size: number;
  chunks: number;
  chunkBytes: number;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  customMetadata?: Record<string, string>;
  uploaded: string;
  etag: string;
};

type BlobWriteOptions = {
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
    contentDisposition?: string;
  };
  customMetadata?: Record<string, string>;
};

const encoder = new TextEncoder();

const toBytes = async (value: unknown): Promise<Uint8Array> => {
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value).slice();
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  if (value instanceof ReadableStream) {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  throw new TypeError("Unsupported blob value type.");
};

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  const block = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += block) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + block));
  }
  return btoa(binary);
};

const fromBase64 = (value: string) => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const hex = (bytes: Uint8Array) => {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
};

const metadataFromOptions = (options?: BlobWriteOptions) => ({
  contentType: options?.httpMetadata?.contentType,
  cacheControl: options?.httpMetadata?.cacheControl,
  contentDisposition: options?.httpMetadata?.contentDisposition,
  customMetadata: options?.customMetadata,
});

export const createKvBlobStore = (namespace: KVNamespace): BlobStoreAdapter => {
  const readMetadata = async (key: string): Promise<BlobMetadata | null> => {
    const raw = await namespace.get(`${META_PREFIX}${key}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as BlobMetadata;
    } catch {
      return null;
    }
  };

  const writeObject = async (
    key: string,
    bytes: Uint8Array,
    options?: BlobWriteOptions,
  ) => {
    const chunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_BYTES));
    for (let index = 0; index < chunks; index += 1) {
      await namespace.put(
        `${CHUNK_PREFIX}${key}:${index}`,
        toBase64(bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)),
      );
    }
    for (let index = chunks; index < chunks + 2; index += 1) {
      const stale = await namespace.get(`${CHUNK_PREFIX}${key}:${index}`);
      if (stale === null) break;
      await namespace.delete(`${CHUNK_PREFIX}${key}:${index}`);
    }
    // TS 6 types Uint8Array over ArrayBufferLike; workerd accepts the view directly.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      bytes as unknown as BufferSource,
    );
    const metadata: BlobMetadata = {
      size: bytes.byteLength,
      chunks,
      chunkBytes: CHUNK_BYTES,
      ...metadataFromOptions(options),
      uploaded: new Date().toISOString(),
      etag: `"${hex(new Uint8Array(digest)).slice(0, 32)}"`,
    };
    await namespace.put(`${META_PREFIX}${key}`, JSON.stringify(metadata));
  };

  const resumeMultipartUpload = (
    objectKey: string,
    uploadId: string,
  ): BlobMultipartUploadAdapter => ({
    uploadId,
    async uploadPart(partNumber, value) {
      const bytes = await toBytes(value);
      await namespace.put(`${UPLOAD_PREFIX}${uploadId}:${partNumber}`, toBase64(bytes));
      const metaRaw = await namespace.get(`${UPLOAD_PREFIX}${uploadId}:meta`);
      const meta = metaRaw ? JSON.parse(metaRaw) as { parts: number } : { parts: 0 };
      meta.parts = Math.max(meta.parts, partNumber);
      await namespace.put(`${UPLOAD_PREFIX}${uploadId}:meta`, JSON.stringify(meta));
      return { partNumber, etag: `"${partNumber}-${bytes.byteLength}"` };
    },
    async complete(parts) {
      const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const pieces: Uint8Array[] = [];
      for (const part of ordered) {
        const raw = await namespace.get(`${UPLOAD_PREFIX}${uploadId}:${part.partNumber}`);
        if (!raw) throw new Error(`Missing multipart upload part ${part.partNumber}.`);
        pieces.push(fromBase64(raw));
      }
      const total = pieces.reduce((sum, item) => sum + item.byteLength, 0);
      const joined = new Uint8Array(total);
      let cursor = 0;
      for (const piece of pieces) {
        joined.set(piece, cursor);
        cursor += piece.byteLength;
      }
      const metaRaw = await namespace.get(`${UPLOAD_PREFIX}${uploadId}:meta`);
      const meta = metaRaw ? JSON.parse(metaRaw) as { options?: BlobWriteOptions } : {};
      await writeObject(objectKey, joined, meta.options);
      for (const part of ordered) {
        await namespace.delete(`${UPLOAD_PREFIX}${uploadId}:${part.partNumber}`);
      }
      await namespace.delete(`${UPLOAD_PREFIX}${uploadId}:meta`);
    },
    async abort() {
      const raw = await namespace.get(`${UPLOAD_PREFIX}${uploadId}:meta`);
      const count = raw ? Number((JSON.parse(raw) as { parts?: number }).parts ?? 0) : 0;
      for (let index = 1; index <= count; index += 1) {
        await namespace.delete(`${UPLOAD_PREFIX}${uploadId}:${index}`);
      }
      await namespace.delete(`${UPLOAD_PREFIX}${uploadId}:meta`);
    },
  });

  return {
    async get(objectKey, options): Promise<BlobObjectAdapter | null> {
      const metadata = await readMetadata(objectKey);
      if (!metadata) return null;
      const requested = options?.range;
      const offset = Math.min(Math.max(0, requested?.offset ?? 0), metadata.size);
      const length = Math.min(
        requested?.length ?? metadata.size - offset,
        metadata.size - offset,
      );
      const first = Math.floor(offset / metadata.chunkBytes);
      const last = Math.max(first, Math.ceil((offset + length) / metadata.chunkBytes) - 1);
      const pieces: Uint8Array[] = [];
      for (let index = first; index <= last; index += 1) {
        const raw = await namespace.get(`${CHUNK_PREFIX}${objectKey}:${index}`);
        if (!raw) throw new Error(`Missing blob chunk ${objectKey}:${index}.`);
        pieces.push(fromBase64(raw));
      }
      const joined = new Uint8Array(pieces.reduce((sum, item) => sum + item.byteLength, 0));
      let cursor = 0;
      for (const piece of pieces) {
        joined.set(piece, cursor);
        cursor += piece.byteLength;
      }
      const startInChunk = offset - first * metadata.chunkBytes;
      const body = joined.slice(startInChunk, startInChunk + length);
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        responseBlob: new Blob([body], { type: metadata.contentType }),
        size: metadata.size,
        range: requested ? { offset, length } : undefined,
        httpEtag: metadata.etag,
        uploaded: new Date(metadata.uploaded),
        writeHttpMetadata(headers) {
          if (metadata.contentType) headers.set("content-type", metadata.contentType);
          if (metadata.cacheControl) headers.set("cache-control", metadata.cacheControl);
          if (metadata.contentDisposition) headers.set("content-disposition", metadata.contentDisposition);
          headers.set("etag", metadata.etag);
        },
      } as BlobObjectAdapter;
    },
    async put(objectKey, value, options) {
      await writeObject(objectKey, await toBytes(value), options as BlobWriteOptions);
    },
    async createMultipartUpload(objectKey, options) {
      const uploadId = crypto.randomUUID();
      await namespace.put(
        `${UPLOAD_PREFIX}${uploadId}:meta`,
        JSON.stringify({ objectKey, parts: 0, options: metadataFromOptions(options as BlobWriteOptions) }),
      );
      return resumeMultipartUpload(objectKey, uploadId);
    },
    resumeMultipartUpload,
    async delete(objectKeys) {
      for (const objectKey of Array.isArray(objectKeys) ? objectKeys : [objectKeys]) {
        const metadata = await readMetadata(objectKey);
        const chunks = metadata?.chunks ?? 4096;
        for (let index = 0; index < chunks; index += 1) {
          await namespace.delete(`${CHUNK_PREFIX}${objectKey}:${index}`);
        }
        await namespace.delete(`${META_PREFIX}${objectKey}`);
      }
    },
  };
};
