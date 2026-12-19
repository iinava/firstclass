import { randomUUID } from "crypto"
import fs from "fs/promises"
import path from "path"
import type { StorageProvider, UploadFolder } from "./types"
import {
  assertUploadSize,
  normalizeRelative,
  resolveExtension,
} from "./validation"

export { UploadValidationError } from "./validation"

/**
 * Stores uploaded files on the server filesystem under:
 *
 *   <UPLOADS_BASE_DIR>/<UPLOADS_PROJECT_NAME>/<folder>/<uuid>.<ext>
 *
 * and exposes them at:
 *
 *   <NEXT_PUBLIC_UPLOADS_BASE_URL>/uploads/<folder>/<uuid>.<ext>
 */
export class LocalStorageService implements StorageProvider {
  /** Absolute directory holding this project's uploads. */
  private readonly rootDir: string
  /** Optional absolute origin (e.g. https://erp.example.com) prepended to URLs. */
  private readonly publicBaseUrl: string

  constructor() {
    // Defaults match the VPS layout (/var/www/uploads/<project>). Both are
    // overridable via env so local dev on Windows can point somewhere writable.
    const baseDir = process.env.UPLOADS_BASE_DIR || "/var/www/uploads"
    const projectName = process.env.UPLOADS_PROJECT_NAME || "admin-next-starter"
    // The upload root is runtime state living OUTSIDE the project, so there is
    // nothing here for the build to trace. Left unmarked, the tracer can't
    // resolve the path statically and falls back to pulling the whole project
    // into the standalone output.
    this.rootDir = path.join(/*turbopackIgnore: true*/ baseDir, projectName)
    this.publicBaseUrl = (process.env.NEXT_PUBLIC_UPLOADS_BASE_URL || "").replace(/\/+$/, "")
  }

  async upload(file: File, folder: UploadFolder): Promise<string> {
    const safeFolder = normalizeRelative(folder)
    assertUploadSize(file)
    const ext = await resolveExtension(file)

    const relativePath = path.posix.join(safeFolder, `${randomUUID()}${ext}`)

    await fs.mkdir(path.join(this.rootDir, safeFolder), { recursive: true })
    const buffer = Buffer.from(await file.arrayBuffer())
    await fs.writeFile(path.join(this.rootDir, ...relativePath.split("/")), buffer)

    return relativePath
  }

  async delete(stored: string | null | undefined): Promise<void> {
    const relativePath = this.toRelativePath(stored)
    // Not ours (an externally hosted URL pasted in before uploads existed).
    if (!relativePath) return

    try {
      await fs.unlink(this.getAbsolutePath(relativePath))
    } catch (err: unknown) {
      // Missing file is fine — the end state (no file) is what we wanted.
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") return
      throw err
    }
  }

  getPublicUrl(relativePath: string | null | undefined): string | null {
    if (!relativePath) return null
    // Already absolute — pass through so external image URLs keep resolving.
    if (/^https?:\/\//i.test(relativePath) || relativePath.startsWith("/")) {
      return relativePath
    }
    return `${this.publicBaseUrl}/uploads/${relativePath.replace(/^\/+/, "")}`
  }

  async read(relativePath: string): Promise<Buffer | null> {
    const absolutePath = this.getAbsolutePath(relativePath)
    try {
      return await fs.readFile(absolutePath)
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        return null
      }
      throw err
    }
  }

  /**
   * Map a stored value back to a path under our upload root, or null when it
   * isn't ours to touch. Accepts the three shapes that can reach the database:
   * a bare relative path, an app-relative `/uploads/...` URL, and a fully
   * qualified URL under `NEXT_PUBLIC_UPLOADS_BASE_URL`.
   */
  toRelativePath(stored: string | null | undefined): string | null {
    if (!stored) return null

    let value = stored.trim()
    if (this.publicBaseUrl && value.startsWith(this.publicBaseUrl)) {
      value = value.slice(this.publicBaseUrl.length)
    }
    // Any remaining absolute URL points at someone else's server.
    if (/^https?:\/\//i.test(value)) return null

    if (value.startsWith("/uploads/")) value = value.slice("/uploads/".length)
    else if (value.startsWith("/")) return null

    try {
      return normalizeRelative(value)
    } catch {
      return null
    }
  }

  private getAbsolutePath(relativePath: string): string {
    const clean = normalizeRelative(relativePath)
    return path.join(this.rootDir, ...clean.split("/"))
  }
}
