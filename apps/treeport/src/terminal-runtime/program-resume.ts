import crypto from 'node:crypto'
import path from 'node:path'

export const OSC7577_TOKEN_ENV = 'OSC7577_TOKEN'

const OSC7577_PREFIX = ']7577;'
const OSC7577_MAX_BYTES = 2048
const OSC7577_MAX_ARGS = 64
const OSC7577_MAX_SKEW_SECONDS = 60

// eslint-disable-next-line no-control-regex -- OSC 7577 forbids C0/C1 control characters in decoded arguments and cwd.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]*={0,2}$/u
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u
const NON_NEGATIVE_INT_PATTERN = /^\d+$/u

export interface ProgramResumeRecord {
  readonly argv: readonly string[]
  readonly cwd: string | null
}

export type ProgramResumeEvent =
  | {
      readonly kind: 'set'
      readonly pid: number
      readonly time: number
      readonly argv: readonly string[]
      readonly cwd: string | null
    }
  | { readonly kind: 'clear' }

export function generateProgramResumeToken(): string {
  return crypto.randomBytes(32).toString('base64url')
}

function decodeBase64Field(encoded: string): string | null {
  if (!BASE64_PATTERN.test(encoded)) {
    return null
  }

  const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/')
  const unpadded = normalized.replace(/=+$/u, '')

  if (unpadded.length % 4 === 1) {
    return null
  }

  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, '=')
  const decoded = Buffer.from(padded, 'base64')

  if (decoded.toString('base64') !== padded) {
    return null
  }

  const text = decoded.toString('utf8')

  if (CONTROL_CHARS.test(text)) {
    return null
  }

  return text
}

export function parseProgramResumePayload(
  body: string,
  token: string,
  options: {
    readonly nowSeconds?: number
    readonly checkFreshness?: boolean
  } = {}
): ProgramResumeEvent | null {
  if (!token || Buffer.byteLength(body, 'utf8') > OSC7577_MAX_BYTES) {
    return null
  }

  if (body === 'clear=1') {
    return { kind: 'clear' }
  }

  const macIndex = body.lastIndexOf(':mac=')

  if (macIndex <= 0) {
    return null
  }

  const signedBody = body.slice(0, macIndex)
  const mac = body.slice(macIndex + 5)

  if (!HEX_SHA256_PATTERN.test(mac)) {
    return null
  }

  const expected = crypto
    .createHash('sha256')
    .update(`${signedBody}:${token}`)
    .digest()

  const received = Buffer.from(mac, 'hex')

  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    return null
  }

  const fields = new Map<string, string>()

  for (const segment of signedBody.split(':')) {
    const separator = segment.indexOf('=')

    if (separator <= 0) {
      return null
    }

    const key = segment.slice(0, separator)
    const value = segment.slice(separator + 1)

    if (fields.has(key)) {
      return null
    }

    fields.set(key, value)
  }

  const pidText = fields.get('pid')
  const timeText = fields.get('time')

  if (
    !pidText ||
    !POSITIVE_INT_PATTERN.test(pidText) ||
    !timeText ||
    !NON_NEGATIVE_INT_PATTERN.test(timeText)
  ) {
    return null
  }

  const pid = Number(pidText)
  const time = Number(timeText)

  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(time)) {
    return null
  }

  if (options.checkFreshness !== false) {
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000)

    if (Math.abs(nowSeconds - time) > OSC7577_MAX_SKEW_SECONDS) {
      return null
    }
  }

  const clearValue = fields.get('clear')

  if (clearValue !== undefined) {
    if (clearValue !== '1' || fields.has('argv') || fields.has('cwd')) {
      return null
    }

    return { kind: 'clear' }
  }

  const argvText = fields.get('argv')

  if (!argvText) {
    return null
  }

  const encodedArgs = argvText.split(',')

  if (encodedArgs.length === 0 || encodedArgs.length > OSC7577_MAX_ARGS) {
    return null
  }

  const argv: string[] = []

  for (const encodedArg of encodedArgs) {
    const decoded = decodeBase64Field(encodedArg)

    if (decoded === null) {
      return null
    }

    argv.push(decoded)
  }

  if (!argv[0]) {
    return null
  }

  let cwd: string | null = null
  const cwdText = fields.get('cwd')

  if (cwdText !== undefined) {
    const decodedCwd = decodeBase64Field(cwdText)

    if (decodedCwd === null || !path.isAbsolute(decodedCwd)) {
      return null
    }

    cwd = decodedCwd
  }

  return { kind: 'set', pid, time, argv, cwd }
}

export class ProgramResumeScanner {
  private state: 'ground' | 'esc' | 'prefix' | 'body' | 'bodyEsc' = 'ground'
  private prefixIndex = 0
  private body = ''
  private bodyBytes = 0

  reset(): void {
    this.state = 'ground'
    this.prefixIndex = 0
    this.body = ''
    this.bodyBytes = 0
  }

  push(chunk: string, onPayload: (body: string) => void): void {
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]!

      switch (this.state) {
        case 'ground':
          if (char === '\x1b') {
            this.state = 'esc'
          }

          break
        case 'esc':
          if (char === OSC7577_PREFIX[0]) {
            this.state = 'prefix'
            this.prefixIndex = 1
          } else if (char !== '\x1b') {
            this.state = 'ground'
          }

          break
        case 'prefix':
          if (char === OSC7577_PREFIX[this.prefixIndex]) {
            this.prefixIndex++

            if (this.prefixIndex === OSC7577_PREFIX.length) {
              this.state = 'body'
              this.body = ''
              this.bodyBytes = 0
            }
          } else if (char === '\x1b') {
            this.state = 'esc'
            this.prefixIndex = 0
          } else {
            this.state = 'ground'
            this.prefixIndex = 0
          }

          break
        case 'body':
          if (char === '\x07') {
            const payload = this.body
            this.reset()
            onPayload(payload)
          } else if (char === '\x1b') {
            this.state = 'bodyEsc'
          } else {
            this.bodyBytes += Buffer.byteLength(char, 'utf8')

            if (this.bodyBytes > OSC7577_MAX_BYTES) {
              this.reset()
            } else {
              this.body += char
            }
          }

          break
        case 'bodyEsc':
          if (char === '\\') {
            const payload = this.body
            this.reset()
            onPayload(payload)
          } else if (char === OSC7577_PREFIX[0]) {
            this.reset()
            this.state = 'prefix'
            this.prefixIndex = 1
          } else if (char === '\x1b') {
            this.reset()
            this.state = 'esc'
          } else {
            this.reset()
          }

          break
      }
    }
  }
}

export function quoteShellArgv(
  argv: readonly string[],
  shellPath: string
): string {
  const shell = path.basename(shellPath).replace(/^-/u, '')

  if (shell === 'fish') {
    return argv
      .map((arg) => `'${arg.replace(/\\/gu, '\\\\').replace(/'/gu, "\\'")}'`)
      .join(' ')
  }

  return argv.map((arg) => `'${arg.replace(/'/gu, "'\\''")}'`).join(' ')
}
