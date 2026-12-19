import { randomUUID } from "crypto"
import path from "path"
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import type { StorageProvider, UploadFolder } from "./types"
import {
  assertUploadSize,
  contentTypeForExtension,
  normalizeRelative,
  resolveExtension,
} from "./validation"

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } }
  return (
    e.name === "NoSuchKey" ||
    e.Code === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.$metadata?.httpStatusCode === 404
  )
}

/**
 * Stores uploaded files in Neon Object Storage (S3-compatible) under:
 *
 *   <NEON_STORAGE_BUCKET>/<folder>/<uuid>.<ext>
 *
 * and exposes them publicly via path-style URLs:
 *
 *   <AWS_ENDPOINT_URL_S3>/<NEON_STORAGE_BUCKET>/<folder>/<uuid>.<ext>
 *
 * Also transparently recognises legacy `/uploads/<folder>/<uuid>.<ext>` paths
 * stored in Postgres before migration, so existing records resolve via
 * `/uploads/[...path]`, render in PDFs, and delete cleanly without rewriting DB rows.
 */
export class NeonStorageService implements StorageProvider {
  private client: S3Client | null = null

  private getEndpoint(): string {
    const endpoint = process.env.AWS_ENDPOINT_URL_S3?.trim()
    if (!endpoint) {
      throw new Error("Missing required environment variable: AWS_ENDPOINT_URL_S3")
    }
    return endpoint.replace(/\/+$/, "")
  }

  private getBucket(): string {
    return (process.env.NEON_STORAGE_BUCKET || "firstclass-uploads").trim()
  }

  private getBucketPrefix(): string {
    return `${this.getEndpoint()}/${this.getBucket()}/`
  }

  private getClient(): S3Client {
    if (this.client) return this.client

    const endpoint = this.getEndpoint()
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim()
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim()

    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        "Missing required environment variables: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY"
      )
    }

    this.client = new S3Client({
      region: process.env.AWS_REGION?.trim() || "ap-southeast-1",
      endpoint,
      // Neon Object Storage requires path-style addressing.
      forcePathStyle: true,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    })

    return this.client
  }

  async upload(file: File, folder: UploadFolder): Promise<string> {
    const safeFolder = normalizeRelative(folder)
    assertUploadSize(file)
    const ext = await resolveExtension(file)

    const relativePath = path.posix.join(safeFolder, `${randomUUID()}${ext}`)
    const body = Buffer.from(await file.arrayBuffer())

    // Note: Do NOT pass ACL — Neon Object Storage does not support S3 ACLs;
    // visibility is configured at the bucket level (public_read).
    await this.getClient().send(
      new PutObjectCommand({
        Bucket: this.getBucket(),
        Key: relativePath,
        Body: body,
        ContentType: contentTypeForExtension(ext),
        CacheControl: "public, max-age=31536000, immutable",
      })
    )

    return relativePath
  }

  async delete(stored: string | null | undefined): Promise<void> {
    const relativePath = this.toRelativePath(stored)
    // Not ours (an externally hosted URL pasted in before uploads existed).
    if (!relativePath) return

    try {
      await this.getClient().send(
        new DeleteObjectCommand({
          Bucket: this.getBucket(),
          Key: relativePath,
        })
      )
    } catch (err: unknown) {
      if (isNotFoundError(err)) return
      throw err
    }
  }

  getPublicUrl(relativePath: string | null | undefined): string | null {
    if (!relativePath) return null
    const value = relativePath.trim()
    if (!value) return null

    if (value.startsWith("/uploads/")) {
      const clean = value.slice("/uploads/".length).replace(/^\/+/, "")
      return `${this.getBucketPrefix()}${clean}`
    }
    // Already absolute — pass through so external image URLs keep resolving.
    if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
      return value
    }
    const clean = value.replace(/^\/+/, "")
    return `${this.getBucketPrefix()}${clean}`
  }

  async read(relativePath: string): Promise<Buffer | null> {
    const key = normalizeRelative(relativePath)
    try {
      const response = await this.getClient().send(
        new GetObjectCommand({
          Bucket: this.getBucket(),
          Key: key,
        })
      )
      if (!response.Body) return null
      return Buffer.from(await response.Body.transformToByteArray())
    } catch (err: unknown) {
      if (isNotFoundError(err)) return null
      throw err
    }
  }

  /**
   * Map a stored value back to its S3 object key, or null when it belongs to an
   * external host. Handles:
   * - Full Neon Object Storage URLs (`<endpoint>/<bucket>/<key>`)
   * - Legacy app-relative `/uploads/<key>` URLs (and optional `NEXT_PUBLIC_UPLOADS_BASE_URL`)
   * - Bare relative keys (`<folder>/<uuid>.<ext>`)
   */
  toRelativePath(stored: string | null | undefined): string | null {
    if (!stored) return null

    let value = stored.trim()
    const bucketPrefix = this.getBucketPrefix()
    if (value.startsWith(bucketPrefix)) {
      value = value.slice(bucketPrefix.length)
    } else {
      const legacyBase = (process.env.NEXT_PUBLIC_UPLOADS_BASE_URL || "").replace(/\/+$/, "")
      if (legacyBase && value.startsWith(legacyBase)) {
        value = value.slice(legacyBase.length)
      }
      // Any remaining absolute URL points at someone else's server.
      if (/^https?:\/\//i.test(value)) return null

      if (value.startsWith("/uploads/")) value = value.slice("/uploads/".length)
      else if (value.startsWith("/")) return null
    }

    try {
      return normalizeRelative(value)
    } catch {
      return null
    }
  }
}
