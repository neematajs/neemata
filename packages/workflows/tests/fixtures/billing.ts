import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import { StaticWorkflow, Task } from '../../src/dsl/index.ts'

/** The payment provider; the worker supplies it. */
export class Payments extends Context.Service<
  Payments,
  {
    readonly charge: (invoice: string, cents: number) => Effect.Effect<string>
  }
>()('billing/Payments') {}

const Order = Schema.Struct({
  id: Schema.String,
  mode: Schema.Literals(['manual', 'automatic']),
  cents: Schema.NumberFromString,
})
const Invoice = Schema.Struct({ id: Schema.String, cents: Schema.Number })
const Approval = Schema.Struct({ id: Schema.String, approver: Schema.String })
const Receipt = Schema.Struct({ id: Schema.String, paidBy: Schema.String })
const Summary = Schema.Struct({
  order: Schema.String,
  invoice: Schema.String,
  paidBy: Schema.String,
})

export const CreateInvoice = Task.make('billing.invoice', {
  pool: 'billing',
  input: Order,
  output: Invoice,
})

export const CreateInvoiceImplementation = CreateInvoice.implement((order) =>
  Effect.succeed({ id: `inv-${order.id}`, cents: order.cents }),
)

export const ChargeCard = Task.make('billing.charge', {
  pool: 'payments',
  input: Invoice,
  output: Receipt,
  retry: { attempts: 3 },
  timeout: '30s',
})

export const ChargeCardImplementation = ChargeCard.implement((invoice) =>
  Effect.gen(function* () {
    const payments = yield* Payments
    const paidBy = yield* payments.charge(invoice.id, invoice.cents)
    return { id: invoice.id, paidBy }
  }),
)

export const RequestApproval = Task.make('billing.approval', {
  pool: 'billing',
  input: Invoice,
  output: Approval,
})

export const RequestApprovalImplementation = RequestApproval.implement(
  (invoice) => Effect.succeed({ id: invoice.id, approver: 'finance' }),
)

export const RecordPayment = Task.make('billing.record', {
  pool: 'billing',
  input: Approval,
  output: Receipt,
})

export const RecordPaymentImplementation = RecordPayment.implement((approval) =>
  Effect.succeed({ id: approval.id, paidBy: approval.approver }),
)

/** The manual case takes two steps, so it is a workflow of its own. */
export const ManualBilling = StaticWorkflow.make(
  'billing.manual',
  {
    pool: 'billing',
    input: Invoice,
    output: Receipt,
    uses: { approval: RequestApproval, record: RecordPayment },
  },
  function* (w) {
    const approval = yield* w.approval({ input: w.input })
    return yield* w.record({ input: approval })
  },
)

export const Billing = StaticWorkflow.make(
  'billing',
  {
    pool: 'billing',
    input: Order,
    output: Summary,
    timeout: '1h',
    uses: { invoice: CreateInvoice, manual: ManualBilling, charge: ChargeCard },
  },
  function* (w) {
    const invoice = yield* w.invoice({ input: w.input })

    const receipt = yield* w.branch('payment', {
      select: Effect.map(w.input, (order) => order.mode),
      cases: (p) => ({
        manual: p.manual({ input: invoice }),
        automatic: p.charge({ input: invoice, retry: { attempts: 5 } }),
      }),
    })

    return Effect.gen(function* () {
      const order = yield* w.input
      return {
        order: order.id,
        invoice: (yield* invoice).id,
        paidBy: (yield* receipt).paidBy,
      }
    })
  },
)

/** Every implementation billing needs, for a worker to be given. */
export const BillingImplementations = [
  CreateInvoiceImplementation,
  ChargeCardImplementation,
  RequestApprovalImplementation,
  RecordPaymentImplementation,
] as const
