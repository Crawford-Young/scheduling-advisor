import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { FAKE_PUSH_PORT } from './e2e-config'

// A browser's side of Web Push, for a spec to receive what the app sends: a
// subscription with its own keys, a fake push service on loopback that records
// each request, and the decryption a browser does (RFC 8291, aes128gcm).

const CURVE = 'prime256v1'
const AUTH_BYTES = 16
const SALT_BYTES = 16
const RECORD_SIZE_BYTES = 4
const KEY_BYTES = 16
const NONCE_BYTES = 12
const SECRET_BYTES = 32
const TAG_BYTES = 16
/** Ends the content of the last record; zeros may pad after it. */
const LAST_RECORD_DELIMITER = 2
const HTTP_CREATED = 201

export interface PushDevice {
  /** What the browser hands the app; the endpoint is one the app's allow-list takes. */
  readonly subscription: {
    readonly endpoint: string
    readonly p256dh: string
    readonly auth: string
  }
  /** The payload of a push body sent to this device. */
  readonly open: (body: Buffer) => unknown
}

export interface PushRequest {
  readonly path: string
  readonly authorization: string
  readonly body: Buffer
}

export interface FakePushService {
  readonly requests: readonly PushRequest[]
  readonly close: () => Promise<void>
}

export function createPushDevice(name: string): PushDevice {
  const keys = createECDH(CURVE)
  const publicKey = keys.generateKeys()
  const auth = randomBytes(AUTH_BYTES)

  function open(body: Buffer): unknown {
    const salt = body.subarray(0, SALT_BYTES)
    const keyStart = SALT_BYTES + RECORD_SIZE_BYTES + 1
    const keyEnd = keyStart + body.readUInt8(keyStart - 1)
    const senderKey = body.subarray(keyStart, keyEnd)
    const sealed = body.subarray(keyEnd)
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, senderKey])
    const secret = hkdfSync('sha256', keys.computeSecret(senderKey), auth, info, SECRET_BYTES)
    const derive = (label: string, length: number): Buffer =>
      Buffer.from(
        hkdfSync('sha256', new Uint8Array(secret), salt, `Content-Encoding: ${label}\0`, length),
      )
    const decipher = createDecipheriv(
      'aes-128-gcm',
      derive('aes128gcm', KEY_BYTES),
      derive('nonce', NONCE_BYTES),
    )
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -TAG_BYTES)), decipher.final()])
    return JSON.parse(plain.subarray(0, plain.lastIndexOf(LAST_RECORD_DELIMITER)).toString())
  }

  return {
    subscription: {
      endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
      p256dh: publicKey.toString('base64url'),
      auth: auth.toString('base64url'),
    },
    open,
  }
}

/** Listens where push-redirect.mjs sends the app's pushes; close it when done. */
export async function startFakePushService(): Promise<FakePushService> {
  const requests: PushRequest[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        path: req.url ?? '',
        authorization: req.headers.authorization ?? '',
        body: Buffer.concat(chunks),
      })
      res.writeHead(HTTP_CREATED).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(FAKE_PUSH_PORT, '127.0.0.1', resolve)
  })
  return {
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
