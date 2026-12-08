/**
 * This oracle owns the `whenHidden` promise of field nodes: which fields a
 * managed update writes because it hides them, and which values it writes,
 * checked on the committed values, the transactions middleware sees, and the
 * resolver calls. It owns `resolveHiddenFieldWrites` in `src/definition.ts`
 * and `applyHiddenFieldWrites` in `src/value-middleware.ts`.
 *
 * ```ts
 * tester.setValue("accountType", "personal") // → companyName gets its whenHidden write, in the same transaction
 * tester.update((d) => { d.rows.reverse() }) // → no write: each row is still itself, and its visibility did not change
 * tester.setValue("rows.0.ship", "no") // → rows.0.address is written, even when row 0 now equals row 1
 * form.api.reset(record); form.update(hide) // → "reset" writes the value from record
 * tester.setContext({ mode: "create" }) // → no write
 * ```
 *
 * Two rows `[{ ship: "yes", address: "Main St" }, { ship: "no", address:
 * "Main St" }]`: the user types "no" into the first Ship. Row 0 now equals
 * the old row 1, whose address was hidden. Is row 0's address "was visible,
 * is hidden", or "was hidden, is hidden"? It is the first: the row was
 * edited in place, so it is compared with what it was.
 *
 * Three parts decide every write. The visibility of a field is its own
 * `visible` and that of every section and array above it, for one set of
 * values and one context. The row pairing says which old row each new row
 * of an array is. The cascade repeats the step while writes hide more
 * fields.
 *
 * For every control edit or `form.update` that `beforeUpdate` does not
 * cancel, a field that declares `whenHidden` receives the write of its
 * action exactly when it was visible before the edit and is hidden after;
 * a field that such a write hides receives its own write in the same
 * transaction; each field is written at most once, even when a later write
 * shows it again; nothing else changes, and middleware sees one transaction
 * with the source of the edit ("A `whenHidden` write can hide another field
 * … Each field receives at most one write in a transaction",
 * docs-site/src/pages/conditional-fields.mdx). A context change, a
 * generated array action on the fields of its array, and a cancelled edit
 * write nothing. `"keep"` and `undefined` write nothing, `{ value }` writes
 * the value, and `"reset"` writes the value at the same path in the current
 * baseline: the `defaultValues` of the form, or the input of the last
 * `form.api.reset(nextInput)` ("Install `nextInput` as the clean
 * baseline", docs-site/src/pages/recipes.mdx). A `"reset"` in an array row
 * that the baseline does not have throws FP125.
 *
 * Rows are paired one to one. A row left unchanged at its index is itself.
 * Each other new row, in order, is the first unpaired old row with an equal
 * value, if there is one: that row moved. The remaining new rows are the
 * remaining old rows, edited, in order. Decision by Rustam Giliaziev
 * (GitHub r13v), 2026-12-08, from the intent of commit 79b5882 ("whenHidden
 * finds a moved row by value").
 *
 * A `whenHidden` resolver runs once per field, in the round of the cascade
 * in which the field first becomes hidden, with the values of that round.
 * Decision by Rustam Giliaziev (GitHub r13v), 2026-12-08.
 *
 * The model computes visibility from the generated definition, pairs rows
 * by the rule above, and runs the cascade; it never calls production. The
 * histories generate a definition (fields at the top or in a section,
 * conditions on switches, other fields or the context, each action form),
 * initial values with zero to three rows, and up to six steps: control
 * edits, `form.update` recipes that reorder and edit rows, context changes,
 * and array actions. The headless driver runs `createDefinitionTester`,
 * which uses the production coordinator; the baseline law runs on a mounted
 * `kit.useForm`, because only a mounted form has `form.api.reset`. The
 * check compares each step's values, commit flag, transaction sources,
 * resolver calls, and error.
 *
 * Limits: an update that turns rows into a rearrangement of the old row
 * values counts as a move, and an update that edits several moved rows
 * pairs them in order, because values alone cannot tell those apart.
 * Updates keep the row count, as a mounted generated array requires.
 * History and persistence restores are not generated: the coordinator
 * skips the step for them outside the owned code. Fields and arrays are
 * never absent, and an update never adds rows, so a `"reset"` of an absent
 * baseline path and a row with no previous row are not generated. A recipe
 * that assigns an equal copy of a value produces a patch and commits.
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

// ---------------------------------------------------------------------------
// Histories: a generated definition, initial values, and steps.

type Lit = "on" | "off" | "x"
type FieldKey = "f0" | "f1" | "f2" | "f3"
type TopKey = "s1" | "s2" | FieldKey
type CondKey = TopKey | "ctx"
type Row = { on: Lit; d: Lit }
type Values = Record<TopKey, Lit> & { rows: Row[] }
type Cond = { key: CondKey; lit: Lit }
type StaticAction =
	| { kind: "keep" }
	| { kind: "reset" }
	| { kind: "value"; lit: Lit }
/** A resolver that writes `write` when `key` equals `lit`, and keeps otherwise. */
type Action =
	| StaticAction
	| { kind: "resolver"; key: CondKey; lit: Lit; write: Lit; bad: boolean }
