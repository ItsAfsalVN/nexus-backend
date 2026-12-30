import mysql from 'mysql2/promise'
import { applyMigrations } from './migrations.mjs'

function connectionSettings(env) {
  const host = env.NEXUS_DATABASE_HOST?.trim()
  const port = env.NEXUS_DATABASE_PORT?.trim()
  const user = env.NEXUS_DATABASE_USERNAME?.trim()
  const password = env.NEXUS_DATABASE_PASSWORD
  const name = env.NEXUS_DATABASE_NAME?.trim()

  if (!host && !port && !user && !password && !name) return undefined
  if (!host || !user) throw new Error('Set NEXUS_DATABASE_HOST and NEXUS_DATABASE_USERNAME in backend/.env.')
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error('NEXUS_DATABASE_PORT must be an integer between 1 and 65535.')
  }
  return { host, port: Number(port || 4000), user, password, database: name || 'nexus' }
}

export async function database(env = process.env) {
  const settings = connectionSettings(env)
  if (!settings) return undefined
  const { database: name, host, ...credentials } = settings
  const hostname = host.replace(/^\[|\]$/g, '')
  const local = ['127.0.0.1', 'localhost', '::1'].includes(hostname)
  const options = {
    ...credentials,
    host: hostname,
    ssl: local && env.NEXUS_DATABASE_LOCAL_PLAINTEXT === 'true' ? undefined : { rejectUnauthorized: true, verifyIdentity: true },
    charset: 'utf8mb4',
    timezone: 'Z',
    connectTimeout: 5000,
  }

  const bootstrap = await mysql.createConnection(options)
  try {
    await bootstrap.query(`CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(name, true)} CHARACTER SET utf8mb4`)
  } finally {
    await bootstrap.end()
  }

  const pool = mysql.createPool({
    ...options,
    database: name,
    connectionLimit: 10,
    queueLimit: 50,
  })
  pool.on('connection', connection => {
    connection.query("SET time_zone = '+00:00'", error => { if (error) connection.destroy() })
  })
  const run = connection => async (sql, parameters = []) => (await connection.execute(sql, parameters))[0]
  const query = run(pool)
  try {
    await applyMigrations(query)
  } catch (error) {
    await pool.end()
    throw error
  }

  return {
    query,
    async transaction(work) {
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        const result = await work(run(connection))
        await connection.commit()
        return result
      } catch (error) {
        await connection.rollback()
        throw error
      } finally {
        connection.release()
      }
    },
    close: () => pool.end(),
  }
}
