import type { AnyTask, AnyWorkflowContract } from '@nmtjs/workflows'
import { defineWorkflowsWorker } from '@nmtjs/workflows/neem/worker'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import type { StoreSpec } from '../store.ts'
import {
  generation,
  Host,
  Order,
  OrderImplementations,
  Pack,
  record,
  recovery,
  recoveryImplementations,
  revisionPools,
  Stamp,
} from '../app.ts'
import { storeLayer } from '../store.ts'

/** Every implementation a deployment may serve: `layer` provides theirs. */
type Deployed =
  | (typeof OrderImplementations)[number]
  | (typeof recoveryImplementations)[number]
  | ReturnType<typeof generation>['implementations'][number]

/**
 * What a deployment serves is chosen when it starts: `order`, `recovery`,
 * or revisions of the family (`v1`, `v2`), so one build serves them all.
 */
const sets = process.env.WORKFLOWS_DEPLOYED!.split(',').map(
  (
    name,
  ): {
    workflows: readonly AnyWorkflowContract[]
    tasks: readonly AnyTask[]
    implementations: readonly Deployed[]
  } => {
    if (name === 'order') {
      return {
        workflows: [Order, Pack],
        tasks: [Stamp],
        implementations: OrderImplementations,
      }
    }
    if (name === 'recovery') {
      return {
        workflows: [],
        tasks: recovery,
        implementations: recoveryImplementations,
      }
    }
    return generation(name, revisionPools[name]!)
  },
)
const spec: StoreSpec = JSON.parse(process.env.WORKFLOWS_STORE!)

export default defineWorkflowsWorker({
  workflows: sets.flatMap(({ workflows }) => workflows),
  tasks: sets.flatMap(({ tasks }) => tasks),
  implementations: sets.flatMap(({ implementations }) => implementations),
  store: () => storeLayer(spec),
  // Every thread that runs handlers records the life of its services, and
  // tells its handlers which pool it is.
  layer: ({ data }) =>
    Layer.merge(
      Layer.succeed(Host, {
        // A thread of a group names every pool it runs.
        pool:
          data.role === 'execution'
            ? data.serves.map(({ pool }) => pool).join('+')
            : data.role,
      }),
      Layer.effectDiscard(
        Effect.acquireRelease(record('acquire'), () => record('release')),
      ),
    ),
})