type FieldShape = {
	inSection: boolean
	cond: Cond | null
	action: Action | null
}
type Shape = {
	fields: [FieldShape, FieldShape, FieldShape, FieldShape]
	section: Cond
	array: Cond | null
	rowAction: StaticAction | null
	/**
	 * What `beforeUpdate` does to a proposal whose `s2` is "x": nothing,
	 * cancel it, or hide the first row's detail.
	 */
	before: "none" | "cancel" | "hideFirstRow"
}
type RawStep =
	| { kind: "set"; path: TopKey; value: Lit }
	| { kind: "setRow"; index: number; field: "on" | "d"; value: Lit }
	| {
			kind: "update"
			top: Partial<Record<TopKey, Lit>>
			order: number[]
			edits: (Partial<Row> | null)[]
	  }
	| { kind: "context"; mode: Lit }
	| { kind: "append" }
	| { kind: "remove"; index: number }
	| { kind: "move"; from: number; to: number }
	| { kind: "rebase"; values: Values }
type History = {
	shape: Shape
	initial: Values
	context: Lit
	steps: RawStep[]
}

/** A step with concrete row positions, as the driver performs it. */
type Step =
	| { kind: "set"; path: TopKey; value: Lit }
	| { kind: "setRow"; index: number; field: "on" | "d"; value: Lit }
	| {
			kind: "update"
			top: Partial<Record<TopKey, Lit>>
			/** New row i is a copy of old row `order[i]`, with `edits[i]` applied. */
			order: number[]
			edits: (Partial<Row> | null)[]
	  }
	| { kind: "context"; mode: Lit }
	| { kind: "append" }
	| { kind: "remove"; index: number }
	| { kind: "move"; from: number; to: number }
	| { kind: "rebase"; values: Values }
type Plan = Omit<History, "steps"> & { steps: Step[] }

const FIELD_KEYS = ["f0", "f1", "f2", "f3"] as const
const TOP_KEYS = ["s1", "s2", ...FIELD_KEYS] as const

const lit = fc.constantFrom<Lit>("on", "off", "x")
const cond = fc.record({
	key: fc.constantFrom<CondKey>("s1", "s2", "f0", "f1", "f2", "f3", "ctx"),
	lit,
})
const staticAction = fc.oneof(
	fc.record({ kind: fc.constant("keep" as const) }),
	fc.record({ kind: fc.constant("reset" as const) }),
	fc.record({ kind: fc.constant("value" as const), lit }),
)
const action = fc.oneof(
	staticAction,
	fc.record({
		kind: fc.constant("resolver" as const),
		key: fc.constantFrom<CondKey>("s1", "s2", "f0", "f1", "f2", "f3", "ctx"),
		lit,
		write: lit,
		// A resolver that returns a bare value is invalid: FP126.
		bad: fc.oneof(
			{ weight: 4, arbitrary: fc.constant(false) },
			{ weight: 1, arbitrary: fc.constant(true) },
		),
	}),
)
const fieldShape = fc.record({
	inSection: fc.boolean(),
	cond: fc.option(cond, { nil: null, freq: 4 }),
	action: fc.option(action, { nil: null, freq: 5 }),
})
const shapeArb = fc.record({
	fields: fc.tuple(fieldShape, fieldShape, fieldShape, fieldShape),
	section: cond,
	array: fc.option(cond, { nil: null }),
	rowAction: fc.option(staticAction, { nil: null, freq: 4 }),
	before: fc.constantFrom<Shape["before"]>("none", "cancel", "hideFirstRow"),
})
const row = fc.record({ on: lit, d: lit })
const valuesArb = fc.record({
	s1: lit,
	s2: lit,
	f0: lit,
	f1: lit,
	f2: lit,
	f3: lit,
	rows: fc.array(row, { maxLength: 3 }),
})
const topPatch = fc.record(
	{ s1: lit, s2: lit, f0: lit, f1: lit, f2: lit, f3: lit },
	{ requiredKeys: [] },
)
const updateStep = fc.record({
	kind: fc.constant("update" as const),
	top: topPatch,
	order: fc.array(fc.nat(9), { maxLength: 3 }),
	edits: fc.array(
		fc.option(fc.record({ on: lit, d: lit }, { requiredKeys: [] }), {
			nil: null,
		}),
		{ maxLength: 3 },
	),
})
const headlessStep = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			kind: fc.constant("set" as const),
			path: fc.constantFrom<TopKey>(...TOP_KEYS),
			value: lit,
		}),
	},
	{
		weight: 2,
		arbitrary: fc.record({
			kind: fc.constant("setRow" as const),
			index: fc.nat(3),
			field: fc.constantFrom<"on" | "d">("on", "d"),
			value: lit,
		}),
	},
	{ weight: 4, arbitrary: updateStep },
	{
		weight: 1,
		arbitrary: fc.record({ kind: fc.constant("context" as const), mode: lit }),
	},
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("append" as const) }) },
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("remove" as const),
			index: fc.nat(3),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("move" as const),
			from: fc.nat(3),
			to: fc.nat(3),
		}),
	},
)
const mountedStep = fc.oneof(
	{ weight: 3, arbitrary: updateStep },
	{
		weight: 1,
		arbitrary: fc.record({
			kind: fc.constant("rebase" as const),
			values: valuesArb,
		}),
	},
)
const headlessHistories: fc.Arbitrary<History> = fc.record({
	shape: shapeArb,
	initial: valuesArb,
	context: lit,
	steps: fc.array(headlessStep, { minLength: 1, maxLength: 6 }),
})
const mountedHistories: fc.Arbitrary<History> = fc.record({
	shape: shapeArb,
	initial: valuesArb,
	context: lit,
	steps: fc.array(mountedStep, { minLength: 1, maxLength: 4 }),
})

/**
 * Gives each step concrete row positions for the row count it meets. A row
 * step without rows edits `s1`; a remove or move without enough rows
 * appends; a rebase keeps the row count, because a mounted generated array
 * cannot change it outside its actions.
 */
