/**
 * This oracle owns managed value history: which positions a managed update
 * records, how control edits group, how undo, redo, seek, clear, and journal
 * import move the position and restore values, and what each operation
 * reports. It owns `src/history/history.ts`.
 *
 * ```ts
 * edit name "a" at 0 ms, "b" at 400 ms        // one group: one undo goes back to the value before "a"
 * undo(); form.update(...)                    // the redo position is gone
 * undo() with a middleware that changes t     // "transformed": a new position after the current one
 * undo() with a middleware that throws after next // rejects; the values and the position stay restored
 * api.setValue("name", "raw"); undo()         // "unavailable": the raw values are a boundary
 * ```
 *
 * The user edits `name` at 0 ms and at 400 ms, then edits `t` at 500 ms.
 * How many undo steps go back to the initial values? Two: the two `name`
 * edits are one group, and another path starts a group.
 *
 * For every step, the operation result, the snapshot `index` and `length`,
 * and the current values equal those of a reference history built from
 * docs-site/src/pages/history.mdx: successful managed updates with changed
 * final values add a position and remove the redo positions; consecutive
 * control edits to one path within `groupWindow` of the previous edit share
 * a group; at most `limit` positions are kept before the current one;
 * diverged raw values become a non-undoable boundary at the next managed
 * update or history operation; a restore that middleware cancels does not
 * move; a restore that middleware changes becomes a new position unless
 * it commits the values that were current before it; a failure
 * after the commit rejects without a rollback. In a mounted form, the dirty
 * state after a restore is computed against the original defaults.
 *
 * The model is a list of retained values, a cursor, and the active group; it
 * never calls production. The histories generate `limit` and `groupWindow`
 * and up to eight steps: control edits of top-level and array row fields
 * and updates with a time step, raw
 * writes, undo, redo, seek, clear, and the import of a generated journal.
 * Each step has a policy for one middleware after history: pass, cancel,
 * change `t`, or throw after `next`. The headless driver runs the production
 * coordinator; the mounted driver renders `kit.AutoForm` and uses the
 * generated inputs, `form.update`, and `form.api.setValue`.
 *
 * Limits: restores by another feature, asynchronous middleware results,
 * concurrent operations, `export` contents, subscriber notifications, row
 * IDs, and errors and touched state are not generated. The mounted form does
 * not throw from control edits.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec"
import {
	differs,
	type Observation,
	oracleProperty,
	pass,
	type Verdict,
} from "@tanstack/oracles"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import fc from "fast-check"
import { vi } from "vitest"

import { createFormKit } from "../create-form-kit.js"
import { createDefaultSlots } from "../default-slots/index.js"
import { cloneFormValue } from "../form-value.js"
import { createNativeControls } from "../native-controls/index.js"
import {
	attachValueCoordinatorCapability,
	createValueCoordinator,
	type FormMiddleware,
	type ValueTransaction,
} from "../value-middleware.js"
import {
	createHistoryMiddleware,
	type HistoryHandle,
	type HistoryOperationResult,
} from "./history.js"

// ---------------------------------------------------------------------------
// Histories.

type Lit = "" | "a" | "b"
type Values = { name: Lit; t: string; items: { n: Lit }[] }
type Mw = "pass" | "cancel" | "transform" | "throwAfter"
type ControlPath = "name" | "t" | "items.0.n" | "items.1.n"
type Step =
	| { kind: "control"; path: ControlPath; value: Lit; dt: number; mw: Mw }
	| {
			kind: "update"
			op: "name" | "push" | "pop" | "noop"
			value: Lit
			dt: number
			mw: Mw
	  }
	| { kind: "raw"; value: Lit }
	| { kind: "undo" | "redo"; mw: Mw }
	| { kind: "seek"; index: number; mw: Mw }
	| { kind: "clear" }
	| { kind: "import"; entries: Values[]; index: number; mw: Mw }
type Options = { limit: number; groupWindow: number }
type History = { options: Options; steps: Step[] }

const INITIAL: Values = { name: "a", t: "", items: [{ n: "a" }] }
const lit = fc.constantFrom<Lit>("", "a", "b")
// 750 ms is exactly the default window.
const dt = fc.constantFrom(0, 400, 750, 1000)
const mw = fc.constantFrom<Mw>(
	"pass",
	"pass",
	"pass",
	"cancel",
	"transform",
	"throwAfter",
)
const valuesArb: fc.Arbitrary<Values> = fc.record({
	name: lit,
	t: fc.constantFrom("", "x", "T"),
	items: fc.array(fc.record({ n: lit }), { maxLength: 2 }),
})
const stepArb = (
	policy: fc.Arbitrary<Mw>,
	inputPolicy: fc.Arbitrary<Mw>,
	pushValue: fc.Arbitrary<Lit>,
) =>
	fc.oneof(
		{
			arbitrary: fc.record({
				kind: fc.constant("control" as const),
				path: fc.constantFrom<ControlPath>(
					"name",
					"name",
					"t",
					"items.0.n",
					"items.1.n",
				),
				value: lit,
				dt,
				mw: inputPolicy,
			}),
			weight: 3,
		},
		{
			arbitrary: fc.record({
				kind: fc.constant("update" as const),
				op: fc.constantFrom<"name" | "push" | "pop" | "noop">(
					"name",
					"push",
					"pop",
					"noop",
				),
				value: pushValue,
				dt,
				mw: inputPolicy,
			}),
			weight: 2,
		},
		fc.record({ kind: fc.constant("raw" as const), value: lit }),
		{
			arbitrary: fc.record({
				kind: fc.constantFrom<"undo" | "redo">("undo", "undo", "redo"),
				mw: policy,
			}),
			weight: 3,
		},
		fc.record({
			kind: fc.constant("seek" as const),
			index: fc.nat({ max: 3 }),
			mw: policy,
		}),
		fc.record({ kind: fc.constant("clear" as const) }),
		fc.record({
			kind: fc.constant("import" as const),
			entries: fc.array(valuesArb, { minLength: 1, maxLength: 3 }),
			index: fc.nat({ max: 2 }),
			mw: policy,
		}),
	) as fc.Arbitrary<Step>
const optionsArb: fc.Arbitrary<Options> = fc.record({
	limit: fc.constantFrom(0, 1, 2, Number.POSITIVE_INFINITY),
	groupWindow: fc.constantFrom(0, 750),
})
const headlessHistories: fc.Arbitrary<History> = fc.record({
	options: optionsArb,
	steps: fc.array(stepArb(mw, mw, lit), { minLength: 1, maxLength: 8 }),
})
// A mounted input or array button runs in a React event handler, so it never
// throws, and a generated row starts from itemDefault.
const mountedHistories: fc.Arbitrary<History> = fc.record({
	options: optionsArb,
	steps: fc.array(
		stepArb(
			mw,
			fc.constantFrom<Mw>("pass", "pass", "cancel", "transform"),
			fc.constant<Lit>(""),
		),
		{ minLength: 1, maxLength: 8 },
	),
})

// ---------------------------------------------------------------------------
// Model: the documented history as a list of values, a cursor, and a group.

type Snapshot = {
	index: number
	length: number
	canUndo: boolean
	canRedo: boolean
}
type StepResult = {
	result: string | null
	snapshot: Snapshot
	values: Values
	/** The mounted dirty state, compared after an applied or transformed restore. */
	dirty?: boolean
}
type Expected = { steps: StepResult[]; states: string[] }

