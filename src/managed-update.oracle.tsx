/**
 * This oracle owns the managed update pipeline: what a control edit, a
 * generated array action, or `form.update` commits after `beforeUpdate` and
 * the middleware chain, in which order the hooks and middleware run, what
 * the update returns, and which errors it throws. It owns the coordinator
 * in `src/value-middleware.ts` and the RHF commit in
 * `src/managed-commit.ts`.
 *
 * ```ts
 * form.update((d) => { d.a = "q" }) // beforeUpdate derives b; middleware 0 then 1 see the proposal; the commit; 1 then 0 see the committed values; afterUpdate
 * form.update((d) => { d.a = "q" }) // middleware 1 returns without next → { committed: false, result: "0(1x)" }, values unchanged
 * form.update((d) => { d.a = "q" }) // middleware 1 throws after next → the values stay committed, afterUpdate runs, the error propagates
 * form.update((d) => { d.a = d.a }) // no patch → { committed: false, result: undefined }, nothing runs
 * ```
 *
 * The middleware list is `[m0, m1]`. `m1` calls `next` and then throws. Is
 * the commit rolled back, and does `afterUpdate` run? Neither: "Throw after
 * `next` | Propagates the error without rolling back the commit", and
 * "`afterUpdate` still runs when middleware throws after a commit"
 * (docs-site/src/pages/middleware.mdx).
 *
 * For every managed update whose recipe produces patches, `beforeUpdate`
 * runs once on the proposal and can change it or cancel it; when its
 * changes bring a control or update proposal back to the current values,
 * nothing commits. Each middleware, in list order, receives a transaction
 * whose `previousValues` are the current values and whose `nextValues` are
 * those values with the patches the previous stage forwarded; the values of
 * the last `next` commit; middleware code after `next` runs in reverse
 * order and reads the committed values; `afterUpdate` runs once after a
 * commit with the final transaction. The update returns `committed`, the
 * final transaction, and the value the outermost middleware returned. A
 * return without `next` or a throw before `next` commits nothing; a throw
 * after `next` or a second `next` keeps the commit and propagates the
 * error; a forwarded patch that removes a top-level key throws FP324, and
 * one that drops the action of a generated array throws FP325; when both
 * middleware and `afterUpdate` throw after a commit, the update throws an
 * FP323 `AggregateError` of both. A mounted form stores the committed
 * values in RHF.
 *
 * The model runs the same stages on plain values; it never calls
 * production. The histories generate a pipeline (a `beforeUpdate` that
 * derives, reverts, cancels, or throws; up to three middleware that pass,
 * append or replace patches, cancel, throw before or after `next`, call
 * `next` twice, or remove a top-level key, each on a condition; an
 * `afterUpdate` that records or throws), initial values with zero to three
 * rows, and up to six steps. The headless driver runs
 * `createDefinitionTester`, which uses the production coordinator; the
 * mounted driver runs `form.update` on a rendered `kit.AutoForm`, which
 * commits through RHF and its generated array.
 *
 * Limits: validation after the commit, dirty and touched state, history
 * and persistence restores, asynchronous middleware results, and `api.update`
 * are not generated. Updates keep the row count, as a mounted generated
 * array requires. A recipe that assigns an equal copy of a value produces a
 * patch and commits.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec"
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
	type Verdict,
} from "@tanstack/oracles"
import { act, cleanup, render } from "@testing-library/react"
import fc from "fast-check"

import { createFormKit } from "./create-form-kit.js"
import { createDefaultSlots } from "./default-slots/index.js"
import { createNativeControls } from "./native-controls/index.js"
import { createDefinitionTester } from "./testing/definition-tester.js"
import type { FormMiddleware } from "./value-middleware.js"

// ---------------------------------------------------------------------------
// Histories: a generated pipeline, initial values, and steps.

type Lit = "p" | "q" | "r"
type Row = { v: Lit; w: Lit }
type Values = { a: Lit; b: Lit; rows: Row[] }
/** Each conditional stage acts only when the proposal's `a` equals `when`. */
type Before =
	| { kind: "none" }
	| { kind: "derive" }
	| { kind: "revert"; when: Lit }
	| { kind: "cancel"; when: Lit }
	| { kind: "throw"; when: Lit }
type Middleware =
	| { kind: "pass" }
	| { kind: "append"; key: "a" | "b"; lit: Lit }
	| { kind: "replace"; lit: Lit }
	| {
			kind: "cancel" | "throwBefore" | "throwAfter" | "twice" | "removeTop"
			when: Lit
	  }
type After =
	| { kind: "none" }
	| { kind: "record" }
	| { kind: "throw"; when: Lit }
type Shape = { before: Before; middleware: Middleware[]; after: After }
type RawStep =
	| { kind: "set"; key: "a" | "b"; value: Lit }
	| { kind: "setRow"; index: number; field: "v" | "w"; value: Lit }
	| {
			kind: "update"
			a: Lit | null
			b: Lit | null
			edits: (Partial<Row> | null)[]
			/** Assigns copies of the rows, or returns a replacement value. */
			copy: "none" | "rows" | "root"
	  }
	| { kind: "append" }
	| { kind: "remove"; index: number }
	| { kind: "move"; from: number; to: number }
