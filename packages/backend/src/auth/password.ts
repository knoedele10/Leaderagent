import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 64

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(password, salt, KEY_LENGTH).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false
  }
  const salt = parts[1]
  const expectedHex = parts[2]
  if (!salt || !expectedHex) {
    return false
  }

  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (expectedBuf.length !== KEY_LENGTH) {
    return false
  }

  const derivedBuf = scryptSync(password, salt, KEY_LENGTH)
  if (derivedBuf.length !== expectedBuf.length) {
    return false
  }
  return timingSafeEqual(derivedBuf, expectedBuf)
}