function resolve(history: History): Plan {
	const steps: Step[] = []
	for (const step of history.steps) {
		// Legality reads the row count the model reaches on the resolved
		// prefix: an append to a hidden array adds no row.
		const prefix = model({ ...history, steps })
		const length = (prefix.steps.at(-1)?.values.rows ?? history.initial.rows)
			.length
		steps.push(resolveStep(step, length))
	}
	return { ...history, steps }
}

function resolveStep(step: RawStep, length: number): Step {
	switch (step.kind) {
		case "setRow":
			if (length === 0) return { kind: "set", path: "s1", value: step.value }
			return { ...step, index: step.index % length }
		case "update": {
			const keys = Array.from(
				{ length },
				(_, index) => step.order[index] ?? index,
			)
			const order = Array.from({ length }, (_, index) => index).sort(
				(a, b) => (keys[a] ?? 0) - (keys[b] ?? 0) || a - b,
			)
			const edits = Array.from(
				{ length },
				(_, index) => step.edits[index] ?? null,
			)
			return { kind: "update", top: step.top, order, edits }
		}
		case "remove":
			if (length === 0) return { kind: "append" }
			return { kind: "remove", index: step.index % length }
		case "move": {
			if (length < 2) return { kind: "append" }
			const from = step.from % length
			const to = step.to % length
			return { kind: "move", from, to: to === from ? (from + 1) % length : to }
		}
		case "rebase": {
			const rows = Array.from(
				{ length },
				(_, index) => step.values.rows[index] ?? { on: "on", d: "off" },
			)
			return { kind: "rebase", values: { ...step.values, rows } }
		}
		default:
			return step
	}
}

// ---------------------------------------------------------------------------
// Model: visibility, row pairing, and the cascade, from the laws alone.

type Call = { path: string; values: Values }
type StepResult = {
	committed: boolean
	sources: string[]
	values: Values
	calls: Call[]
	error: string | null
}
type Expected = {
	steps: StepResult[]
	/** The states each step entered, for reach. */
	states: string[]
}

const clone = (values: Values): Values => ({
	...values,
	rows: values.rows.map((r) => ({ ...r })),
})
const sameValues = (a: Values, b: Values) =>
	JSON.stringify(a) === JSON.stringify(b)
const holds = (c: Cond | null, values: Values, mode: Lit) =>
	c === null || (c.key === "ctx" ? mode : values[c.key]) === c.lit

/** A field and every section or array above it are visible. */
function topVisible(shape: Shape, key: FieldKey, values: Values, mode: Lit) {
	const field = shape.fields[FIELD_KEYS.indexOf(key)] as FieldShape
	return (
		(!field.inSection || holds(shape.section, values, mode)) &&
		holds(field.cond, values, mode)
	)
}
const arrayVisible = (shape: Shape, values: Values, mode: Lit) =>
	holds(shape.array, values, mode)
const rowDetailVisible = (
	shape: Shape,
	values: Values,
	r: Row | undefined,
	mode: Lit,
) => r !== undefined && arrayVisible(shape, values, mode) && r.on === "on"

/**
 * Pairs each new row with the old row it is: unchanged rows at their index,
 * then equal unpaired old rows (a move), then the rest in order (an edit).
 */
function pairRows(previous: Row[], next: Row[]): (number | undefined)[] {
	const same = (a: Row | undefined, b: Row | undefined) =>
		a !== undefined && b !== undefined && a.on === b.on && a.d === b.d
	const pairs: (number | undefined)[] = next.map((r, index) =>
		same(previous[index], r) ? index : undefined,
	)
	const paired = new Set(pairs.filter((p) => p !== undefined))
	next.forEach((r, index) => {
		if (pairs[index] !== undefined) return
		const match = previous.findIndex((o, k) => !paired.has(k) && same(o, r))
		if (match === -1) return
		pairs[index] = match
		paired.add(match)
	})
	const rest = previous.map((_, k) => k).filter((k) => !paired.has(k))
	next.forEach((_, index) => {
		if (pairs[index] === undefined) pairs[index] = rest.shift()
	})
	return pairs
}

/** The fields that declare `whenHidden`, in definition order. */
function whenHiddenPaths(shape: Shape, values: Values): string[] {
	const top = FIELD_KEYS.filter((_, i) => shape.fields[i]?.action !== null)
	return [
		...top.filter((k) => !shape.fields[FIELD_KEYS.indexOf(k)]?.inSection),
		...top.filter((k) => shape.fields[FIELD_KEYS.indexOf(k)]?.inSection),
		...(shape.rowAction === null
			? []
			: values.rows.map((_, index) => `rows.${index}.d`)),
	]
}

type ModelState = { values: Values; baseline: Values; mode: Lit }