type History = { shape: Shape; initial: Values; steps: RawStep[] }
/** A step with concrete row positions, as the driver performs it. */
type Step = RawStep
type Plan = History

const lit = fc.constantFrom<Lit>("p", "q", "r")
const row = fc.record({ v: lit, w: lit })
const beforeArb: fc.Arbitrary<Before> = fc.oneof(
	{ arbitrary: fc.record({ kind: fc.constant("none" as const) }), weight: 2 },
	fc.record({ kind: fc.constant("derive" as const) }),
	fc.record({ kind: fc.constant("revert" as const), when: lit }),
	fc.record({ kind: fc.constant("cancel" as const), when: lit }),
	fc.record({ kind: fc.constant("throw" as const), when: lit }),
)
const middlewareArb: fc.Arbitrary<Middleware> = fc.oneof(
	{ arbitrary: fc.record({ kind: fc.constant("pass" as const) }), weight: 3 },
	{
		arbitrary: fc.record({
			kind: fc.constant("append" as const),
			key: fc.constantFrom<"a" | "b">("a", "b"),
			lit,
		}),
		weight: 2,
	},
	fc.record({ kind: fc.constant("replace" as const), lit }),
	fc.record({
		kind: fc.constantFrom(
			"cancel" as const,
			"throwBefore" as const,
			"throwAfter" as const,
			"twice" as const,
			"removeTop" as const,
		),
		when: lit,
	}),
)
const afterArb: fc.Arbitrary<After> = fc.oneof(
	fc.record({ kind: fc.constant("none" as const) }),
	{ arbitrary: fc.record({ kind: fc.constant("record" as const) }), weight: 2 },
	fc.record({ kind: fc.constant("throw" as const), when: lit }),
)
const shapeArb: fc.Arbitrary<Shape> = fc.record({
	before: beforeArb,
	middleware: fc.array(middlewareArb, { maxLength: 3 }),
	after: afterArb,
})
const valuesArb: fc.Arbitrary<Values> = fc.record({
	a: lit,
	b: lit,
	rows: fc.array(row, { maxLength: 3 }),
})
const updateStep = fc.record({
	kind: fc.constant("update" as const),
	a: fc.option(lit, { nil: null }),
	b: fc.option(lit, { nil: null }),
	edits: fc.array(
		fc.option(fc.record({ v: lit, w: lit }, { requiredKeys: [] }), {
			nil: null,
		}),
		{ maxLength: 3 },
	),
	copy: fc.constantFrom<"none" | "rows" | "root">("none", "rows", "root"),
})
const index = fc.nat({ max: 5 })
const editStep = fc.oneof(
	fc.record({
		kind: fc.constant("set" as const),
		key: fc.constantFrom<"a" | "b">("a", "b"),
		value: lit,
	}),
	fc.record({
		kind: fc.constant("setRow" as const),
		index,
		field: fc.constantFrom<"v" | "w">("v", "w"),
		value: lit,
	}),
	updateStep,
)
const headlessStep: fc.Arbitrary<RawStep> = fc.oneof(
	{ arbitrary: editStep, weight: 4 },
	fc.record({ kind: fc.constant("append" as const) }),
	fc.record({ kind: fc.constant("remove" as const), index }),
	fc.record({ kind: fc.constant("move" as const), from: index, to: index }),
)
const headlessHistories: fc.Arbitrary<History> = fc.record({
	shape: shapeArb,
	initial: valuesArb,
	steps: fc.array(headlessStep, { minLength: 1, maxLength: 6 }),
})
const mountedHistories: fc.Arbitrary<History> = fc.record({
	shape: shapeArb,
	initial: valuesArb,
	steps: fc.array(updateStep, { minLength: 1, maxLength: 4 }),
})

/** Gives each step concrete row positions for the rows the model has then. */
function resolve(history: History): Plan {
	const steps: Step[] = []
	let values = clone(history.initial)
	for (const raw of history.steps) {
		const step = resolveStep(raw, values.rows.length)
		steps.push(step)
		values = runStep(history.shape, values, step).values
	}
	return { ...history, steps }
}

function resolveStep(step: RawStep, length: number): Step {
	switch (step.kind) {
		case "setRow":
			return length === 0
				? { kind: "set", key: "a", value: step.value }
				: { ...step, index: step.index % length }
		case "update":
			return { ...step, edits: step.edits.slice(0, length) }
		case "remove":
			return length === 0
				? { kind: "append" }
				: { ...step, index: step.index % length }
		case "move": {
			if (length < 2) return { kind: "append" }
			const from = step.from % length
			const to = step.to % length
			return { ...step, from, to: to === from ? (to + 1) % length : to }
		}
		default:
			return step
	}
}

// ---------------------------------------------------------------------------
// Model: the stages of the pipeline on plain values.