const enc = (v: Values) => JSON.stringify(copy(v))
const same = (a: Values, b: Values) => enc(a) === enc(b)
const copy = (v: Values): Values => ({
	name: v.name,
	t: v.t,
	items: v.items.map((i) => ({ n: i.n })),
})
const transformed = (v: Values): Values => ({ ...copy(v), t: "T" })

/** The row index of a control edit inside `items`, or undefined for a top-level path. */
const rowOf = (path: ControlPath) =>
	path.startsWith("items.") ? Number(path.split(".")[1]) : undefined

/** A control edit of a row that does not exist changes nothing. */
const missingRow = (values: Values, step: Step) => {
	if (step.kind !== "control") return false
	const row = rowOf(step.path)
	return row !== undefined && values.items[row] === undefined
}

function writeControl(draft: Values, path: ControlPath, value: Lit) {
	const row = rowOf(path)
	if (row !== undefined) (draft.items[row] as { n: Lit }).n = value
	else if (path === "name") draft.name = value
	else draft.t = value
}

function propose(live: Values, step: Step): Values {
	const next = copy(live)
	if (step.kind === "control") {
		writeControl(next, step.path, step.value)
	} else if (step.kind === "update") {
		if (step.op === "name") next.name = step.value
		if (step.op === "push") next.items.push({ n: step.value })
		if (step.op === "pop") next.items.pop()
	}
	return next
}