function managedUpdate(
	shape: Shape,
	state: ModelState,
	edit: Values,
	source: string,
	reshapesRows: boolean,
	states: Set<string>,
): StepResult {
	let proposal = edit
	const previous = state.values
	const unchanged: StepResult = {
		committed: false,
		sources: [],
		values: clone(previous),
		calls: [],
		error: null,
	}
	// An array action keeps every proposed patch, so it commits even when
	// the rows it moves are equal (docs/managed-updates.md, Source policies).
	if (!reshapesRows && sameValues(previous, proposal)) {
		states.add("no-op")
		return unchanged
	}
	if (shape.before === "cancel" && proposal.s2 === "x") {
		states.add("cancelled")
		return unchanged
	}
	// beforeUpdate adjusts the proposal before the whenHidden step sees it.
	const first = proposal.rows[0]
	if (
		shape.before === "hideFirstRow" &&
		proposal.s2 === "x" &&
		first !== undefined &&
		first.on !== "off"
	) {
		proposal = clone(proposal)
		;(proposal.rows[0] as Row).on = "off"
		if (reshapesRows) states.add("array-before-hides-row")
	}
	const { mode } = state
	const pairs = pairRows(previous.rows, proposal.rows)
	pairs.forEach((p, index) => {
		if (p !== undefined && p !== index) states.add("row-moved")
	})
	proposal.rows.forEach((r, index) => {
		const own = previous.rows[index]
		const equal = (o: Row) => o.on === r.on && o.d === r.d
		if (
			own !== undefined &&
			!equal(own) &&
			previous.rows.some((o, k) => k !== index && equal(o))
		) {
			states.add("row-equals-other")
		}
	})
	const visibleBefore = (path: string) => {
		if (!path.startsWith("rows.")) {
			return topVisible(shape, path as FieldKey, previous, mode)
		}
		const p = pairs[Number(path.split(".")[1])]
		return rowDetailVisible(
			shape,
			previous,
			p === undefined ? undefined : previous.rows[p],
			mode,
		)
	}
	const visibleNow = (path: string, values: Values) =>
		path.startsWith("rows.")
			? rowDetailVisible(
					shape,
					values,
					values.rows[Number(path.split(".")[1])],
					mode,
				)
			: topVisible(shape, path as FieldKey, values, mode)

	const calls: Call[] = []
	const decided = new Set<string>()
	const current = clone(proposal)
	for (let round = 0; ; round++) {
		const hidden = whenHiddenPaths(shape, current).filter(
			(path) =>
				!decided.has(path) &&
				!(reshapesRows && path.startsWith("rows.")) &&
				visibleBefore(path) &&
				!visibleNow(path, current),
		)
		if (hidden.length === 0) break
		if (round > 0) states.add("cascade")
		const writes: [string, Lit][] = []
		for (const path of hidden) {
			decided.add(path)
			const isRow = path.startsWith("rows.")
			const declared = isRow
				? (shape.rowAction as StaticAction)
				: (shape.fields[FIELD_KEYS.indexOf(path as FieldKey)]?.action as Action)
			let resolved: StaticAction = declared as StaticAction
			if (declared.kind === "resolver") {
				calls.push({ path, values: clone(current) })
				if (round > 0) states.add("resolver-in-later-round")
				if (holds(declared, current, mode) && declared.bad) {
					states.add("invalid-action")
					return { ...unchanged, calls, error: "FP126" }
				}
				resolved = holds(declared, current, mode)
					? { kind: "value", lit: declared.write }
					: { kind: "keep" }
			}
			if (resolved.kind === "keep") continue
			if (resolved.kind === "value") {
				writes.push([path, resolved.lit])
				continue
			}
			if (isRow) {
				const base = state.baseline.rows[Number(path.split(".")[1])]
				if (base === undefined) {
					states.add("reset-without-baseline")
					return { ...unchanged, calls, error: "FP125" }
				}
				writes.push([path, base.d])
			} else {
				writes.push([path, state.baseline[path as FieldKey]])
			}
		}
		for (const [path, value] of writes) {
			states.add("written")
			if (path.startsWith("rows.")) {
				const target = current.rows[Number(path.split(".")[1])] as Row
				target.d = value
			} else {
				current[path as FieldKey] = value
			}
		}
	}
	if (!reshapesRows && sameValues(previous, current)) {
		states.add("no-op")
		if (!sameValues(previous, proposal)) states.add("write-restores")
		return { ...unchanged, calls }
	}
	state.values = current
	return {
		committed: true,
		sources: [source],
		values: clone(current),
		calls,
		error: null,
	}
}

