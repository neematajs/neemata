import { defineWorkflowsPlanner } from '@nmtjs/workflows/neem'

export default defineWorkflowsPlanner(() => ({
  coordinator: { pollMs: 20 },
  pools: {
    io: { pollMs: 20 },
    quiet: { pollMs: 20, concurrency: 2 },
    heavy: { threads: 2, pollMs: 20 },
  },
  // One thread for both, named after the group.
  groups: { light: ['io', 'quiet'] },
}))