function model(history: History): Expected {
	const { limit, groupWindow } = history.options
	const states = new Set<string>()
	let live = copy(INITIAL)
	let entries = [copy(INITIAL)]
	let cursor = 0
	let group: { path: string; last: number } | null = null
	let now = 1000

	const adopt = (values: Values) => {
		if (same(entries[cursor] as Values, values)) return
		entries = [copy(values)]
		cursor = 0
		group = null
		states.add("boundary")
	}
	const truncate = () => {
		if (cursor < entries.length - 1) states.add("redo-truncated")
		entries = entries.slice(0, cursor + 1)
	}
	const push = (values: Values) => {
		entries.push(copy(values))
		cursor = entries.length - 1
		const excess = entries.length - 1 - limit
		if (excess > 0) {
			entries.splice(0, excess)
			cursor = Math.max(0, cursor - excess)
			states.add("compacted")
		}
	}
	const record = (next: Values, step: Step) => {
		adopt(live)
		if (same(live, next)) {
			states.add("equal-commit")
			return
		}
		truncate()
		const path = step.kind === "control" ? step.path : null
		if (path !== null && group !== null && group.path === path) {
			if (now - group.last <= groupWindow) {
				entries[cursor] = copy(next)
				group.last = now
				states.add("grouped")
				return
			}
			states.add("group-expired")
		}
		push(next)
		group = groupWindow > 0 && path !== null ? { path, last: now } : null
	}
	const restore = (
		target: Values,
		targetIndex: number,
		policy: Mw,
		journal?: { entries: Values[]; index: number },
	): string => {
		if (policy === "cancel") {
			states.add("restore-cancelled")
			return "cancelled"
		}
		const committed = policy === "transform" ? transformed(target) : target
		const previous = live
		live = copy(committed)
		let outcome: HistoryOperationResult
		if (same(committed, target)) {
			if (journal === undefined) cursor = targetIndex
			else {
				entries = journal.entries.map(copy)
				cursor = journal.index
			}
			outcome = "applied"
		} else if (same(committed, previous)) {
			// Values equal to the previous values add no position.
			outcome = "transformed"
			states.add("transformed-to-current")
		} else {
			if (cursor < entries.length - 1) states.add("transformed-after-undo")
			truncate()
			push(committed)
			outcome = "transformed"
			states.add("restore-transformed")
		}
		group = null
		if (policy === "throwAfter") {
			states.add("restore-error")
			return "error"
		}
		return outcome
	}

	const steps = history.steps.map((step): StepResult => {
		let result: string | null = null
		switch (step.kind) {
			case "control":
			case "update": {
				now += step.dt
				if (missingRow(live, step)) {
					result = "skipped"
					break
				}
				if (step.kind === "control" && rowOf(step.path) !== undefined) {
					states.add("row-edit")
				}
				const proposal = propose(live, step)
				if (same(proposal, live)) {
					states.add("no-patch")
					result = "not committed"
					break
				}
				if (step.mw === "cancel") {
					states.add("update-cancelled")
					result = "not committed"
					break
				}
				const committed =
					step.mw === "transform" ? transformed(proposal) : proposal
				record(committed, step)
				live = committed
				result = "committed"
				if (step.mw === "throwAfter") {
					states.add("update-error")
					result = "error"
				}
				break
			}
			case "raw":
				if (live.name !== step.value) states.add("raw")
				live = { ...live, name: step.value }
				result = "done"
				break
			case "undo":
			case "redo":
			case "seek": {
				adopt(live)
				group = null
				const target =
					step.kind === "seek"
						? step.index
						: cursor + (step.kind === "undo" ? -1 : 1)
				if (target < 0 || target >= entries.length) {
					states.add("unavailable")
					result = "unavailable"
					break
				}
				if (target === cursor) states.add("seek-current")
				result = restore(entries[target] as Values, target, step.mw)
				break
			}
			case "clear":
				adopt(live)
				entries = [copy(live)]
				cursor = 0
				group = null
				result = "done"
				break
			case "import": {
				adopt(live)
				group = null
				if (step.entries.length - 1 > limit) {
					states.add("import-rejected")
					result = "FP405"
					break
				}
				const r = restore(
					step.entries[step.index] as Values,
					step.index,
					step.mw,
					{ entries: step.entries, index: step.index },
				)
				if (r === "applied") states.add("import-applied")
				result = r
				break
			}
		}
		return {
			result,
			snapshot: {
				index: cursor,
				length: entries.length - 1,
				canUndo: cursor > 0,
				canRedo: cursor < entries.length - 1,
			},
			values: copy(live),
			dirty: !same(live, INITIAL),
		}
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Drivers.

const plain = (value: unknown): Values => {
	const v = value as Values
	return {
		name: v.name,
		t: v.t,
		items: v.items.map((i) => ({ n: i.n })),
	}
}

/** The middleware after history: its policy is the one of the current step. */
function policyMiddleware(current: { mw: Mw }): FormMiddleware<Values> {
	return () => (next) => (transaction) => {
		if (current.mw === "cancel") return "cancelled"
		const patches =
			current.mw === "transform"
				? [
						...transaction.patches,
						{ op: "replace" as const, path: ["t"], value: "T" },
					]
				: transaction.patches
		const result = next(patches)
		if (current.mw === "throwAfter") throw new Error("after next")
		return result
	}
}

const mwOf = (step: Step): Mw => ("mw" in step ? step.mw : "pass")

async function historyOperation(
	history: HistoryHandle<Values>,
	step: Step,
): Promise<string | null> {
	try {
		switch (step.kind) {
			case "undo":
				return await history.undo()
			case "redo":
				return await history.redo()
			case "seek":
				return await history.seek(step.index)
			case "clear":
				history.clear()
				return "done"
			case "import":
				return await history.import({
					version: 1,
					entries: step.entries.map(copy),
					index: step.index,
				})
			default:
				throw new Error("not a history operation")
		}
	} catch (caught) {
		return errorCode(caught)
	}
}

/** The FP code of a library error; "error" for a middleware failure. */
const errorCode = (caught: unknown) =>
	/\[(FP\d+)\]/.exec(String(caught))?.[1] ?? "error"

const recipe = (step: Step) => (draft: Values) => {
	if (step.kind === "control") {
		writeControl(draft, step.path, step.value)
	} else if (step.kind === "update") {
		if (step.op === "name") draft.name = step.value
		if (step.op === "push") draft.items.push({ n: step.value })
		if (step.op === "pop") draft.items.pop()
	}
}

function withClock<T>(run: (advance: (ms: number) => void) => Promise<T>) {
	vi.useFakeTimers({ toFake: ["Date"], now: 1000 })
	let now = 1000
	return run((ms) => {
		now += ms
		vi.setSystemTime(now)
	}).finally(() => vi.useRealTimers())
}

async function headlessDriver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	await withClock(async (advance) => {
		let values = copy(INITIAL)
		const current = { mw: "pass" as Mw }
		const feature = createHistoryMiddleware(history.options)
		const commit = (transaction: ValueTransaction<Values>): void => {
			values = cloneFormValue(transaction.nextValues as Values)
		}
		const coordinator = createValueCoordinator<Values, undefined>({
			commit,
			getContext: () => undefined,
			getValues: () => values,
			middleware: [feature, policyMiddleware(current)],
			restore: commit,
		})
		const form = {
			api: {},
			context: undefined,
			definition: {},
			update: coordinator.update,
		} as unknown as Parameters<typeof feature.handle>[0]
		attachValueCoordinatorCapability(form, coordinator)
		const handle = feature.handle(form) as unknown as HistoryHandle<Values>

		for (const [index, step] of history.steps.entries()) {
			current.mw = mwOf(step)
			let result: string | null
			if (missingRow(values, step)) {
				advance((step as { dt: number }).dt)
				result = "skipped"
			} else if (step.kind === "control" || step.kind === "update") {
				advance(step.dt)
				try {
					const outcome =
						step.kind === "control"
							? coordinator.dispatch(recipe(step), {
									path: step.path,
									type: "control",
								})
							: coordinator.update(recipe(step))
					result = outcome.committed ? "committed" : "not committed"
				} catch (caught) {
					result = errorCode(caught)
				}
			} else if (step.kind === "raw") {
				values = { ...values, name: step.value }
				result = "done"
			} else {
				result = await historyOperation(handle, step)
			}
			const { index: i, length, canUndo, canRedo } = handle.getSnapshot()
			observe(`step ${index}`, {
				result,
				snapshot: { index: i, length, canUndo, canRedo },
				values: plain(values),
			} satisfies StepResult)
		}
	})
}

const passThrough: StandardSchemaV1<Values> = {
	"~standard": {
		version: 1,
		vendor: "history",
		validate: (value) => ({ value: value as Values }),
	},
}
const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots({
		i18n: { arrayAdd: "ADD", arrayRemove: "REMOVE" },
	}),
})

