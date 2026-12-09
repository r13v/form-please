/**
 * This oracle owns `form.array(path).reconcile`: which rows a selection keeps,
 * creates, and removes, which errors it reports, and how row values, touched
 * state, errors, external issues, DOM rows, and history follow the selection.
 * It owns `src/array-reconcile.ts`.
 *
 * ```ts
 * rows a, b; edit b.name; reconcile(["b", "c"])  // b keeps its edit and moves to 0; c comes from create
 * reconcile(["a", "a"])                         // FP306; values unchanged
 * reconcile(current keys)                       // not committed; create does not run
 * middleware changes rows.0.id                  // FP310; values unchanged
 * ```
 *
 * The user touches the name of row b, the server sets an error on it, and an
 * external issue marks the note of row b. Then the selection becomes
 * ["b", "c"]. Where are the touched state, the error, and the issue? At row
 * index 0, with b; row c at index 1 has none of them.
 *
 * For every step, the result, the row values, the `create` calls, the
 * metadata of each row, the array-level error, the DOM row of each retained
 * key, and the history length equal those of a reference built from
 * docs-site/src/pages/reconcile.mdx and the external issue rules in
 * docs-site/src/pages/api.mdx: rows follow the selected keys in order;
 * retained rows keep their values, touched state, errors, and issues; new
 * rows come from one `create` call each; removed rows lose their metadata;
 * array-level errors stay; an unchanged selection, a cancel, and every
 * rejection leave values unchanged and record no history step; a success
 * records one step.
 *
 * The model is a list of rows with their metadata, keyed by the row key; it
 * never calls production. The histories generate up to eight steps: name and
 * note edits through the generated inputs, a blur, `api.setError` on a row
 * name and on `rows.root`, `form.setIssues` on row notes, and reconcile with a
 * selection from four keys, a `create` policy (correct, wrong key, not an object, throws),
 * and a middleware policy (pass, cancel, change `t`, change a row key).
 *
 * Limits: schema validation and its issue paths, nested arrays, other mounted
 * arrays, nullable, application-owned, or unmounted arrays, invalid or
 * duplicate current keys, an error set on the array path itself, focus, undo,
 * and native RHF subscriber notifications are not generated.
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

import { createFormKit } from "./create-form-kit.js"
import { createDefaultSlots } from "./default-slots/index.js"
import { createHistoryMiddleware, type HistoryHandle } from "./history/index.js"
import { createNativeControls } from "./native-controls/index.js"
import type { FormMiddleware } from "./value-middleware.js"

// ---------------------------------------------------------------------------
// Histories.

type Key = "a" | "b" | "c" | "d"
type Row = { id: string; name: string; note: string }
type Values = { t: string; rows: Row[] }
type Mw = "pass" | "cancel" | "transform" | "rekey"
type Create = "ok" | "wrongKey" | "notObject" | "throws"
type Step =
	| { kind: "edit"; slot: number; field: "name" | "note"; value: string }
	| { kind: "touch"; slot: number }
	| { kind: "error"; slot: number }
	| { kind: "issue"; slots: number[] }
	| { kind: "root" }
	| { kind: "reconcile"; keys: Key[]; mw: Mw; create: Create }
type History = { steps: Step[] }

const KEYS: Key[] = ["a", "b", "c", "d"]
const row = (id: string): Row => ({ id, name: "", note: "" })
const INITIAL: Values = { t: "", rows: [row("a"), row("b")] }

const slot = fc.nat({ max: 3 })
const keysArb = fc.oneof(
	{ arbitrary: fc.shuffledSubarray(KEYS), weight: 5 },
	{
		arbitrary: fc.array(fc.constantFrom(...KEYS), { maxLength: 3 }),
		weight: 1,
	},
)
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	{
		arbitrary: fc.record({
			kind: fc.constant("edit" as const),
			slot,
			field: fc.constantFrom<"name" | "note">("name", "note"),
			value: fc.constantFrom("", "x", "y"),
		}),
		weight: 3,
	},
	fc.record({ kind: fc.constant("touch" as const), slot }),
	fc.record({ kind: fc.constant("error" as const), slot }),
	fc.record({
		kind: fc.constant("issue" as const),
		slots: fc.subarray([0, 1, 2, 3]),
	}),
	fc.record({ kind: fc.constant("root" as const) }),
	{
		arbitrary: fc.record({
			kind: fc.constant("reconcile" as const),
			keys: keysArb,
			mw: fc.constantFrom<Mw>(
				"pass",
				"pass",
				"pass",
				"cancel",
				"transform",
				"rekey",
			),
			create: fc.constantFrom<Create>(
				"ok",
				"ok",
				"ok",
				"wrongKey",
				"notObject",
				"throws",
			),
		}),
		weight: 4,
	},
) as fc.Arbitrary<Step>
const histories: fc.Arbitrary<History> = fc.record({
	steps: fc.array(stepArb, { minLength: 1, maxLength: 8 }),
})

// ---------------------------------------------------------------------------
// Model: rows with their metadata, keyed by the row key.

type RowState = Row & {
	touched: boolean
	error: string | null
	issue: string | null
}
type StepResult = {
	result: string | null
	rows: RowState[]
	t: string
	root: string | null
	creates: string[]
	/** The source that middleware saw for a reconcile that reached it. */
	source: unknown
	/** Keys present before and after the step whose DOM row changed. */
	remounted: string[]
	length: number
}
type Expected = { steps: StepResult[]; states: string[] }