type StepResult = {
	committed: boolean
	/** The value the outermost stage returned, encoded; absent on error. */
	result: string | null
	/** The final transaction's next values, when it committed. */
	transaction: string | null
	values: Values
	/** The hook and middleware calls, in order, with what each saw. */
	events: string[]
	error: string | null
}
type Expected = { steps: StepResult[]; states: string[] }

const clone = (values: Values): Values => ({
	...values,
	rows: values.rows.map((r) => ({ ...r })),
})
const sameValues = (a: Values, b: Values) =>
	JSON.stringify(a) === JSON.stringify(b)
/** Encodes values; a transaction that lost its rows shows "no rows". */
const enc = (values: {
	readonly a: Lit
	readonly b: Lit
	readonly rows?: readonly Row[]
}) =>
	`${values.a}${values.b}[${values.rows?.map((r) => r.v + r.w).join(" ") ?? "no rows"}]`
/** Encodes a stage's return value; a transaction is "T". */
function repr(value: unknown): string {
	if (typeof value === "string") return value
	if (typeof value === "object" && value !== null) return "T"
	return String(value)
}

function sourceOf(step: Step): "update" | "control" | "array" {
	if (step.kind === "update") return "update"
	if (step.kind === "set" || step.kind === "setRow") return "control"
	return "array"
}

/** The values a step proposes, and whether its recipe produces a patch. */
function propose(values: Values, step: Step): [Values, boolean] {
	const next = clone(values)
	switch (step.kind) {
		case "set":
			next[step.key] = step.value
			return [next, values[step.key] !== step.value]
		case "setRow": {
			const target = next.rows[step.index] as Row
			target[step.field] = step.value
			return [next, (values.rows[step.index] as Row)[step.field] !== step.value]
		}
		case "update":
			if (step.a !== null) next.a = step.a
			if (step.b !== null) next.b = step.b
			for (const [i, edit] of step.edits.entries()) {
				if (edit !== null) Object.assign(next.rows[i] as Row, edit)
			}
			return [next, step.copy !== "none" || !sameValues(values, next)]
		case "append":
			next.rows.push({ v: "p", w: "p" })
			return [next, true]
		case "remove":
			next.rows.splice(step.index, 1)
			return [next, true]
		case "move": {
			const [moved] = next.rows.splice(step.from, 1)
			next.rows.splice(step.to, 0, moved as Row)
			return [next, true]
		}
	}
}

class Thrown {
	constructor(readonly code: string) {}
}

/** One managed update through every stage, as the docs order them. */
function runStep(
	shape: Shape,
	values: Values,
	step: Step,
	states: Set<string> = new Set(),
): StepResult {
	const notCommitted = (events: string[]): StepResult => ({
		committed: false,
		result: "undefined",
		transaction: null,
		values,
		events,
		error: null,
	})
	const [proposal, patched] = propose(values, step)
	const source = sourceOf(step)
	if (source === "array") states.add("array-action")
	if (!patched) {
		states.add("no-patch")
		return notCommitted([])
	}
	if (step.kind === "update" && step.copy === "rows") states.add("equal-copy")
	if (step.kind === "update" && step.copy === "root") {
		states.add("root-replacement")
	}
	const events: string[] = []
	const previous = values
	let next = proposal

	const { before } = shape
	if (before.kind !== "none") {
		events.push("before")
		const adjusted = clone(next)
		if (before.kind === "derive") {
			adjusted.b = adjusted.a
			if (adjusted.b !== next.b) states.add("derived")
		} else if (next.a === before.when) {
			if (before.kind === "cancel") {
				states.add("cancelled-before")
				return notCommitted(events)
			}
			if (before.kind === "throw") {
				states.add("throw-before-update")
				return { ...notCommitted(events), result: null, error: "before-boom" }
			}
			adjusted.a = previous.a
		}
		// Changes that bring the proposal back to the current values cancel it.
		if (!sameValues(adjusted, next)) {
			next = adjusted
			// A copied array differs by identity, so it keeps the proposal.
			const copied = step.kind === "update" && step.copy !== "none"
			if (source !== "array" && !copied && sameValues(next, previous)) {
				states.add("reverted")
				return notCommitted(events)
			}
		}
	}

	let committed: Values | undefined
	const current = () => committed ?? previous
	const chain = (i: number, incoming: Values): unknown => {
		const middleware = shape.middleware[i]
		if (middleware === undefined) {
			committed = incoming
			return "T"
		}
		events.push(`m${i}< ${source} ${enc(previous)} → ${enc(incoming)}`)
		const fires = "when" in middleware && incoming.a === middleware.when
		let forwarded = incoming
		switch (middleware.kind) {
			case "cancel":
				if (fires) {
					states.add("middleware-cancel")
					return `${i}x`
				}
				break
			case "throwBefore":
				if (fires) {
					states.add("throw-before-next")
					throw new Thrown(`m${i}-before`)
				}
				break
			case "append":
				states.add("middleware-append")
				forwarded = { ...incoming, [middleware.key]: middleware.lit }
				break
			case "replace":
				// The forwarded list holds only this patch.
				if (source === "array") {
					states.add("drop-array-action")
					throw new Thrown("FP325")
				}
				states.add("middleware-replace")
				forwarded = { ...clone(previous), a: middleware.lit }
				break
			case "removeTop":
				if (fires) {
					states.add("remove-top")
					throw new Thrown("FP324")
				}
				break
		}
		const inner = chain(i + 1, forwarded)
		if (fires && middleware.kind === "twice") {
			states.add("next-twice")
			throw new Thrown("FP318")
		}
		if (fires && middleware.kind === "throwAfter") {
			states.add("throw-after-next")
			throw new Thrown(`m${i}-after`)
		}
		events.push(`m${i}> ${enc(current())}`)
		return `${i}(${repr(inner)})`
	}

	let result: unknown
	let pipelineError: string | null = null
	try {
		result = chain(0, next)
	} catch (caught) {
		pipelineError = (caught as Thrown).code
	}
	let afterError: string | null = null
	if (committed !== undefined && shape.after.kind !== "none") {
		events.push(`after ${source} ${enc(committed)}`)
		if (shape.after.kind === "throw" && committed.a === shape.after.when) {
			states.add("after-throws")
			afterError = "after-boom"
		}
	}
	const error =
		pipelineError !== null && afterError !== null
			? `FP323[${pipelineError},${afterError}]`
			: (pipelineError ?? afterError)
	if (error?.startsWith("FP323")) states.add("both-throw")
	return {
		// A thrown update returns no result, so only its values are observable.
		committed: error === null && committed !== undefined,
		result: error === null ? repr(result) : null,
		transaction:
			error === null && committed !== undefined ? enc(committed) : null,
		values: committed ?? values,
		events,
		error,
	}
}