async function mountedDriver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	await withClock(async (advance) => {
		const current = { mw: "pass" as Mw }
		const feature = createHistoryMiddleware(history.options)
		const definition = kit.defineForm(
			passThrough,
			(ui) => [
				ui.field("name", { control: "text", label: "name" }),
				ui.field("t", { control: "text", label: "t" }),
				ui.array("items", {
					label: "items",
					itemDefault: { n: "" },
					children: (row) => [row.field("n", { control: "text", label: "n" })],
				}),
			],
			{ middleware: [feature, policyMiddleware(current)] },
		)
		const forms: ReturnType<typeof useHistoryForm>[] = []
		function useHistoryForm() {
			return kit.useForm(definition, { defaultValues: copy(INITIAL) })
		}
		function View() {
			const form = useHistoryForm()
			// Reading isDirty in render subscribes to it.
			void form.api.formState.isDirty
			forms[0] = form
			return <kit.AutoForm form={form} />
		}
		const root = render(<View />).container
		try {
			const form = () => forms[0] as ReturnType<typeof useHistoryForm>
			const handle = feature.handle(form()) as unknown as HistoryHandle<Values>
			for (const [index, step] of history.steps.entries()) {
				current.mw = mwOf(step)
				let result: string | null = null
				await act(async () => {
					if (step.kind === "control") {
						advance(step.dt)
						// A missing row has no input, so the edit does nothing.
						const input = root.querySelector(`input[name="${step.path}"]`)
						if (input !== null) {
							fireEvent.change(input, { target: { value: step.value } })
						}
					} else if (step.kind === "update" && step.op === "push") {
						advance(step.dt)
						const add = [...root.querySelectorAll("button")].find(
							(b) => b.textContent === "ADD",
						)
						fireEvent.click(add as HTMLElement)
					} else if (step.kind === "update" && step.op === "pop") {
						advance(step.dt)
						const rows = root.querySelectorAll('[aria-label="REMOVE"]')
						const last = rows[rows.length - 1]
						if (last !== undefined) fireEvent.click(last)
					} else if (step.kind === "update") {
						advance(step.dt)
						try {
							const outcome = form().update(recipe(step))
							result = outcome.committed ? "committed" : "not committed"
						} catch (caught) {
							result = errorCode(caught)
						}
					} else if (step.kind === "raw") {
						form().api.setValue("name", step.value)
						result = "done"
					} else {
						result = await historyOperation(handle, step)
					}
				})
				const { index: i, length, canUndo, canRedo } = handle.getSnapshot()
				observe(`step ${index}`, {
					result,
					snapshot: { index: i, length, canUndo, canRedo },
					values: plain(form().api.getValues()),
					dirty: form().api.formState.isDirty,
				} satisfies StepResult)
			}
		} finally {
			cleanup()
		}
	})
}

