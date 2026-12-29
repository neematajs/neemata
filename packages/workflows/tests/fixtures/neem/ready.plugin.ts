import { definePluginHooks } from '@nmtjs/neem'

// A production start.js emits no readiness probe; this hook observes boot in
// every mode, once all runtimes have started.
export default definePluginHooks(({ getHealth }) => ({
  'server:ready'() {
    process.stdout.write('NEEM_SERVER_READY\n')
  },
  // What `/ready` answers while the failed worker is not replaced yet.
  'worker:fail'({ name }) {
    process.stdout.write(`NEEM_WORKER_FAILED ${name} ${getHealth().ready}\n`)
  },
}))