function model(plan: Plan): Expected {
	const states = new Set<string>()
	let values = clone(plan.initial)
	const steps = plan.steps.map((step) => {
		const result = runStep(plan.shape, values, step, states)
		values = result.values
		return result
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Drivers: the headless tester, and a mounted form for the RHF commit.

const passThrough = <T,>(vendor: string): StandardSchemaV1<T> => ({
	"~standard": {
		version: 1,
		vendor,
		validate: (value) => ({ value: value as T }),
	},
})
const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots(),
})
const plain = (values: unknown): Values =>
	JSON.parse(JSON.stringify(values)) as Values

const errorCode = (error: unknown): string => {
	if (error instanceof AggregateError) {
		return `FP323[${error.errors.map(errorCode).join(",")}]`
	}
	if (!(error instanceof Error)) return String(error)
	return /FP\d+/.exec(error.message)?.[0] ?? error.message
}

type Definition = ReturnType<typeof defineShape>

/** The pipeline a history describes; `events` records what each stage sees. */
function defineShape(shape: Shape, events: string[]) {
	const rowFragment = kit.defineFragment(passThrough<Row>("row"), (ui) => [
		ui.field("v", { control: "text" }),
		ui.field("w", { control: "text" }),
	])
	const middleware = shape.middleware.map(
		(m, i): FormMiddleware<Values, unknown> =>
			(api) =>
			(next) =>
			(transaction) => {
				const incoming = transaction.nextValues
				events.push(
					`m${i}< ${transaction.source.type} ${enc(transaction.previousValues)} → ${enc(incoming)}`,
				)
				const fires = "when" in m && incoming.a === m.when
				let patches = transaction.patches
				if (m.kind === "cancel" && fires) return `${i}x`
				if (m.kind === "throwBefore" && fires) throw new Error(`m${i}-before`)
				if (m.kind === "append") {
					patches = [...patches, { op: "replace", path: [m.key], value: m.lit }]
				}
				if (m.kind === "replace") {
					patches = [{ op: "replace", path: ["a"], value: m.lit }]
				}
				if (m.kind === "removeTop" && fires) {
					patches = [...patches, { op: "remove", path: ["b"] }]
				}
				const inner = next(patches)
				if (m.kind === "twice" && fires) next(patches)
				if (m.kind === "throwAfter" && fires) throw new Error(`m${i}-after`)
				events.push(`m${i}> ${enc(api.getValues())}`)
				return `${i}(${repr(inner)})`
			},
	)
	const { before, after } = shape
	return kit.defineForm(
		passThrough<Values>("values"),
		(ui) => [
			ui.field("a", { control: "text" }),
			ui.field("b", { control: "text" }),
			ui.array("rows", {
				itemDefault: { v: "p", w: "p" },
				children: () => [rowFragment.fields()],
			}),
		],
		{
			...(before.kind === "none"
				? {}
				: {
						beforeUpdate: (draft: Values, transaction) => {
							events.push("before")
							if (before.kind === "derive") {
								draft.b = draft.a
								return undefined
							}
							if (draft.a !== before.when) return undefined
							if (before.kind === "cancel") return false
							if (before.kind === "throw") throw new Error("before-boom")
							draft.a = transaction.previousValues.a
							return undefined
						},
					}),
			...(after.kind === "none"
				? {}
				: {
						afterUpdate: (transaction) => {
							const committed = transaction.nextValues
							events.push(`after ${transaction.source.type} ${enc(committed)}`)
							if (after.kind === "throw" && committed.a === after.when) {
								throw new Error("after-boom")
							}
						},
					}),
			middleware,
		},
	)
}
/** The recipe of an update step: it edits the draft or returns a replacement. */
const updateRecipe =
	(step: Extract<Step, { kind: "update" }>) =>
	(draft: Values): Values | undefined => {
		if (step.copy !== "root") {
			applyUpdate(draft, step)
			return undefined
		}
		return {
			a: step.a ?? draft.a,
			b: step.b ?? draft.b,
			rows: draft.rows.map((r, i) => ({ ...r, ...step.edits[i] })),
		}
	}

function applyUpdate(draft: Values, step: Extract<Step, { kind: "update" }>) {
	if (step.a !== null && draft.a !== step.a) draft.a = step.a
	if (step.b !== null && draft.b !== step.b) draft.b = step.b
	if (step.copy === "rows") draft.rows = draft.rows.map((r) => ({ ...r }))
	for (const [i, edit] of step.edits.entries()) {
		const target = draft.rows[i] as Row
		if (edit?.v !== undefined && target.v !== edit.v) target.v = edit.v
		if (edit?.w !== undefined && target.w !== edit.w) target.w = edit.w
	}
}

const encTransaction = (transaction: unknown) =>
	typeof transaction === "object" && transaction !== null
		? enc((transaction as { nextValues: Values }).nextValues)
		: repr(transaction)

type Outcome = { committed: boolean; result: unknown; transaction?: unknown }
const observed = (
	outcome: Outcome | undefined,
	error: string | null,
	values: Values,
	events: string[],
): StepResult => ({
	committed: outcome?.committed ?? false,
	result: error === null ? repr(outcome?.result) : null,
	transaction:
		error === null && outcome?.committed === true
			? encTransaction(outcome.transaction)
			: null,
	values,
	events: [...events],
	error,
})

function headlessDriver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const events: string[] = []
	let tester: ReturnType<typeof createDefinitionTester<Definition>>
	try {
		tester = createDefinitionTester(defineShape(plan.shape, events), {
			values: clone(plan.initial),
		})
	} catch (caught) {
		// A pipeline that fails to build is an observation, not a crash.
		observe("setup", { error: errorCode(caught) })
		return
	}
	plan.steps.forEach((step, index) => {
		events.length = 0
		let outcome: Outcome | undefined
		let error: string | null = null
		try {
			switch (step.kind) {
				case "set":
					outcome = tester.setValue(step.key, step.value)
					break
				case "setRow":
					outcome = tester.setValue(
						`rows.${step.index}.${step.field}`,
						step.value,
					)
					break
				case "update":
					outcome = tester.update((draft) =>
						updateRecipe(step)(draft as Values),
					)
					break
				case "append":
					outcome = tester.append("rows")
					break
				case "remove":
					outcome = tester.remove("rows", step.index)
					break
				case "move":
					outcome = tester.move("rows", step.from, step.to)
					break
			}
		} catch (caught) {
			error = errorCode(caught)
		}
		observe(
			`step ${index}`,
			observed(outcome, error, plain(tester.values), events),
		)
	})
}