// ---------------------------------------------------------------------------
// Checks.

type Facet = (
	step: Step,
	actual: StepResult,
	owed: StepResult,
) => [unknown, unknown]

function checkFacet(law: string, facet: Facet) {
	return (
		history: History,
		observations: ReadonlyArray<Observation>,
		expected: Expected,
	): Verdict => {
		for (const [index, step] of history.steps.entries()) {
			const checkpoint = `step ${index}`
			const owed = expected.steps[index] as StepResult
			const actual = observations.find((o) => o.checkpoint === checkpoint)
				?.value as StepResult | undefined
			if (actual === undefined) {
				return differs(checkpoint, law, "no observation", owed) ?? pass
			}
			const [a, b] = facet(step, actual, owed)
			const verdict = differs(checkpoint, law, a, b)
			if (verdict !== undefined) return verdict
		}
		return pass
	}
}

const LAWS = {
	navigation: "each operation reports the documented result and position",
	values: "each step leaves the documented current values",
	rhf: "a mounted form restores values, position, and dirty state",
} as const

const corruptStep =
	(index: number, change: (r: StepResult) => StepResult) =>
	(trace: ReadonlyArray<Observation>) =>
		trace.map((o) =>
			o.checkpoint === `step ${index}`
				? { ...o, value: change(o.value as StepResult) }
				: o,
		)