function model(plan: Plan): Expected {
	const states = new Set<string>()
	if (
		plan.shape.rowAction === null &&
		plan.shape.fields.every((f) => f.action === null)
	) {
		states.add("no-when-hidden")
	}
	const state: ModelState = {
		values: clone(plan.initial),
		baseline: clone(plan.initial),
		mode: plan.context,
	}
	const quiet = (): StepResult => ({
		committed: false,
		sources: [],
		values: clone(state.values),
		calls: [],
		error: null,
	})
	const steps = plan.steps.map((step): StepResult => {
		const values = state.values
		switch (step.kind) {
			case "set": {
				const visible =
					step.path === "s1" ||
					step.path === "s2" ||
					topVisible(plan.shape, step.path, values, state.mode)
				if (!visible) {
					states.add("hidden-target")
					return quiet()
				}
				const proposal = clone(values)
				proposal[step.path] = step.value
				return managedUpdate(
					plan.shape,
					state,
					proposal,
					"control",
					false,
					states,
				)
			}
			case "setRow": {
				const r = values.rows[step.index]
				const visible =
					arrayVisible(plan.shape, values, state.mode) &&
					(step.field === "on" || r?.on === "on")
				if (!visible) {
					states.add("hidden-target")
					return quiet()
				}
				const proposal = clone(values)
				;(proposal.rows[step.index] as Row)[step.field] = step.value
				return managedUpdate(
					plan.shape,
					state,
					proposal,
					"control",
					false,
					states,
				)
			}
			case "update": {
				const proposal = clone(values)
				Object.assign(proposal, step.top)
				proposal.rows = step.order.map((k, index) => ({
					...(values.rows[k] as Row),
					...(step.edits[index] ?? {}),
				}))
				return managedUpdate(
					plan.shape,
					state,
					proposal,
					"update",
					false,
					states,
				)
			}
			case "context":
				if (step.mode !== state.mode) states.add("context-change")
				state.mode = step.mode
				return quiet()
			case "rebase":
				states.add("rebase")
				state.values = clone(step.values)
				state.baseline = clone(step.values)
				return quiet()
			default: {
				// A generated array action: hidden arrays do not act, and the
				// fields of the array get no writes.
				if (!arrayVisible(plan.shape, values, state.mode)) {
					states.add("hidden-target")
					return quiet()
				}
				states.add("array-action")
				const proposal = clone(values)
				if (step.kind === "append") proposal.rows.push({ on: "on", d: "off" })
				if (step.kind === "remove") proposal.rows.splice(step.index, 1)
				if (step.kind === "move") {
					const [moved] = proposal.rows.splice(step.from, 1)
					proposal.rows.splice(step.to, 0, moved as Row)
				}
				return managedUpdate(plan.shape, state, proposal, "array", true, states)
			}
		}
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Drivers: the headless tester, and a mounted form for the baseline.

type Context = { readonly mode: Lit }
type Log = { sources: string[]; calls: Call[] }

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
}).forContext<Context>()

const plain = (values: unknown): Values =>
	JSON.parse(JSON.stringify(values)) as Values
const condition = (c: Cond | null) =>
	c === null
		? {}
		: {
				visible: (values: unknown, { context }: { context: Context }) =>
					holds(c, plain(values), context.mode),
			}
const whenHiddenOf = (path: string, a: Action, log: Log) => {
	switch (a.kind) {
		case "keep":
			return "keep" as const
		case "reset":
			return "reset" as const
		case "value":
			return { value: a.lit }
		case "resolver":
			return (values: unknown, { context }: { context: Context }) => {
				log.calls.push({ path, values: plain(values) })
				if (!holds(a, plain(values), context.mode)) return undefined
				return a.bad ? a.write : { value: a.write }
			}
	}
}

/** The definition a history describes; the log records what it observes. */
function defineShape(shape: Shape, log: Log) {
	const rowFragment = kit.defineFragment(passThrough<Row>("row"), (ui) => [
		ui.field("on", { control: "text" }),
		ui.field("d", {
			control: "text",
			visible: (r) => r.on === "on",
			...(shape.rowAction === null
				? {}
				: { whenHidden: whenHiddenOf("row", shape.rowAction, log) as "keep" }),
		}),
	])
	return kit.defineForm(
		passThrough<Values>("values"),
		(ui) => {
			const field = (key: FieldKey) => {
				const f = shape.fields[FIELD_KEYS.indexOf(key)] as FieldShape
				return ui.field(key, {
					control: "text",
					...condition(f.cond),
					...(f.action === null
						? {}
						: { whenHidden: whenHiddenOf(key, f.action, log) as "keep" }),
				})
			}
			const inSection = FIELD_KEYS.filter((_, i) => shape.fields[i]?.inSection)
			return [
				ui.field("s1", { control: "text" }),
				ui.field("s2", { control: "text" }),
				...FIELD_KEYS.filter((_, i) => !shape.fields[i]?.inSection).map(field),
				...(inSection.length === 0
					? []
					: [
							ui.section("sec", {
								...condition(shape.section),
								children: inSection.map(field),
							}),
						]),
				ui.array("rows", {
					...condition(shape.array),
					itemDefault: { on: "on", d: "off" },
					children: () => [rowFragment.fields()],
				}),
			]
		},
		{
			...(shape.before === "none"
				? {}
				: {
						beforeUpdate: (draft: Values) => {
							if (draft.s2 !== "x") return undefined
							if (shape.before === "cancel") return false
							const first = draft.rows[0]
							if (first !== undefined && first.on !== "off") first.on = "off"
							return undefined
						},
					}),
			middleware: [
				() => (next) => (transaction) => {
					log.sources.push(transaction.source.type)
					return next(transaction.patches)
				},
			],
		},
	)
}

const errorCode = (error: unknown) =>
	error instanceof Error
		? (/FP\d+/.exec(error.message)?.[0] ?? `${error.name}: ${error.message}`)
		: String(error)
const sortCalls = (calls: Call[]) =>
	[...calls].sort((a, b) => a.path.localeCompare(b.path))

function applyUpdate(draft: Values, step: Extract<Step, { kind: "update" }>) {
	const old = draft.rows.map((r) => ({ ...r }))
	Object.assign(draft, step.top)
	// The recipe assigns only the row fields that change, as an application
	// writes them: a row copy would still produce an Immer patch and commit.
	step.order.forEach((k, index) => {
		const next = { ...(old[k] as Row), ...(step.edits[index] ?? {}) }
		const current = draft.rows[index] as Row
		if (current.on !== next.on) current.on = next.on
		if (current.d !== next.d) current.d = next.d
	})
}

const createTester = (plan: Plan, log: Log) =>
	createDefinitionTester(defineShape(plan.shape, log), {
		values: clone(plan.initial),
		context: { mode: plan.context },
	})

function headlessDriver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const log: Log = { sources: [], calls: [] }
	let tester: ReturnType<typeof createTester>
	try {
		tester = createTester(plan, log)
	} catch (caught) {
		// A definition that fails to build is an observation, not a crash.
		observe("setup", { error: errorCode(caught) })
		return
	}
	plan.steps.forEach((step, index) => {
		log.sources.length = 0
		log.calls.length = 0
		let committed = false
		let error: string | null = null
		try {
			switch (step.kind) {
				case "set":
					committed = tester.setValue(step.path, step.value).committed
					break
				case "setRow":
					committed = tester.setValue(
						`rows.${step.index}.${step.field}`,
						step.value,
					).committed
					break
				case "update":
					committed = tester.update((draft) => {
						applyUpdate(draft as Values, step)
					}).committed
					break
				case "context":
					tester.setContext({ mode: step.mode })
					break
				case "append":
					committed = tester.append("rows").committed
					break
				case "remove":
					committed = tester.remove("rows", step.index).committed
					break
				case "move":
					committed = tester.move("rows", step.from, step.to).committed
					break
				case "rebase":
					throw new Error("the headless driver cannot rebase")
			}
		} catch (caught) {
			error = errorCode(caught)
		}
		observe(`step ${index}`, {
			committed,
			sources: [...log.sources],
			values: plain(tester.values),
			calls: sortCalls(log.calls),
			error,
		} satisfies StepResult)
	})
}