function useShapeForm(definition: ReturnType<typeof defineShape>, plan: Plan) {
	return kit.useForm(definition, { defaultValues: clone(plan.initial) })
}
type MountedForm = ReturnType<typeof useShapeForm>

function mountedDriver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const events: string[] = []
	const definition = defineShape(plan.shape, events)
	const forms: MountedForm[] = []
	function View() {
		const form = useShapeForm(definition, plan)
		forms[0] = form
		return <kit.AutoForm form={form} />
	}
	try {
		render(<View />)
	} catch (caught) {
		observe("setup", { error: errorCode(caught) })
		cleanup()
		return
	}
	try {
		plan.steps.forEach((step, index) => {
			const form = forms[0] as MountedForm
			events.length = 0
			let outcome: Outcome | undefined
			let error: string | null = null
			try {
				act(() => {
					if (step.kind !== "update") throw new Error("not generated")
					outcome = form.update((draft) => updateRecipe(step)(draft as Values))
				})
			} catch (caught) {
				error = errorCode(caught)
			}
			observe(
				`step ${index}`,
				observed(outcome, error, plain(form.api.getValues()), events),
			)
		})
	} finally {
		cleanup()
	}
}

// ---------------------------------------------------------------------------
// Checks: each law compares its part of every step.

type Facet = (
	step: Step,
	actual: StepResult,
	expected: StepResult,
) => [unknown, unknown] | undefined