// ---------------------------------------------------------------------------
// Constructed histories.

const edit = (
	path: ControlPath,
	value: Lit,
	ms: number,
	policy: Mw = "pass",
): Step => ({ kind: "control", path, value, dt: ms, mw: policy })
const undo = (policy: Mw = "pass"): Step => ({ kind: "undo", mw: policy })
const built =
	(options: Options, steps: Step[]) =>
	(base: History): History => ({
		options,
		steps: [...steps, ...base.steps].slice(0, 8),
	})
const grouped: Options = { limit: 2, groupWindow: 750 }
const unbounded: Options = { limit: Number.POSITIVE_INFINITY, groupWindow: 0 }

const constructed = [
	{
		name: "a grouped edit, an expired window, and undo",
		enters: ["grouped", "group-expired"],
		build: built(grouped, [
			edit("name", "b", 0),
			edit("name", "", 400),
			edit("name", "b", 1000),
			undo(),
		]),
	},
	{
		name: "grouped row field edits and undo",
		enters: ["row-edit", "grouped"],
		build: built(grouped, [
			edit("items.0.n", "b", 0),
			edit("items.0.n", "", 400),
			edit("items.1.n", "b", 0),
			undo(),
		]),
	},
	{
		name: "an update after undo",
		enters: ["redo-truncated"],
		build: built(unbounded, [
			edit("name", "b", 0),
			undo(),
			{ kind: "update", op: "push", value: "", dt: 0, mw: "pass" },
		]),
	},
	{
		name: "a cancelled, a transformed, and a failed undo",
		enters: ["restore-cancelled", "restore-transformed", "restore-error"],
		build: built(unbounded, [
			edit("name", "b", 0),
			edit("name", "", 0),
			undo("cancel"),
			undo("transform"),
			undo("throwAfter"),
		]),
	},
	{
		name: "a transformed undo after another undo",
		enters: ["transformed-after-undo", "restore-transformed"],
		build: built(unbounded, [
			edit("name", "b", 0),
			edit("name", "", 0),
			undo(),
			undo("transform"),
			{ kind: "redo", mw: "pass" },
		]),
	},
	{
		name: "retention drops a position while a group continues",
		enters: ["compacted", "grouped"],
		build: built({ limit: 1, groupWindow: 750 }, [
			edit("name", "b", 0),
			edit("t", "a", 1000),
			edit("t", "b", 750),
			undo(),
		]),
	},
	{
		name: "an undo that middleware turns back into the current values",
		enters: ["transformed-to-current"],
		build: built(unbounded, [
			edit("t", "a", 0, "transform"),
			undo("transform"),
			undo(),
		]),
	},
	{
		name: "raw values before undo",
		enters: ["raw", "boundary", "unavailable"],
		build: built(unbounded, [
			edit("name", "b", 0),
			{ kind: "raw", value: "" },
			undo(),
		]),
	},
	{
		name: "retention drops the oldest positions",
		enters: ["compacted"],
		build: built({ limit: 1, groupWindow: 0 }, [
			edit("name", "b", 0),
			edit("t", "a", 0),
			undo(),
			undo(),
		]),
	},
	{
		name: "a journal import and an oversized one",
		enters: ["import-applied", "import-rejected"],
		build: built({ limit: 1, groupWindow: 0 }, [
			{
				kind: "import",
				entries: [copy(INITIAL), { name: "b", t: "", items: [] }],
				index: 0,
				mw: "pass",
			},
			{
				kind: "import",
				entries: [copy(INITIAL), copy(INITIAL), copy(INITIAL)],
				index: 1,
				mw: "pass",
			},
		]),
	},
	{
		name: "a managed update that a middleware changes and one that fails",
		enters: ["update-error", "update-cancelled", "equal-commit"],
		build: built(unbounded, [
			{ kind: "update", op: "name", value: "b", dt: 0, mw: "throwAfter" },
			{ kind: "update", op: "name", value: "a", dt: 0, mw: "cancel" },
			edit("t", "a", 0, "transform"),
			edit("t", "b", 0, "transform"),
		]),
	},
]