function useShapeForm(definition: ReturnType<typeof defineShape>, plan: Plan) {
	return kit.useForm(definition, {
		defaultValues: clone(plan.initial),
		context: { mode: plan.context },
	})
}
type MountedForm = ReturnType<typeof useShapeForm>

function mountedDriver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const log: Log = { sources: [], calls: [] }
	let definition: ReturnType<typeof defineShape>
	try {
		definition = defineShape(plan.shape, log)
	} catch (caught) {
		observe("setup", { error: errorCode(caught) })
		return
	}
	const forms: MountedForm[] = []
	function View() {
		const form = useShapeForm(definition, plan)
		forms[0] = form
		return <kit.AutoForm form={form} />
	}
	render(<View />)
	try {
		plan.steps.forEach((step, index) => {
			const form = forms[0] as MountedForm
			log.sources.length = 0
			log.calls.length = 0
			let committed = false
			let error: string | null = null
			try {
				act(() => {
					if (step.kind === "rebase") {
						form.api.reset(clone(step.values))
					} else if (step.kind === "update") {
						committed = form.update((draft) => {
							applyUpdate(draft as Values, step)
						}).committed
					}
				})
			} catch (caught) {
				error = errorCode(caught)
			}
			observe(`step ${index}`, {
				committed,
				sources: [...log.sources],
				values: plain(form.api.getValues()),
				calls: sortCalls(log.calls),
				error,
			} satisfies StepResult)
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

const isEdit = (step: Step) =>
	step.kind === "set" || step.kind === "setRow" || step.kind === "update"
const topOf = (r: StepResult) => ({
	committed: r.committed,
	sources: r.sources,
	top: Object.fromEntries(TOP_KEYS.map((k) => [k, r.values[k]])),
})

const LAWS = {
	hide: "hide writes",
	quiet: "no writes",
	value: "write value",
	rows: "rows stay themselves",
	resolver: "resolver once",
	noop: "no-op commits nothing",
	throw: "no throw on valid input",
} as const

const checks = {
	hide: checkFacet(LAWS.hide, (step, actual, owed) =>
		isEdit(step) && owed.error === null && actual.error === null
			? [topOf(actual), topOf(owed)]
			: undefined,
	),
	quiet: checkFacet(LAWS.quiet, (step, actual, owed) =>
		isEdit(step) && owed.committed
			? undefined
			: [
					{ committed: actual.committed, values: actual.values },
					{ committed: owed.committed, values: owed.values },
				],
	),
	value: checkFacet(LAWS.value, (_step, actual, owed) => [
		actual.values,
		owed.values,
	]),
	rows: checkFacet(LAWS.rows, (step, actual, owed) =>
		isEdit(step) ? [actual.values.rows, owed.values.rows] : undefined,
	),
	// The law does not order calls across fields, so both sides compare sorted.
	resolver: checkFacet(LAWS.resolver, (_step, actual, owed) => [
		sortCalls(actual.calls),
		sortCalls(owed.calls),
	]),
	noop: checkFacet(LAWS.noop, (step, actual, owed) =>
		isEdit(step) && !owed.committed && owed.error === null
			? [
					{ committed: actual.committed, values: actual.values },
					{ committed: owed.committed, values: owed.values },
				]
			: undefined,
	),
	throw: checkFacet(LAWS.throw, (_step, actual, owed) => [
		actual.error,
		owed.error,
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
// generated base so the rest of the history still varies.

const keep: FieldShape = { inSection: false, cond: null, action: null }
const onIf = (key: CondKey): Cond => ({ key, lit: "on" })
const withShape = (base: History, shape: Partial<Shape>): Shape => ({
	...base.shape,
	before: "none",
	...shape,
})
const baseValues = (base: History, values: Partial<Values>): Values => ({
	...base.initial,
	s1: "on",
	s2: "on",
	f0: "on",
	f1: "on",
	f2: "on",
	f3: "on",
	...values,
})

const prepend = (base: History, prefix: RawStep[], max: number): RawStep[] =>
	[...prefix, ...base.steps].slice(0, max)

const valueIfOn = (key: CondKey, lit: Lit): FieldShape => ({
	inSection: false,
	cond: onIf(key),
	action: { kind: "value", lit },
})

const constructedHeadless = [
	{
		name: "an edit hides a field",
		enters: ["written"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [valueIfOn("s1", "x"), keep, keep, keep],
			}),
			initial: baseValues(base, { f0: "off" }),
			steps: prepend(base, [{ kind: "set", path: "s1", value: "off" }], 6),
		}),
	},
	{
		name: "a write hides another field",
		enters: ["cascade"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [valueIfOn("s1", "off"), valueIfOn("f0", "x"), keep, keep],
			}),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "s1", value: "off" }], 6),
		}),
	},
	{
		name: "a resolver runs in a later round",
		enters: ["cascade", "resolver-in-later-round"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [
					valueIfOn("s1", "off"),
					{
						inSection: false,
						cond: onIf("f0"),
						action: {
							kind: "resolver",
							key: "s1",
							lit: "off",
							write: "x",
							bad: false,
						},
					},
					keep,
					keep,
				],
			}),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "s1", value: "off" }], 6),
		}),
	},
	{
		name: "an edited row equals another old row",
		enters: ["row-equals-other", "written"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				array: null,
				rowAction: { kind: "value", lit: "x" },
			}),
			initial: {
				...base.initial,
				rows: [
					{ on: "on", d: "off" },
					{ on: "off", d: "off" },
				],
			},
			steps: prepend(
				base,
				[{ kind: "setRow", index: 0, field: "on", value: "off" }],
				6,
			),
		}),
	},
	{
		name: "a row moves and hides its detail",
		enters: ["row-moved", "written"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				array: null,
				rowAction: { kind: "value", lit: "x" },
			}),
			initial: {
				...base.initial,
				rows: [
					{ on: "on", d: "on" },
					{ on: "off", d: "off" },
				],
			},
			steps: prepend(
				base,
				[
					{
						kind: "update",
						top: {},
						order: [1, 0],
						edits: [null, { on: "off" }],
					},
				],
				6,
			),
		}),
	},
	{
		name: "a reset in a new row",
		enters: ["reset-without-baseline"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, { array: null, rowAction: { kind: "reset" } }),
			initial: { ...base.initial, rows: [] },
			steps: prepend(
				base,
				[
					{ kind: "append" },
					{ kind: "setRow", index: 0, field: "on", value: "off" },
				],
				6,
			),
		}),
	},
	{
		name: "a context change hides a field",
		enters: ["context-change"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [valueIfOn("ctx", "x"), keep, keep, keep],
			}),
			context: "on",
			steps: prepend(base, [{ kind: "context", mode: "off" }], 6),
		}),
	},
	{
		name: "beforeUpdate cancels the edit",
		enters: ["cancelled"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, { before: "cancel" }),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "s2", value: "x" }], 6),
		}),
	},
	{
		name: "the same edit twice",
		enters: ["no-op"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {}),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "s1", value: "on" }], 6),
		}),
	},
	{
		name: "a write restores the edit",
		enters: ["write-restores"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [
					{
						inSection: false,
						cond: onIf("f0"),
						action: { kind: "value", lit: "on" },
					},
					keep,
					keep,
					keep,
				],
			}),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "f0", value: "off" }], 6),
		}),
	},
	{
		name: "beforeUpdate hides a row during an array action",
		enters: ["array-before-hides-row"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				array: null,
				before: "hideFirstRow",
				rowAction: { kind: "value", lit: "x" },
			}),
			initial: {
				...baseValues(base, { s2: "x" }),
				rows: [{ on: "on", d: "on" }],
			},
			steps: prepend(base, [{ kind: "append" }], 6),
		}),
	},
	{
		name: "a resolver returns an invalid action",
		enters: ["invalid-action"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [
					{
						inSection: false,
						cond: onIf("s1"),
						action: {
							kind: "resolver",
							key: "s1",
							lit: "off",
							write: "x",
							bad: true,
						},
					},
					keep,
					keep,
					keep,
				],
			}),
			initial: baseValues(base, {}),
			steps: prepend(base, [{ kind: "set", path: "s1", value: "off" }], 6),
		}),
	},
	{
		name: "a form without whenHidden",
		enters: ["no-when-hidden"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [keep, keep, keep, keep],
				rowAction: null,
			}),
		}),
	},
	{
		name: "an array action",
		enters: ["array-action"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, { array: null }),
			steps: prepend(base, [{ kind: "append" }], 6),
		}),
	},
]

