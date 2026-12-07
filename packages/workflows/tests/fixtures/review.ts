import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import {
  Activity,
  DynamicWorkflow,
  StaticWorkflow,
  Task,
} from '../../src/index.ts'

export const Step = Schema.Struct({ id: Schema.String, hard: Schema.Boolean })

export const Draft = Task.make('durable.draft', {
  revision: 'v1',
  pool: 'default',
  input: Step,
  output: Schema.Struct({ text: Schema.String, ok: Schema.Boolean }),
})

export const DraftImplementation = Draft.implement(({ id, hard }) =>
  Effect.succeed({ text: `draft ${id}`, ok: !hard }),
)

export const Fix = StaticWorkflow.make(
  'durable.fix',
  {
    revision: 'v1',
    pool: 'default',
    input: Schema.String,
    output: Schema.String,
    activities: {
      fix: Activity.make({ input: Schema.String, output: Schema.String }),
    },
  },
  function* (w) {
    return yield* w.fix({ input: w.input })
  },
)

export const FixImplementation = Fix.implement({
  fix: (id) => Effect.succeed(`fixed ${id}`),
})

/**
 * A dynamic workflow whose steps come from its input: each is drafted by a
 * task, and one that comes back not ok is fixed by a child workflow.
 */
export const Review = DynamicWorkflow.make('durable.review', {
  revision: 'v1',
  pool: 'default',
  input: Schema.Struct({ steps: Schema.Array(Step) }),
  output: Schema.Array(Schema.String),
  uses: { draft: Draft, fix: Fix },
})

export const ReviewImplementation = Review.implement(
  Review.body(function* ({ steps }, d) {
    const notes: string[] = []
    // Steps come from the run's input; a step's outcome decides what follows.
    for (const step of steps) {
      const draft = yield* d.draft(step, { name: `draft:${step.id}` })
      notes.push(draft.text)
      if (!draft.ok) {
        notes.push(yield* d.fix(step.id, { name: `fix:${step.id}` }))
      }
    }
    return notes
  }),
)

/** A dynamic workflow that waits for one decision sent from outside it. */
export const Approval = DynamicWorkflow.make('durable.approval', {
  revision: 'v1',
  pool: 'default',
  input: Schema.String,
  output: Schema.String,
  inputs: { decision: Schema.Boolean },
})

export const ApprovalImplementation = Approval.implement((subject, d) =>
  Effect.map(d.input('decision', subject), (approved) =>
    approved ? `${subject} approved` : `${subject} rejected`,
  ),
)

/** Every implementation review needs, for a worker to be given. */
export const ReviewImplementations = [
  ReviewImplementation,
  DraftImplementation,
  FixImplementation,
] as const