const fresh = (id: string): RowState => ({
	...row(id),
	touched: false,
	error: null,
	issue: null,
})

function model(history: History): Expected {
	const states = new Set<string>()
	let rows: RowState[] = INITIAL.rows.map((r) => fresh(r.id))
	let t = INITIAL.t
	let root: string | null = null
	let length = 0
	const removed = new Set<string>()

	const steps = history.steps.map((step): StepResult => {
		let result: string | null = null
		let source: unknown = null
		const creates: string[] = []
		const at = (s: number) => rows[s]
		switch (step.kind) {
			case "edit": {
				const target = at(step.slot)
				if (target === undefined) break
				if (target[step.field] === step.value) break
				target[step.field] = step.value
				length += 1
				// An edit clears the external issues for its path.
				if (step.field === "note" && target.issue !== null) {
					target.issue = null
					states.add("issue-cleared-by-edit")
				}
				break
			}
			case "touch": {
				const target = at(step.slot)
				if (target !== undefined) target.touched = true
				break
			}
			case "error": {
				const target = at(step.slot)
				if (target !== undefined) target.error = `E${target.id}`
				break
			}
			case "issue":
				// setIssues replaces every external issue.
				for (const [index, target] of rows.entries()) {
					target.issue = step.slots.includes(index) ? `X${target.id}` : null
				}
				break
			case "root":
				root = "R"
				break
			case "reconcile": {
				const { keys } = step
				if (new Set(keys).size !== keys.length) {
					states.add("duplicate-keys")
					result = "FP306"
					break
				}
				if (
					keys.length === rows.length &&
					keys.every((key, index) => rows[index]?.id === key)
				) {
					states.add("unchanged")
					result = "not committed"
					break
				}
				const created = keys.filter((key) => !rows.some((r) => r.id === key))
				if (created.length > 0 && step.create !== "ok") {
					creates.push(created[0] as string)
					states.add(`create-${step.create}`)
					result = step.create === "throws" ? "error" : "FP309"
					break
				}
				creates.push(...created)
				source = { type: "array", action: "reconcile", path: "rows" }
				if (step.mw === "cancel") {
					states.add("cancelled")
					result = "not committed"
					break
				}
				if (step.mw === "rekey" && keys.length > 0) {
					states.add("rekey-rejected")
					result = "FP310"
					break
				}
				const next = keys.map(
					(key) => rows.find((r) => r.id === key) ?? fresh(key),
				)
				for (const r of rows) {
					if (keys.includes(r.id as Key)) continue
					removed.add(r.id)
					states.add("removed")
				}
				for (const [index, r] of next.entries()) {
					const before = rows.indexOf(r)
					if (before !== -1 && before !== index) {
						states.add("retained-moved")
						if (r.touched) states.add("touched-moved")
						if (r.error !== null) states.add("error-moved")
						if (r.issue !== null) states.add("issue-moved")
					}
				}
				if (created.length > 0) states.add("created")
				if (created.some((key) => removed.has(key))) states.add("readded")
				for (const key of keys) removed.delete(key)
				if (keys.length === 0) states.add("emptied")
				if (root !== null) states.add("root-kept")
				if (step.mw === "transform") {
					if (t !== "T") states.add("transformed")
					t = "T"
				}
				rows = next
				length += 1
				result = "committed"
				break
			}
		}
		return {
			result,
			rows: rows.map((r) => ({ ...r })),
			t,
			root,
			creates,
			source,
			remounted: [],
			length,
		}
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Driver.

const passThrough: StandardSchemaV1<Values> = {
	"~standard": {
		version: 1,
		vendor: "reconcile",
		validate: (value) => ({ value: value as Values }),
	},
}
const kit = createFormKit({
	controls: createNativeControls(),
	slots: createDefaultSlots(),
})

/** The middleware after history: its policy is the one of the current step. */
function policyMiddleware(current: {
	mw: Mw
	source: unknown
}): FormMiddleware<Values> {
	return () => (next) => (transaction) => {
		current.source = transaction.source
		if (current.mw === "cancel") return "cancelled"
		const extra = []
		if (current.mw === "transform") {
			extra.push({ op: "replace" as const, path: ["t"], value: "T" })
		}
		if (current.mw === "rekey" && transaction.nextValues.rows.length > 0) {
			extra.push({
				op: "replace" as const,
				path: ["rows", 0, "id"],
				value: "z",
			})
		}
		return next([...transaction.patches, ...extra])
	}
}

/** The FP code of a library error; "error" for an application error. */
const errorCode = (caught: unknown) =>
	/\[(FP\d+)\]/.exec(String(caught))?.[1] ?? "error"

async function driver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const current = { mw: "pass" as Mw, source: null as unknown }
	const feature = createHistoryMiddleware({ groupWindow: 0 })
	const definition = kit.defineForm(
		passThrough,
		(ui) => [
			ui.array("rows", {
				label: "rows",
				itemDefault: row(""),
				children: (r) => [
					r.field("name", { control: "text", label: "name" }),
					r.field("note", { control: "text", label: "note" }),
				],
			}),
		],
		{ middleware: [feature, policyMiddleware(current)] },
	)
	const forms: ReturnType<typeof useReconcileForm>[] = []
	function useReconcileForm() {
		return kit.useForm(definition, {
			defaultValues: structuredClone(INITIAL),
		})
	}
	function View() {
		const form = useReconcileForm()
		forms[0] = form
		return <kit.AutoForm form={form} />
	}
	const root = render(<View />).container
	try {
		const form = () => forms[0] as ReturnType<typeof useReconcileForm>
		const handle = feature.handle(form()) as unknown as HistoryHandle<Values>
		const input = (s: number, field: string) =>
			root.querySelector(`input[name="rows.${s}.${field}"]`)
		const nodes = () => {
			const values = form().api.getValues() as Values
			return new Map(
				values.rows.map((r, s) => [
					r.id,
					input(s, "name")?.closest('[data-fp-node="array-item"]'),
				]),
			)
		}
		for (const [index, step] of history.steps.entries()) {
			current.mw = step.kind === "reconcile" ? step.mw : "pass"
			current.source = null
			const before = nodes()
			const creates: string[] = []
			let result: string | null = null
			await act(async () => {
				const api = form().api
				const count = (api.getValues() as Values).rows.length
				switch (step.kind) {
					case "edit": {
						const target = input(step.slot, step.field)
						if (target !== null) {
							fireEvent.change(target, { target: { value: step.value } })
						}
						break
					}
					case "touch": {
						const target = input(step.slot, "name")
						if (target !== null) fireEvent.blur(target)
						break
					}
					case "error": {
						const id = (api.getValues() as Values).rows[step.slot]?.id
						if (id !== undefined) {
							api.setError(`rows.${step.slot}.name`, {
								type: "server",
								message: `E${id}`,
							})
						}
						break
					}
					case "issue": {
						const values = api.getValues() as Values
						form().setIssues(
							step.slots
								.filter((s) => s < count)
								.map((s) => ({
									path: `rows.${s}.note`,
									message: `X${values.rows[s]?.id}`,
								})) as never,
						)
						break
					}
					case "root":
						api.setError("rows.root" as never, {
							type: "server",
							message: "R",
						})
						break
					case "reconcile":
						try {
							const outcome = form()
								.array("rows")
								.reconcile(step.keys, {
									key: (r) => r.id,
									create: (key) => {
										creates.push(key)
										if (step.create === "throws") throw new Error("create")
										if (step.create === "notObject") return null as never
										return row(step.create === "wrongKey" ? `${key}!` : key)
									},
								})
							result =
								{ true: "committed", false: "not committed" }[
									String(outcome.committed)
								] ?? `committed: ${String(outcome.committed)}`
						} catch (caught) {
							result = errorCode(caught)
						}
						break
				}
			})
			const after = nodes()
			const api = form().api
			const values = api.getValues() as Values
			observe(`step ${index}`, {
				result,
				rows: values.rows.map((r, s) => ({
					id: r.id,
					name: r.name,
					note: r.note,
					touched: api.getFieldState(`rows.${s}.name`).isTouched,
					error: api.getFieldState(`rows.${s}.name`).error?.message ?? null,
					issue: api.getFieldState(`rows.${s}.note`).error?.message ?? null,
				})),
				t: values.t,
				root: api.getFieldState("rows.root" as never).error?.message ?? null,
				creates,
				source: step.kind === "reconcile" ? current.source : null,
				remounted: [...after.keys()].filter(
					(key) => before.has(key) && before.get(key) !== after.get(key),
				),
				length: handle.getSnapshot().length,
			} satisfies StepResult)
		}
	} finally {
		cleanup()
	}
}

// ---------------------------------------------------------------------------
// Checks.

type Facet = (actual: StepResult, owed: StepResult) => [unknown, unknown]

function checkFacet(law: string, facet: Facet) {
	return (
		history: History,
		observations: ReadonlyArray<Observation>,
		expected: Expected,
	): Verdict => {
		for (const index of history.steps.keys()) {
			const checkpoint = `step ${index}`
			const owed = expected.steps[index] as StepResult
			const actual = observations.find((o) => o.checkpoint === checkpoint)
				?.value as StepResult | undefined
			if (actual === undefined) {
				return differs(checkpoint, law, "no observation", owed) ?? pass
			}
			const [a, b] = facet(actual, owed)
			const verdict = differs(checkpoint, law, a, b)
			if (verdict !== undefined) return verdict
		}
		return pass
	}
}

const LAWS = {
	values:
		"each step reports the documented result and leaves the documented rows and create calls",
	metadata:
		"touched state, errors, and external issues follow their row; array errors stay",
	identity: "a row present before and after a step keeps its DOM row",
	history:
		"a successful reconcile records one history step; others record none",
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

const reconcile = (
	keys: Key[],
	mw: Mw = "pass",
	create: Create = "ok",
): Step => ({ kind: "reconcile", keys, mw, create })
const built =
	(steps: Step[]) =>
	(base: History): History => ({
		steps: [...steps, ...base.steps].slice(0, 8),
	})

const constructed = [
	{
		name: "metadata follows a moved row",
		enters: [
			"retained-moved",
			"touched-moved",
			"error-moved",
			"issue-moved",
			"removed",
			"created",
			"root-kept",
		],
		build: built([
			{ kind: "edit", slot: 1, field: "name", value: "x" },
			{ kind: "touch", slot: 1 },
			{ kind: "error", slot: 1 },
			{ kind: "issue", slots: [1] },
			{ kind: "root" },
			reconcile(["b", "c"]),
		]),
	},
	{
		name: "rejections and an unchanged selection",
		enters: [
			"duplicate-keys",
			"unchanged",
			"create-wrongKey",
			"create-notObject",
			"create-throws",
			"cancelled",
			"rekey-rejected",
		],
		build: built([
			reconcile(["a", "a"]),
			reconcile(["a", "b"]),
			reconcile(["c"], "pass", "wrongKey"),
			reconcile(["d"], "pass", "throws"),
			reconcile(["c", "a"], "pass", "notObject"),
			reconcile(["b", "a"], "cancel"),
			reconcile(["b", "a"], "rekey"),
		]),
	},
	{
		name: "empty the array and add a removed key again",
		enters: ["emptied", "readded", "transformed", "issue-cleared-by-edit"],
		build: built([
			{ kind: "issue", slots: [0] },
			{ kind: "edit", slot: 0, field: "note", value: "x" },
			reconcile([], "transform"),
			reconcile(["a", "d"]),
		]),
	},
]

const STATES = [
	"retained-moved",
	"touched-moved",
	"error-moved",
	"issue-moved",
	"removed",
	"created",
	"root-kept",
	"duplicate-keys",
	"unchanged",
	"create-wrongKey",
	"create-notObject",
	"create-throws",
	"cancelled",
	"rekey-rejected",
	"emptied",
	"readded",
	"transformed",
	"issue-cleared-by-edit",
]
const AUTHORITY = "docs-site/src/pages/reconcile.mdx"
const LIMITS =
	"Schema validation and its issue paths, nested arrays, other mounted arrays, nullable, application-owned, or unmounted arrays, invalid or duplicate current keys, an error set on the array path itself, focus, undo, and native RHF subscriber notifications are not generated."

function property(
	key: keyof typeof LAWS,
	statement: string,
	options: {
		states: string[]
		facet: Facet
		calibration: {
			history: string
			step: number
			change: (r: StepResult) => StepResult
		}
	},
) {
	oracleProperty({
		id: `reconcile/${key}`,
		law: { statement, authority: AUTHORITY, limits: LIMITS },
		owns: ["src/array-reconcile.ts"],
		histories: {
			arbitrary: histories,
			runs: 30,
			fixedSeeds: [20261209],
			states: options.states,
			measured: STATES.filter((s) => !options.states.includes(s)),
			constructed: constructed.map((c) => ({
				...c,
				enters: c.enters.filter((state) => options.states.includes(state)),
			})),
			bases: 2,
		},
		model,
		reached: (_history, _trace, expected) => expected.states,
		driver,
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

const valuesOf = (r: StepResult) => ({
	result: r.result,
	rows: r.rows.map(({ id, name, note }) => ({ id, name, note })),
	t: r.t,
	creates: r.creates,
	source: r.source,
})

property(
	"values",
	"For every step, the result, the row values, `t`, the create calls, and the source that middleware sees (`array`, action `reconcile`, the array path) equal the documented ones: rows follow the selected keys in order, retained rows keep their values, each new key calls create once, an unchanged selection calls nothing and does not commit, and duplicate keys, a wrong created key, a create error, a cancel, and a middleware key change leave values unchanged.",
	{
		states: [
			"retained-moved",
			"removed",
			"created",
			"duplicate-keys",
			"unchanged",
			"create-wrongKey",
			"create-notObject",
			"create-throws",
			"cancelled",
			"rekey-rejected",
			"emptied",
			"transformed",
		],
		facet: (actual, owed) => [valuesOf(actual), valuesOf(owed)],
		calibration: {
			history: "metadata follows a moved row",
			step: 5,
			change: (r) => ({ ...r, rows: [...r.rows].reverse() }),
		},
	},
)

const metadataOf = (r: StepResult) => ({
	rows: r.rows.map(({ id, touched, error, issue }) => ({
		id,
		touched,
		error,
		issue,
	})),
	root: r.root,
})

property(
	"metadata",
	"For every step, each row keeps the touched state, the error, and the external issue of its key: retained rows bring them to their new index, new and re-added rows have none, an edit clears the external issue for its path, and the array-level error stays.",
	{
		states: [
			"touched-moved",
			"error-moved",
			"issue-moved",
			"root-kept",
			"readded",
			"issue-cleared-by-edit",
		],
		facet: (actual, owed) => [metadataOf(actual), metadataOf(owed)],
		calibration: {
			history: "metadata follows a moved row",
			step: 5,
			change: (r) => ({
				...r,
				rows: r.rows.map((x) => ({ ...x, touched: false })),
			}),
		},
	},
)

property(
	"identity",
	"For every step, a row key present before and after the step keeps its rendered row element.",
	{
		states: ["retained-moved", "removed", "created"],
		facet: (actual, owed) => [actual.remounted, owed.remounted],
		calibration: {
			history: "metadata follows a moved row",
			step: 5,
			change: (r) => ({ ...r, remounted: ["b"] }),
		},
	},
)

property(
	"history",
	"For every step, the history length counts one position for each changed edit and each successful reconcile, and none for an unchanged selection, a cancel, or a rejection.",
	{
		states: ["created", "unchanged", "cancelled", "rekey-rejected"],
		facet: (actual, owed) => [actual.length, owed.length],
		calibration: {
			history: "rejections and an unchanged selection",
			step: 5,
			change: (r) => ({ ...r, length: r.length + 1 }),
		},
	},
)