const constructedMounted = [
	{
		name: "a reset after a new baseline",
		enters: ["rebase", "written"],
		build: (base: History): History => ({
			...base,
			shape: withShape(base, {
				fields: [
					{ inSection: false, cond: onIf("s1"), action: { kind: "reset" } },
					keep,
					keep,
					keep,
				],
			}),
			initial: baseValues(base, { f0: "off" }),
			steps: prepend(
				base,
				[
					{ kind: "rebase", values: baseValues(base, { f0: "x" }) },
					{ kind: "update", top: { f0: "on" }, order: [], edits: [] },
					{ kind: "update", top: { s1: "off" }, order: [], edits: [] },
				],
				4,
			),
		}),
	},
]

const MEASURED = [
	"written",
	"cascade",
	"resolver-in-later-round",
	"row-moved",
	"row-equals-other",
	"reset-without-baseline",
	"context-change",
	"cancelled",
	"no-op",
	"hidden-target",
	"array-action",
	"rebase",
	"write-restores",
	"array-before-hides-row",
	"invalid-action",
	"no-when-hidden",
]

const AUTHORITY_DOCS =
	"docs-site/src/pages/conditional-fields.mdx, Reset a hidden field"
const PAIRING_LIMIT =
	"An update that turns rows into a rearrangement of the old row values counts as a move, and several moved and edited rows pair in order. Updates keep the row count. Restores, absent fields and arrays, and updates that add rows are not generated."