const STATES = [
	"row-edit",
	"grouped",
	"group-expired",
	"redo-truncated",
	"compacted",
	"raw",
	"boundary",
	"unavailable",
	"restore-cancelled",
	"restore-transformed",
	"restore-error",
	"import-applied",
	"import-rejected",
	"update-error",
	"update-cancelled",
	"equal-commit",
	"no-patch",
	"seek-current",
	"transformed-after-undo",
	"transformed-to-current",
]
const AUTHORITY = "docs-site/src/pages/history.mdx"
const LIMITS =
	"Restores by another feature, asynchronous middleware results, concurrent operations, export contents, notifications, row IDs, errors, and touched state are not generated. Mounted control edits do not throw."

function property(
	key: keyof typeof LAWS,
	statement: string,
	options: {
		arbitrary: fc.Arbitrary<History>
		runs: number
		driver: typeof headlessDriver
		states: string[]
		/** Constructed histories that this arbitrary cannot generate. */
		skip?: string[]
		facet: Facet
		calibration: {
			history: string
			step: number
			change: (r: StepResult) => StepResult
		}
	},
) {
	oracleProperty({
		id: `history/${key}`,
		law: { statement, authority: AUTHORITY, limits: LIMITS },
		owns: ["src/history/history.ts"],
		histories: {
			arbitrary: options.arbitrary,
			runs: options.runs,
			fixedSeeds: [20261209],
			states: options.states,
			measured: STATES.filter((s) => !options.states.includes(s)),
			constructed: constructed
				.filter((c) => !options.skip?.includes(c.name))
				.map((c) => ({
					...c,
					enters: c.enters.filter((state) => options.states.includes(state)),
				})),
			bases: 2,
		},
		// A journal index wraps into its entries.
		resolve: (history: History): History => ({
			...history,
			steps: history.steps.map((step) =>
				step.kind === "import"
					? { ...step, index: step.index % step.entries.length }
					: step,
			),
		}),
		model,
		reached: (_history, _trace, expected) => expected.states,
		driver: options.driver,
		check: checkFacet(LAWS[key], options.facet),
		calibrations: [
			{
				name: `${key} rejects a corrupted step`,
				law: LAWS[key],
				history: { constructed: options.calibration.history },
				corrupt: corruptStep(
					options.calibration.step,
					options.calibration.change,
				),
			},
		],
	})
}