function checkFacet(law: string, facet: Facet) {
	return (
		plan: Plan,
		observations: ReadonlyArray<Observation>,
		expected: Expected,
	): Verdict => {
		const setup = observations.find((o) => o.checkpoint === "setup")
		if (setup !== undefined) {
			return differs("setup", law, setup.value, { error: null }) ?? pass
		}
		for (const [index, step] of plan.steps.entries()) {
			const checkpoint = `step ${index}`
			const actual = observations.find((o) => o.checkpoint === checkpoint)
				?.value as StepResult | undefined
			const owed = expected.steps[index] as StepResult
			if (actual === undefined) {
				return differs(checkpoint, law, "no observation", owed) ?? pass
			}
			const compared = facet(step, actual, owed)
			if (compared !== undefined) {
				const verdict = differs(checkpoint, law, compared[0], compared[1])
				if (verdict !== undefined) return verdict
			}
			// A divergence this law does not judge belongs to the law that
			// judges it; later steps start from another state, so stop here.
			if (differs(checkpoint, law, actual.values, owed.values) !== undefined) {
				return pass
			}
		}
		return pass
	}
}

const LAWS = {
	commit: "commits the pipeline's values",
	order: "stages run in order",
	result: "returns the commit result",
	errors: "errors keep or prevent the commit",
	rhf: "RHF stores the commit",
} as const

const checks = {
	commit: checkFacet(LAWS.commit, (_step, actual, owed) =>
		owed.error === null
			? [
					{ committed: actual.committed, values: actual.values },
					{ committed: owed.committed, values: owed.values },
				]
			: undefined,
	),
	order: checkFacet(LAWS.order, (_step, actual, owed) => [
		actual.events,
		owed.events,
	]),
	result: checkFacet(LAWS.result, (_step, actual, owed) =>
		owed.error === null
			? [
					{
						committed: actual.committed,
						result: actual.result,
						transaction: actual.transaction,
					},
					{
						committed: owed.committed,
						result: owed.result,
						transaction: owed.transaction,
					},
				]
			: undefined,
	),
	errors: checkFacet(LAWS.errors, (_step, actual, owed) => [
		{ error: actual.error, values: actual.values },
		{ error: owed.error, values: owed.values },
	]),
	rhf: checkFacet(LAWS.rhf, (_step, actual, owed) => [
		{
			committed: actual.committed,
			values: actual.values,
			transaction: actual.transaction,
			events: actual.events,
		},
		{
			committed: owed.committed,
			values: owed.values,
			transaction: owed.transaction,
			events: owed.events,
		},
	]),
}

/** Replaces one step's observation, for calibrations. */
const corruptStep =
	(index: number, change: (r: StepResult) => StepResult) =>
	(trace: ReadonlyArray<Observation>) =>
		trace.map((o) =>
			o.checkpoint === `step ${index}`
				? { ...o, value: change(o.value as StepResult) }
				: o,
		)

// ---------------------------------------------------------------------------
// Constructed histories: each enters the state a law needs, built on a
// generated base whose pipeline it replaces.

const twoRows: Values = {
	a: "p",
	b: "p",
	rows: [
		{ v: "p", w: "q" },
		{ v: "q", w: "r" },
	],
}
const setA = (value: Lit): RawStep => ({ kind: "set", key: "a", value })
const pipeline = (
	middleware: Middleware[],
	before: Before = { kind: "none" },
	after: After = { kind: "record" },
): Shape => ({ before, middleware, after })
const built =
	(shape: Shape, steps: RawStep[]) =>
	(base: History): History => ({
		shape,
		initial: twoRows,
		steps: [...steps, ...base.steps].slice(0, 6),
	})

