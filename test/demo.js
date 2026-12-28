import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { mockGoogle, mockBuffer, mockEnv } from './mock-google.js'

const { base } = await mockGoogle(8099)
const buffer = await mockBuffer(8098)
Object.assign(process.env, mockEnv(base), {
  DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'relay-demo-')), ADMIN_PASSWORD: 'demo-password', REVIEW_PASSWORD: 'demo-reviewer', BASE_URL: 'http://localhost:8080', PORT: '8080', BUFFER_API_KEY: 'buffer-key', BUFFER_API_URL: buffer.base, TIKTOK_POLL_MS: '5000'
})
console.log('Demo with simulated YouTube data. Password: demo-password')
await import('../src/server.js')
