import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const algorithm = 'aes-256-gcm'
const nonceSize = 12
const tagSize = 16
export const credentialLifetime = 24 * 60 * 60_000

export function onboardingCredentialKey(env = process.env) {
  const value = env.NEXUS_ONBOARDING_CREDENTIAL_KEY?.trim()
  if (!value) return undefined
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('NEXUS_ONBOARDING_CREDENTIAL_KEY must contain 32 random bytes encoded as hex.')
  return Buffer.from(value, 'hex')
}

export function encryptOnboardingCredentials(key, company, revision, credentials) {
  const nonce = randomBytes(nonceSize)
  const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagSize })
  cipher.setAAD(Buffer.from(`${company}:${revision}`))
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), data])
}

export function decryptOnboardingCredentials(key, company, revision, encrypted) {
  const data = Buffer.from(encrypted)
  const decipher = createDecipheriv(algorithm, key, data.subarray(0, nonceSize), { authTagLength: tagSize })
  decipher.setAAD(Buffer.from(`${company}:${revision}`))
  decipher.setAuthTag(data.subarray(nonceSize, nonceSize + tagSize))
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(nonceSize + tagSize)), decipher.final()]).toString('utf8'))
}