const constructedHeadless = [
	{
		name: "beforeUpdate derives and middleware appends",
		enters: ["derived", "middleware-append"],
		build: built(
			pipeline([{ kind: "pass" }, { kind: "append", key: "a", lit: "r" }], {
				kind: "derive",
			}),
			[setA("q")],
		),
	},
	{
		name: "beforeUpdate cancels",
		enters: ["cancelled-before"],
		build: built(pipeline([{ kind: "pass" }], { kind: "cancel", when: "q" }), [
			setA("q"),
		]),
	},
	{
		name: "beforeUpdate reverts the edit",
		enters: ["reverted"],
		build: built(pipeline([{ kind: "pass" }], { kind: "revert", when: "q" }), [
			setA("q"),
		]),
	},
	{
		name: "beforeUpdate throws",
		enters: ["throw-before-update"],
		build: built(pipeline([{ kind: "pass" }], { kind: "throw", when: "q" }), [
			setA("q"),
		]),
	},
	{
		name: "middleware cancels",
		enters: ["middleware-cancel"],
		build: built(pipeline([{ kind: "pass" }, { kind: "cancel", when: "q" }]), [
			setA("q"),
		]),
	},
	{
		name: "middleware replaces the patches",
		enters: ["middleware-replace"],
		build: built(pipeline([{ kind: "replace", lit: "r" }, { kind: "pass" }]), [
			{ kind: "setRow", index: 1, field: "v", value: "r" },
		]),
	},
	{
		name: "middleware throws before next",
		enters: ["throw-before-next"],
		build: built(
			pipeline([{ kind: "pass" }, { kind: "throwBefore", when: "q" }]),
			[setA("q")],
		),
	},
	{
		name: "middleware throws after next",
		enters: ["throw-after-next"],
		build: built(
			pipeline([
				{ kind: "pass" },
				{ kind: "throwAfter", when: "q" },
				{ kind: "pass" },
			]),
			[setA("q")],
		),
	},
	{
		name: "middleware calls next twice",
		enters: ["next-twice"],
		build: built(pipeline([{ kind: "twice", when: "q" }, { kind: "pass" }]), [
			setA("q"),
		]),
	},
	{
		name: "middleware removes a top-level key",
		enters: ["remove-top"],
		build: built(pipeline([{ kind: "removeTop", when: "q" }]), [setA("q")]),
	},
	{
		name: "afterUpdate throws",
		enters: ["after-throws"],
		build: built(
			pipeline([{ kind: "pass" }], undefined, { kind: "throw", when: "q" }),
			[setA("q")],
		),
	},
	{
		name: "middleware and afterUpdate throw",
		enters: ["both-throw", "throw-after-next", "after-throws"],
		build: built(
			pipeline([{ kind: "throwAfter", when: "q" }], undefined, {
				kind: "throw",
				when: "q",
			}),
			[setA("q")],
		),
	},
	{
		name: "a recipe without a patch",
		enters: ["no-patch"],
		build: built(pipeline([{ kind: "pass" }]), [setA("p")]),
	},
	{
		name: "an update that copies the rows",
		enters: ["equal-copy"],
		build: built(pipeline([{ kind: "pass" }]), [
			{ kind: "update", a: null, b: null, edits: [], copy: "rows" },
		]),
	},
	{
		name: "an update returns a replacement value",
		enters: ["root-replacement", "derived"],
		build: built(pipeline([{ kind: "pass" }], { kind: "derive" }), [
			{ kind: "update", a: "q", b: null, edits: [{ v: "r" }], copy: "root" },
		]),
	},
	{
		name: "array actions through middleware",
		enters: ["array-action", "middleware-append"],
		build: built(
			pipeline([{ kind: "append", key: "b", lit: "r" }], { kind: "derive" }),
			[
				{ kind: "append" },
				{ kind: "move", from: 0, to: 2 },
				{ kind: "remove", index: 1 },
			],
		),
	},
	{
		name: "middleware drops an array action",
		enters: ["drop-array-action", "array-action"],
		build: built(pipeline([{ kind: "replace", lit: "q" }]), [
			{ kind: "append" },
		]),
	},
]

const constructedMounted = [
	{
		name: "an update edits rows through middleware",
		enters: ["middleware-append", "equal-copy", "root-replacement"],
		build: (base: History): History => ({
			shape: pipeline([{ kind: "append", key: "b", lit: "r" }], {
				kind: "derive",
			}),
			initial: twoRows,
			steps: [
				{
					kind: "update",
					a: "q",
					b: null,
					edits: [{ w: "p" }, { v: "r" }],
					copy: "none",
				},
				{
					kind: "update",
					a: null,
					b: null,
					edits: [null, { w: "q" }],
					copy: "rows",
				},
				{
					kind: "update",
					a: "r",
					b: null,
					edits: [{ v: "q" }],
					copy: "root",
				},
				...base.steps,
			].slice(0, 4) as RawStep[],
		}),
	},
]

const MEASURED = [
	"derived",
	"reverted",
	"cancelled-before",
	"throw-before-update",
	"middleware-append",
	"middleware-replace",
	"middleware-cancel",
	"throw-before-next",
	"throw-after-next",
	"next-twice",
	"remove-top",
	"after-throws",
	"both-throw",
	"no-patch",
	"equal-copy",
	"root-replacement",
	"array-action",
	"drop-array-action",
]

const AUTHORITY = "docs-site/src/pages/middleware.mdx"
const LIMITS =
	"Validation, dirty and touched state, restores, asynchronous results, and api.update are not generated. Updates keep the row count. A recipe that assigns an equal copy of a value produces a patch and commits."

function headlessProperty(
	key: Exclude<keyof typeof checks, "rhf">,
	statement: string,
	authority: string,
	states: string[],
	calibration: {
		history: string
		step: number
		change: (r: StepResult) => StepResult
	},
) {
	oracleProperty({
		id: `managed-update/${key}`,
		law: { statement, authority, limits: LIMITS },
		owns: [
			"src/value-middleware.ts#createValueCoordinator",
			"src/value-middleware.ts#applyBeforeUpdate",
			"src/value-middleware.ts#extendTransaction",
			"src/value-middleware.ts#effectivePatches",
			"src/value-middleware.ts#createTransaction",
			"src/value-middleware.ts#assertNoTopLevelRemoval",
			"src/value-middleware.ts#assertActiveArrayStructure",
			"src/value-middleware.ts#structuralArrayPatches",
		],
		histories: {
			arbitrary: headlessHistories,
			runs: 100,
			fixedSeeds: [20261208],
			states,
			measured: MEASURED.filter((s) => !states.includes(s)),
			constructed: constructedHeadless.map((c) => ({
				...c,
				enters: c.enters.filter((state) => states.includes(state)),
			})),
		},
		resolve,
		model,
		reached: (_plan, _trace, expected) => expected.states,
		driver: headlessDriver,
		check: checks[key],
		calibrations: [
			{
				name: `${key} rejects a corrupted step`,
				law: LAWS[key],
				history: { constructed: calibration.history },
				corrupt: corruptStep(calibration.step, calibration.change),
			},
		],
	})
}

