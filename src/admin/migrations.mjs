import { readdir, readFile } from 'node:fs/promises'

const migrations = new URL('../../migrations/', import.meta.url)

export async function applyMigrations(query) {
  await query('CREATE TABLE IF NOT EXISTS nexus_migrations (name VARCHAR(160) PRIMARY KEY, applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))')
  const applied = new Set((await query('SELECT name FROM nexus_migrations')).map(row => row.name))
  const files = (await readdir(migrations)).filter(name => /^\d+_[\w-]+\.sql$/.test(name)).sort()
  for (const name of files) {
    if (applied.has(name)) continue
    const sql = await readFile(new URL(name, migrations), 'utf8')
    for (const statement of sql.split(';').map(part => part.trim()).filter(Boolean)) await query(statement)
    await query('INSERT INTO nexus_migrations (name) VALUES (?) ON DUPLICATE KEY UPDATE name = name', [name])
    console.log('Applied', name)
  }
}
