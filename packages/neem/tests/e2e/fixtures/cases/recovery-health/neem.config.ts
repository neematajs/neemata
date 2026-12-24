import metrics from '@nmtjs/metrics/neem'
import { defineConfig } from '@nmtjs/neem'

export default defineConfig({
  logger: '../../shared/support/logger.ts',
  plugins: [metrics({ server: { host: '127.0.0.1' } })],
  server: { hostname: '127.0.0.1' },
  runtimes: ['./api.runtime.ts'],
})