const HEADLESS_STATES = STATES.filter(
	(s) => s !== "seek-current" && s !== "no-patch",
)

property(
	"navigation",
	"For every step, the operation result and the snapshot index and length equal those of the documented history: managed updates with changed final values add a position and remove redo positions, control edits to one path within groupWindow of the previous edit share a group, at most limit positions stay before the current one, diverged raw values become a boundary, and a restore is applied, cancelled, transformed into a new position unless it commits the previous values, or rejected after its commit.",
	{
		arbitrary: headlessHistories,
		runs: 100,
		driver: headlessDriver,
		states: HEADLESS_STATES,
		facet: (_step, actual, owed) => [
			{ result: actual.result, snapshot: actual.snapshot },
			{ result: owed.result, snapshot: owed.snapshot },
		],
		calibration: {
			history: "a grouped edit, an expired window, and undo",
			step: 3,
			change: (r) => ({ ...r, snapshot: { ...r.snapshot, index: 0 } }),
		},
	},
)

property(
	"values",
	"For every step, the current values equal those of the documented history: a restore brings back the retained values or the values its middleware committed, and a failure after the commit does not roll back.",
	{
		arbitrary: headlessHistories,
		runs: 100,
		driver: headlessDriver,
		states: [
			"row-edit",
			"grouped",
			"restore-transformed",
			"restore-error",
			"import-applied",
		],
		facet: (_step, actual, owed) => [actual.values, owed.values],
		calibration: {
			history: "a cancelled, a transformed, and a failed undo",
			step: 2,
			change: (r) => ({ ...r, values: { ...r.values, name: "a" } }),
		},
	},
)

property(
	"rhf",
	"In a mounted form, every step leaves the values, the snapshot index and length, and the result of the documented history, and an applied or transformed restore leaves the dirty state computed against the original defaults.",
	{
		arbitrary: mountedHistories,
		runs: 25,
		driver: mountedDriver,
		states: [
			"row-edit",
			"grouped",
			"restore-transformed",
			"boundary",
			"import-applied",
		],
		skip: ["a managed update that a middleware changes and one that fails"],
		facet: (step, actual, owed) => {
			const restored =
				owed.result === "applied" || owed.result === "transformed"
			// A generated input or array button reports no result.
			const event =
				step.kind === "control" ||
				(step.kind === "update" && (step.op === "push" || step.op === "pop"))
			const result = event ? null : owed.result
			return [
				{
					result: actual.result,
					snapshot: actual.snapshot,
					values: actual.values,
					dirty: restored ? actual.dirty : null,
				},
				{
					result,
					snapshot: owed.snapshot,
					values: owed.values,
					dirty: restored ? owed.dirty : null,
				},
			]
		},
		calibration: {
			history: "a cancelled, a transformed, and a failed undo",
			step: 3,
			change: (r) => ({ ...r, dirty: !r.dirty }),
		},
	},
)
