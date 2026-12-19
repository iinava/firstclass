import path from "path"
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "./types"

/**
 * Extensions we are willing to store, mapped to the MIME types we expect.
 *
 * This is an allow-list on purpose. The extension comes from an
 * attacker-controlled filename, so without it someone could store `.svg`
 * (script-bearing, served same-origin) or `.html` and get stored XSS.
 */
export const ALLOWED_TYPES: Record<string, readonly string[]> = {
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
  ".gif": ["image/gif"],
  ".avif": ["image/avif"],
  ".bmp": ["image/bmp", "image/x-ms-bmp"],
  ".pdf": ["application/pdf"],
}

/** MIME type -> canonical extension, for uploads with a missing/odd filename. */
export const EXTENSION_FOR_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
  "application/pdf": ".pdf",
}

/** Extension -> canonical Content-Type header when uploading or serving. */
export const CONTENT_TYPE_FOR_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
}

/** Thrown for problems the user can fix — surfaced verbatim in the UI. */
export class UploadValidationError extends Error {}

/**
 * Magic-byte check for each allowed extension, so a forged multipart upload
 * (real bytes don't match the claimed filename/MIME type) is rejected before
 * it's stored.
 */
export function matchesFileSignature(ext: string, header: Buffer): boolean {
  switch (ext) {
    case ".png":
      return (
        header.length >= 4 &&
        header[0] === 0x89 &&
        header[1] === 0x50 &&
        header[2] === 0x4e &&
        header[3] === 0x47
      )
    case ".jpg":
    case ".jpeg":
      return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
    case ".webp":
      return (
        header.length >= 12 &&
        header.toString("ascii", 0, 4) === "RIFF" &&
        header.toString("ascii", 8, 12) === "WEBP"
      )
    case ".gif":
      return (
        header.length >= 6 &&
        (header.toString("ascii", 0, 6) === "GIF87a" ||
          header.toString("ascii", 0, 6) === "GIF89a")
      )
    case ".bmp":
      return header.length >= 2 && header.toString("ascii", 0, 2) === "BM"
    case ".pdf":
      return header.length >= 4 && header.toString("ascii", 0, 4) === "%PDF"
    case ".avif":
      return (
        header.length >= 12 &&
        header.toString("ascii", 4, 8) === "ftyp" &&
        header.toString("ascii", 8, 11) === "avi"
      )
    default:
      return false
  }
}

/**
 * Decide the extension to store the file under, rejecting anything outside the
 * allow-list or whose magic bytes don't match its claimed type.
 */
export async function resolveExtension(file: File): Promise<string> {
  const mime = (file.type || "").toLowerCase().split(";")[0].trim()
  const fromName = path.extname(file.name || "").toLowerCase()

  const allowedForExt = ALLOWED_TYPES[fromName]
  const ext =
    allowedForExt && (!mime || allowedForExt.includes(mime))
      ? fromName
      : EXTENSION_FOR_MIME[mime]

  if (!ext) {
    throw new UploadValidationError(
      "Unsupported file type. Please upload a PNG, JPEG, WebP, GIF, AVIF, BMP or PDF file."
    )
  }

  const header = Buffer.from(await file.slice(0, 16).arrayBuffer())
  if (!matchesFileSignature(ext, header)) {
    throw new UploadValidationError(
      "That file's contents don't match its claimed type."
    )
  }

  return ext
}

/** Reject empty or oversized uploads before buffering them in memory. */
export function assertUploadSize(file: File): void {
  if (file.size === 0) {
    throw new UploadValidationError("That file is empty.")
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new UploadValidationError(
      `File is too large. The maximum upload size is ${MAX_UPLOAD_LABEL}.`
    )
  }
}

/** Canonical MIME type for a validated extension. */
export function contentTypeForExtension(ext: string): string {
  return CONTENT_TYPE_FOR_EXT[ext.toLowerCase()] ?? "application/octet-stream"
}

/** Defend against `..` traversal escaping the uploads root. */
export function normalizeRelative(relativePath: string): string {
  const clean = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  if (!clean || clean.split("/").some((segment) => segment === "..")) {
    throw new Error(`Invalid storage path: ${relativePath}`)
  }
  return clean
}