function headlessProperty(
	key: keyof typeof checks,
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
		id: `when-hidden/${key}`,
		law: { statement, authority, limits: PAIRING_LIMIT },
		owns: [
			"src/definition.ts#resolveHiddenFieldWrites",
			"src/value-middleware.ts#applyHiddenFieldWrites",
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
	"hide",
	"For every control edit or form.update that beforeUpdate does not cancel, a field with whenHidden receives the write of its action exactly when it was visible (with every ancestor) before the edit and is hidden after; writes that hide further fields add their writes to the same transaction; each field is written at most once; nothing else changes; middleware sees one transaction with the source of the edit.",
	`${AUTHORITY_DOCS}; docs/adr/0027-reset-hidden-field-values-in-managed-updates.md. Decision by Rustam Giliaziev (GitHub r13v), 2026-12-08: a field written in a cascade stays written when a later write shows it again.`,
	["written", "cascade", "no-when-hidden"],
	{
		history: "an edit hides a field",
		step: 0,
		change: (r) => ({ ...r, values: { ...r.values, f0: "off" } }),
	},
)

headlessProperty(
	"quiet",
	"For every context change, generated array action on the fields of its array, edit of a hidden field, and edit that beforeUpdate cancels, no value is written and nothing commits beyond the action itself.",
	`${AUTHORITY_DOCS} ("The form does not apply whenHidden in these cases"); docs-site/src/pages/testing.mdx ("committed … false for a no-op or cancelled proposal").`,
	["context-change", "cancelled", "array-action", "array-before-hides-row"],
	{
		history: "a context change hides a field",
		step: 0,
		change: (r) => ({
			...r,
			values: { ...r.values, f0: r.values.f0 === "x" ? "off" : "x" },
		}),
	},
)

headlessProperty(
	"rows",
	"For every edit that keeps the row count, a row field is compared with the old row its row is paired with: unchanged rows are themselves, other rows equal to an unpaired old row moved from it, and the rest are the remaining old rows edited, in order.",
	`${AUTHORITY_DOCS} ("A form.update that reorders rows finds each moved row by its value"). Decision by Rustam Giliaziev (GitHub r13v), 2026-12-08: rows pair one to one, unchanged rows first, then equal rows, then the rest in order.`,
	["row-moved", "row-equals-other"],
	{
		history: "a row moves and hides its detail",
		step: 0,
		change: (r) => ({
			...r,
			values: {
				...r.values,
				rows: r.values.rows.map((x) => ({ ...x, d: "on" })),
			},
		}),
	},
)

headlessProperty(
	"resolver",
	"For every transaction, a whenHidden resolver runs once per field, in the round of the cascade in which the field first becomes hidden, with the values of that round.",
	`${AUTHORITY_DOCS} ("The form calls it only when the field becomes hidden"). Decision by Rustam Giliaziev (GitHub r13v), 2026-12-08: one call, with the values of the round in which the field becomes hidden.`,
	["resolver-in-later-round"],
	{
		history: "a resolver runs in a later round",
		step: 0,
		change: (r) => ({ ...r, calls: [...r.calls, ...r.calls] }),
	},
)

headlessProperty(
	"noop",
	"For every edit whose recipe assigns only values that change, and whose proposal, after its whenHidden writes, equals the current values, nothing commits and no value changes.",
	'docs-site/src/pages/testing.mdx ("committed, which is false for a no-op"); docs-site/src/pages/middleware.mdx ("A recipe that produces no patches does not create a transaction"). Decision by Rustam Giliaziev (GitHub r13v), 2026-12-08: a recipe that assigns an equal copy produces patches and may commit.',
	["no-op", "write-restores"],
	{
		history: "the same edit twice",
		step: 0,
		change: (r) => ({ ...r, committed: true }),
	},
)

headlessProperty(
	"throw",
	"For every valid definition and edit, the call returns; the only errors are FP125, for a reset in an array row that the baseline does not have, and FP126, for a resolver that returns an invalid action.",
	`${AUTHORITY_DOCS} ("In an array item, \\"reset\\" needs a value at the same path in defaultValues … the form throws a TypeError").`,
	["reset-without-baseline", "invalid-action"],
	{
		history: "a reset in a new row",
		step: 1,
		change: (r) => ({ ...r, error: null }),
	},
)

oracleProperty({
	id: "when-hidden/value",
	law: {
		statement:
			'For every hiding edit, "keep" and undefined write nothing, { value } writes the value, and "reset" writes the value at the same path in the current baseline: the defaultValues of the form, or the input of the last form.api.reset(nextInput).',
		authority: `${AUTHORITY_DOCS} (the action table); docs-site/src/pages/recipes.mdx ("form.api.reset(nextInput) | Install nextInput as the clean baseline").`,
		limits: `${PAIRING_LIMIT} The mounted histories use form.update and form.api.reset only.`,
	},
	owns: [
		"src/definition.ts#resolveHiddenFieldWrites",
		"src/value-middleware.ts#applyHiddenFieldWrites",
	],
	histories: {
		arbitrary: mountedHistories,
		runs: 25,
		fixedSeeds: [20261208],
		states: ["rebase", "written"],
		measured: MEASURED.filter((s) => s !== "rebase" && s !== "written"),
		constructed: constructedMounted,
		bases: 2,
	},
	resolve,
	model,
	reached: (_plan, _trace, expected) => expected.states,
	driver: mountedDriver,
	check: checks.value,
	calibrations: [
		{
			name: "value rejects the mount-time default",
			law: LAWS.value,
			history: { constructed: "a reset after a new baseline" },
			corrupt: corruptStep(2, (r) => ({
				...r,
				values: { ...r.values, f0: "off" },
			})),
		},
	],
})
