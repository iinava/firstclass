import { neonConfig } from "@neondatabase/serverless"

/**
 * Lets the Neon driver reach a Postgres on this machine, through the
 * local-neon-http-proxy container. Only applies when DATABASE_URL points at
 * db.localtest.me (which resolves to 127.0.0.1); any other host is untouched.
 */
const LOCAL_HOST = "db.localtest.me"
const LOCAL_PROXY = `${LOCAL_HOST}:4455`

if (process.env.DATABASE_URL?.includes(`@${LOCAL_HOST}`)) {
  neonConfig.fetchEndpoint = () => `http://${LOCAL_PROXY}/sql`
  neonConfig.wsProxy = () => `${LOCAL_PROXY}/v2`
  neonConfig.useSecureWebSocket = false
}