headlessProperty(
	"commit",
	"For every managed update that does not throw, the committed values are the proposal after beforeUpdate, then after the patches each middleware forwards in list order; a recipe without a patch, a cancel from beforeUpdate or middleware, and a beforeUpdate change that brings a control or update proposal back to the current values commit nothing.",
	`${AUTHORITY} ("Change the draft to change the values that commit", "Return without a call to next to cancel the transaction", "A recipe that produces no patches does not create a transaction", "Form, Please reapplies the supplied patches to previousValues").`,
	[
		"derived",
		"middleware-append",
		"middleware-replace",
		"middleware-cancel",
		"cancelled-before",
		"reverted",
		"no-patch",
		"root-replacement",
	],
	{
		history: "beforeUpdate derives and middleware appends",
		step: 0,
		change: (r) => ({ ...r, values: { ...r.values, b: "p" } }),
	},
)

headlessProperty(
	"order",
	"For every managed update with a patch, beforeUpdate runs first; each middleware, in list order, sees the current values as previousValues and the forwarded proposal as nextValues, with the source of the update; code after next runs in reverse order and reads the committed values; afterUpdate runs once after a commit with the final values; nothing runs for a recipe without a patch, and afterUpdate does not run without a commit.",
	`${AUTHORITY} § Hook order and errors (the six steps), § Use the middleware API ("Call api.getValues() after synchronous next to read the committed result").`,
	[
		"derived",
		"middleware-cancel",
		"throw-after-next",
		"no-patch",
		"array-action",
	],
	{
		history: "middleware throws after next",
		step: 0,
		change: (r) => ({ ...r, events: [...r.events].reverse() }),
	},
)

headlessProperty(
	"result",
	"For every managed update that does not throw, the result is committed: true with the final transaction and the value the outermost middleware returned, or committed: false with the value the chain returned, which is undefined when no middleware ran.",
	`${AUTHORITY} § Forward patches once (the FormUpdateResult list); docs/adr/0029-return-a-commit-result-from-managed-updates.md.`,
	["middleware-cancel", "cancelled-before", "no-patch", "equal-copy"],
	{
		history: "middleware cancels",
		step: 0,
		change: (r) => ({ ...r, result: "undefined" }),
	},
)

headlessProperty(
	"errors",
	"For every managed update, a throw in beforeUpdate or in middleware before next commits nothing; a throw after next, a second next, or a throw in afterUpdate keeps the commit and propagates the error; when middleware and afterUpdate both throw, the update throws an FP323 AggregateError of both; a forwarded removal of a top-level key throws FP324 and one that drops a generated array action throws FP325, before the commit.",
	`${AUTHORITY} § Invalid pipeline operations (the table), § Hook order and errors ("afterUpdate still runs when middleware throws after a commit … dispatch throws an AggregateError").`,
	[
		"throw-before-update",
		"throw-before-next",
		"throw-after-next",
		"next-twice",
		"remove-top",
		"after-throws",
		"both-throw",
		"drop-array-action",
	],
	{
		history: "middleware throws after next",
		step: 0,
		change: (r) => ({ ...r, values: { ...r.values, a: "p" } }),
	},
)

oracleProperty({
	id: "managed-update/rhf",
	law: {
		statement:
			"For every form.update on a mounted form, RHF holds the values the pipeline commits, also for rows of a generated array, and keeps its values when the pipeline commits nothing; the committed transaction that middleware after next, afterUpdate, and the result read holds the same complete values.",
		authority: `${AUTHORITY} ("Form, Please applies them to each managed update before React Hook Form (RHF) stores the values", "The value commit completes before next returns"); docs/managed-updates.md § Commit to RHF.`,
		limits: `${LIMITS} The mounted histories use form.update only.`,
	},
	owns: [
		"src/managed-commit.ts#commitManagedTransaction",
		"src/managed-commit.ts#collectChangedLeafPaths",
		"src/managed-commit.ts#topLevelUpdates",
	],
	histories: {
		arbitrary: mountedHistories,
		runs: 25,
		fixedSeeds: [20261208],
		states: ["middleware-append", "equal-copy", "root-replacement"],
		measured: MEASURED.filter(
			(s) =>
				s !== "middleware-append" &&
				s !== "equal-copy" &&
				s !== "root-replacement",
		),
		constructed: constructedMounted,
		bases: 2,
	},
	resolve,
	model,
	reached: (_plan, _trace, expected) => expected.states,
	driver: mountedDriver,
	check: checks.rhf,
	calibrations: [
		{
			name: "rhf rejects a lost row edit",
			law: LAWS.rhf,
			history: { constructed: "an update edits rows through middleware" },
			corrupt: corruptStep(0, (r) => ({
				...r,
				values: {
					...r.values,
					rows: r.values.rows.map((x) => ({ ...x, v: "p" })),
				},
			})),
		},
	],
})
