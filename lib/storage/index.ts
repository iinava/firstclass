import { LocalStorageService } from "./local-storage-service"
import { NeonStorageService } from "./neon-storage-service"
import type { StorageProvider } from "./types"

let cachedLocal: LocalStorageService | null = null
let cachedNeon: NeonStorageService | null = null

function getProvider(): StorageProvider {
  if (process.env.AWS_ENDPOINT_URL_S3?.trim()) {
    cachedNeon ??= new NeonStorageService()
    return cachedNeon
  }
  cachedLocal ??= new LocalStorageService()
  return cachedLocal
}

/**
 * The single place that decides which storage backend the app uses.
 *
 * Resolves lazily at call time so `next build` doesn't require runtime storage
 * credentials, and automatically uses Neon Object Storage whenever
 * `AWS_ENDPOINT_URL_S3` is configured (falling back to LocalStorageService otherwise).
 */
export const storage: StorageProvider = {
  upload: (file, folder) => getProvider().upload(file, folder),
  delete: (stored) => getProvider().delete(stored),
  getPublicUrl: (relativePath) => getProvider().getPublicUrl(relativePath),
  read: (relativePath) => getProvider().read(relativePath),
  toRelativePath: (stored) => getProvider().toRelativePath(stored),
}

export { UploadValidationError } from "./validation"
export type { StorageProvider, UploadFolder } from "./types"
