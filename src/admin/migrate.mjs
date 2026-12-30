import { fileURLToPath } from 'node:url'
import { database } from './db.mjs'

try { process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url))) }
catch (error) { if (error.code !== 'ENOENT') throw error }

const db = await database()
if (!db) throw new Error('Set the Nexus database connection settings in backend/.env.')
await db.close()
