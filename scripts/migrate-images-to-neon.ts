/**
 * Migrates all uploaded file keys referenced in Postgres into Neon Object Storage.
 *
 * Idempotent: skips objects already present in the target Neon bucket, so it
 * can be run safely on a test branch, before production deploy, and one final
 * time right after production deploy to catch any uploads during cutover.
 *
 * Usage:
 *   SOURCE_UPLOADS_BASE_URL=https://adminerp.firstclasstoursandtravels.com \
 *     npx tsx --env-file=.env.test-branch scripts/migrate-images-to-neon.ts --verify
 *
 *   # Or read directly from a local/VPS directory:
 *   SOURCE_UPLOADS_DIR=/var/www/uploads/admin-next-starter \
 *     npx tsx --env-file=.env.test-branch scripts/migrate-images-to-neon.ts --verify
 */
import fs from "fs/promises"
import path from "path"
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { neon } from "@neondatabase/serverless"
import { contentTypeForExtension, normalizeRelative } from "../lib/storage/validation"

function requireEnv(name: string): string {
  const val = process.env[name]?.trim()
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return val
}

function isNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return e.name === "NotFound" || e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404
}

function extractRelativeKey(raw: string): string | null {
  let value = raw.trim()
  if (!value) return null
  if (/^https?:\/\//i.test(value)) return null
  if (value.startsWith("/uploads/")) {
    value = value.slice("/uploads/".length)
  } else if (value.startsWith("/")) {
    return null
  }
  return normalizeRelative(value)
}

async function fetchKeysFromDb(databaseUrl: string): Promise<string[]> {
  const sql = neon(databaseUrl)
  const rows = (await sql`
    SELECT DISTINCT val FROM (
      SELECT bill_url AS val FROM expenses WHERE bill_url IS NOT NULL
      UNION ALL
      SELECT cover_image_url AS val FROM itineraries WHERE cover_image_url IS NOT NULL
      UNION ALL
      SELECT url AS val FROM itinerary_images WHERE url IS NOT NULL
    ) t
    ORDER BY val
  `) as Array<{ val: string }>

  const keys = new Set<string>()
  for (const row of rows) {
    const key = extractRelativeKey(row.val)
    if (key) keys.add(key)
  }
  return [...keys].sort()
}

async function loadSourceBytes(
  key: string,
  sourceBaseUrl: string | undefined,
  sourceDir: string | undefined
): Promise<{ body: Buffer; contentType: string }> {
  const fallbackContentType = contentTypeForExtension(path.extname(key))

  if (sourceDir) {
    const fullPath = path.join(sourceDir, ...key.split("/"))
    const body = await fs.readFile(fullPath)
    return { body, contentType: fallbackContentType }
  }

  if (sourceBaseUrl) {
    const base = sourceBaseUrl.replace(/\/+$/, "")
    const url = `${base}/uploads/${key}`
    const res = await fetch(url)
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`)
    }
    const body = Buffer.from(await res.arrayBuffer())
    const headerType = res.headers.get("content-type")?.split(";")[0]?.trim()
    const contentType =
      headerType && (headerType.startsWith("image/") || headerType === "application/pdf")
        ? headerType
        : fallbackContentType
    return { body, contentType }
  }

  throw new Error("Set SOURCE_UPLOADS_BASE_URL or SOURCE_UPLOADS_DIR")
}

async function main() {
  const verify = process.argv.includes("--verify")
  const dryRun = process.argv.includes("--dry-run")

  const databaseUrl = requireEnv("DATABASE_URL")
  const endpoint = requireEnv("AWS_ENDPOINT_URL_S3").replace(/\/+$/, "")
  const accessKeyId = requireEnv("AWS_ACCESS_KEY_ID")
  const secretAccessKey = requireEnv("AWS_SECRET_ACCESS_KEY")
  const region = process.env.AWS_REGION?.trim() || "ap-southeast-1"
  const bucket = (process.env.NEON_STORAGE_BUCKET || "firstclass-uploads").trim()
  const sourceBaseUrl = process.env.SOURCE_UPLOADS_BASE_URL?.trim()
  const sourceDir = process.env.SOURCE_UPLOADS_DIR?.trim()

  if (!sourceBaseUrl && !sourceDir) {
    throw new Error("Set SOURCE_UPLOADS_BASE_URL or SOURCE_UPLOADS_DIR.")
  }

  const s3 = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  })

  console.log(`Target endpoint: ${endpoint}`)
  console.log(`Target bucket:   ${bucket}`)
  console.log(`Source:          ${sourceDir ? `dir:${sourceDir}` : `url:${sourceBaseUrl}`}`)

  const keys = await fetchKeysFromDb(databaseUrl)
  console.log(`Found ${keys.length} unique relative file keys in Postgres.\n`)

  let uploaded = 0
  let skipped = 0
  const failures: Array<{ key: string; error: string }> = []

  for (const key of keys) {
    try {
      let exists = false
      try {
        await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
        exists = true
      } catch (err) {
        if (!isNotFound(err)) throw err
      }

      if (exists) {
        skipped++
        console.log(`  [skip]   ${key}`)
        continue
      }

      if (dryRun) {
        console.log(`  [dry]    would migrate ${key}`)
        continue
      }

      const { body, contentType } = await loadSourceBytes(key, sourceBaseUrl, sourceDir)
      if (body.length === 0) {
        throw new Error("Empty file (0 bytes)")
      }

      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          CacheControl: "public, max-age=31536000, immutable",
        })
      )

      uploaded++
      console.log(`  [upload] ${key} (${body.length} bytes, ${contentType})`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      failures.push({ key, error: message })
      console.error(`  [FAIL]   ${key}: ${message}`)
    }
  }

  console.log(
    `\nMigration summary: ${uploaded} uploaded, ${skipped} skipped, ${failures.length} failed (total ${keys.length}).`
  )

  if (verify && !dryRun) {
    console.log(`\nVerifying public_read HTTP access for all ${keys.length} objects...`)
    let verified = 0
    const verifyFailures: Array<{ key: string; status: number | string }> = []

    for (const key of keys) {
      const publicUrl = `${endpoint}/${bucket}/${key}`
      try {
        const res = await fetch(publicUrl, { method: "HEAD" })
        if (res.ok) {
          verified++
        } else {
          verifyFailures.push({ key, status: res.status })
          console.error(`  [VERIFY FAIL] ${publicUrl} -> HTTP ${res.status}`)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        verifyFailures.push({ key, status: msg })
        console.error(`  [VERIFY FAIL] ${publicUrl} -> ${msg}`)
      }
    }

    console.log(`Verification summary: ${verified}/${keys.length} publicly readable.`)
    if (verifyFailures.length > 0) {
      process.exitCode = 1
    }
  }

  if (failures.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
