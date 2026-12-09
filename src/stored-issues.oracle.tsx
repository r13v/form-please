/**
 * This oracle owns the issues that the schema resolver does not create:
 * external issues from `form.setIssues` and action issues from an action
 * `validate`. It judges where they show, when an edit or a submit clears
 * them, how they combine with a schema issue at the same path, where focus
 * goes, and what each call returns. It owns `src/form-issues.ts` and the
 * issue steps of `src/form-submission.ts`.
 *
 * ```ts
 * setIssues([{ path: "g", message: "e1" }])  // the summary shows it at once
 * edit g.x                                    // clears the issue at g: a parent of g.x
 * setIssues([{ path: "root", message: "e1" }]) // throws FP206; nothing changes
 * submit with a = "bad"                        // the schema issue at a; validate does not run
 * ```
 *
 * The server sets an issue at `rows` and one without a path. The user edits
 * `rows.0.n`. Which issues stay? Only the one without a path: `rows` is a
 * parent of the edited path.
 *
 * For every step, the shown issues, the focus, and the call result equal
 * those of a reference built from docs-site/src/pages/api.mdx ("External
 * issues", "Submit actions") and docs-site/src/pages/validation.mdx: external
 * issues show immediately; an issue shows at its field or array, and the
 * summary shows each issue without a path or without an input; an edit of a
 * path clears the stored issues for that path and for its parent and child
 * paths; revalidation does not clear them; a submit clears the action and
 * external issues, runs the schema, and runs `validate` only when the schema
 * passes; action issues focus the first invalid field; `focus` with a path
 * focuses that field, and `true` focuses the first invalid field in
 * registration order, or the summary when no field has an issue.
 *
 * The model keeps the stored issues with their source and the schema issue
 * of `a`, which the schema reports while `a` is "bad"; it never calls
 * production. The histories generate up to seven steps: `setIssues` with up
 * to three issues from a path pool (no path, the fields `a`, `b`, `g.x`,
 * `rows.0.n`, the group `g`, the array `rows`, the row `rows.0`, the missing
 * row field `rows.1.n`, and `root`) and a focus option; edits of the four
 * fields; and submits whose `validate` returns up to two issues from the same
 * pool without `root`. The driver renders `kit.AutoForm` and reads the DOM.
 *
 * Limits: issues are compared as sets of path and message. Hidden and
 * disabled fields, schema issues at other paths, a `kit.Form` reset,
 * asynchronous `validate` results, a rejected `onSubmit`, a `focus` option
 * without an issue to focus, focus on a summary whose items change, and the
 * remap of stored issues by array operations are not judged.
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
import type { ErrorMessageSlotProps } from "./index.js"
import { createNativeControls } from "./native-controls/index.js"

// ---------------------------------------------------------------------------
// Histories.

/** Issue paths in dot notation; "" is an issue without a path. */
const PATHS = [
	"",
	"a",
	"b",
	"g",
	"g.x",
	"rows",
	"rows.0",
	"rows.0.n",
	"rows.1.n",
] as const
type IssuePath = (typeof PATHS)[number] | "root"
/** The rendered inputs, in registration order. */
const FIELDS = ["a", "b", "g.x", "rows.0.n"] as const
type Field = (typeof FIELDS)[number]
type Issue = { path: IssuePath; message: string }
type Focus = "none" | "true" | Field
type Step =
	| { kind: "set"; issues: Issue[]; focus: Focus }
	| { kind: "edit"; path: Field; value: "" | "x" | "bad" }
	| { kind: "submit"; issues: Issue[] }
type History = { steps: Step[] }

const issueArb = (paths: fc.Arbitrary<IssuePath>, messages: string[]) =>
	fc.record({ path: paths, message: fc.constantFrom(...messages) })
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	{
		arbitrary: fc.record({
			kind: fc.constant("set" as const),
			issues: fc.array(
				issueArb(
					fc.oneof(
						{ arbitrary: fc.constantFrom<IssuePath>(...PATHS), weight: 9 },
						{ arbitrary: fc.constant<IssuePath>("root"), weight: 1 },
					),
					["e1", "e2"],
				),
				{ maxLength: 3 },
			),
			focus: fc.constantFrom<Focus>("none", "none", "true", ...FIELDS),
		}),
		weight: 3,
	},
	{
		arbitrary: fc.record({
			kind: fc.constant("edit" as const),
			path: fc.constantFrom<Field>(...FIELDS),
			value: fc.constantFrom<"" | "x" | "bad">("", "x", "bad"),
		}),
		weight: 3,
	},
	{
		arbitrary: fc.record({
			kind: fc.constant("submit" as const),
			issues: fc.array(
				issueArb(fc.constantFrom<IssuePath>(...PATHS), ["v1", "v2"]),
				{ maxLength: 2 },
			),
		}),
		weight: 2,
	},
) as fc.Arbitrary<Step>
const histories: fc.Arbitrary<History> = fc.record({
	steps: fc.array(stepArb, { minLength: 1, maxLength: 7 }),
})

// ---------------------------------------------------------------------------
// Model: the stored issues, the schema issue of a, and focus.

/** "F path=message" for a field or the array, "S path=message" for the summary. */
type StepResult = {
	shown: string[]
	/** "field <path>", "summary", null for no focus, or "?" when not judged. */
	focus: string | null
	result: string | null
}
type Expected = { steps: StepResult[]; states: string[] }

const related = (edited: string, path: string) =>
	path !== "" &&
	(path === edited ||
		edited.startsWith(`${path}.`) ||
		path.startsWith(`${edited}.`))

function model(history: History): Expected {
	const states = new Set<string>()
	const values: Record<Field, string> = {
		a: "",
		b: "",
		"g.x": "",
		"rows.0.n": "",
	}
	let stored: (Issue & { source: "external" | "action" })[] = []
	let submitted = false
	let focus: string | null = null
	let summary = ""

	const current = (): Issue[] => [
		...stored,
		...(submitted && values.a === "bad"
			? [{ path: "a" as const, message: "s" }]
			: []),
	]
	const firstInvalid = (): string | null => {
		const issues = current()
		const field = FIELDS.find((f) => issues.some((i) => i.path === f))
		if (field !== undefined) return `field ${field}`
		if (issues.some((i) => !FIELDS.includes(i.path as Field))) return "summary"
		return "?"
	}

	const steps = history.steps.map((step): StepResult => {
		let result: string | null = null
		switch (step.kind) {
			case "set": {
				if (step.issues.some((i) => i.path === "root")) {
					states.add("root-rejected")
					result = "FP206"
					break
				}
				if (step.issues.length === 0 && submitted && values.a === "bad") {
					states.add("empty-set-keeps-schema")
				}
				stored = [
					...stored.filter((i) => i.source !== "external"),
					...step.issues.map((i) => ({ ...i, source: "external" as const })),
				]
				if (step.issues.length > 0) states.add("external-shown")
				if (step.focus === "true") {
					focus = firstInvalid()
					if (focus?.startsWith("field")) states.add("focus-first")
					if (focus === "summary") states.add("focus-summary")
				} else if (step.focus !== "none") {
					focus = `field ${step.focus}`
					states.add("focus-path")
				}
				result = "done"
				break
			}
			case "edit": {
				if (values[step.path] === step.value) break
				values[step.path] = step.value
				const kept = stored.filter((i) => !related(step.path, i.path))
				for (const i of stored) {
					if (kept.includes(i)) continue
					if (i.path === step.path) states.add("cleared-at-path")
					else if (step.path.startsWith(`${i.path}.`)) {
						states.add("cleared-at-parent")
					}
				}
				if (kept.some((i) => i.path === "")) states.add("pathless-kept")
				if (kept.some((i) => i.path !== "")) states.add("unrelated-kept")
				stored = kept
				break
			}
			case "submit": {
				if (stored.length > 0) states.add("submit-clears")
				stored = []
				submitted = true
				if (values.a === "bad") {
					if (step.issues.length > 0) states.add("schema-blocks-validate")
					focus = "field a"
					result = "invalid"
					break
				}
				if (step.issues.length === 0) {
					states.add("accepted")
					result = "accepted"
					break
				}
				stored = step.issues.map((i) => ({ ...i, source: "action" as const }))
				states.add("action-shown")
				focus = firstInvalid()
				result = "invalid"
				break
			}
		}
		const unique = [
			...new Set(current().map((i) => `${i.path}=${i.message}`)),
		].map((key) => {
			const [path = "", message = ""] = key.split("=")
			return { path, message }
		})
		const shown: string[] = []
		for (const { path, message } of unique) {
			if (FIELDS.includes(path as Field) || path === "rows") {
				shown.push(`F ${path}=${message}`)
			}
			if (!FIELDS.includes(path as Field)) {
				shown.push(`S ${path === "" ? "∅" : path}=${message}`)
			}
		}
		if (submitted && values.a === "bad" && stored.some((i) => i.path === "a")) {
			states.add("schema-and-stored")
		}
		const nextSummary = shown
			.filter((x) => x.startsWith("S "))
			.sort()
			.join()
		// A focused summary item leaves with the last summary issue. When other
		// summary items replace it, where focus stays is not documented.
		if (focus === "summary" && nextSummary === "") focus = null
		else if (focus === "summary" && nextSummary !== summary) focus = "?"
		summary = nextSummary
		return { shown: shown.sort(), focus, result }
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Driver: a rendered AutoForm, read from the DOM.

type Values = { a: string; b: string; g: { x: string }; rows: { n: string }[] }

const schema: StandardSchemaV1<Values> = {
	"~standard": {
		version: 1,
		vendor: "stored-issues",
		validate: (raw) => {
			const values = raw as Values
			return values.a === "bad"
				? { issues: [{ message: "s", path: ["a"] }] }
				: { value: values }
		},
	},
}

const slots = createDefaultSlots()
function ErrorMessage({ issue, rootProps }: ErrorMessageSlotProps) {
	return (
		<p
			{...rootProps}
			data-shown={`${String(rootProps.id).includes("-summary-error-") ? "S" : "F"} ${issue.path ?? "∅"}=${issue.message}`}
		/>
	)
}
const kit = createFormKit({
	controls: createNativeControls(),
	slots: { ...slots, ErrorMessage },
})
const definition = kit.defineForm(schema, (ui) => [
	ui.field("a", { control: "text", label: "a" }),
	ui.field("b", { control: "text", label: "b" }),
	ui.field("g.x", { control: "text", label: "g.x" }),
	ui.array("rows", {
		label: "rows",
		itemDefault: { n: "" },
		children: (row) => [row.field("n", { control: "text", label: "n" })],
	}),
])

const toInput = (issues: Issue[]) =>
	issues.map((i) =>
		i.path === ""
			? { message: i.message }
			: { path: i.path, message: i.message },
	) as never

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
/** The FP code of a library error. */
const errorCode = (caught: unknown) =>
	/\[(FP\d+)\]/.exec(String(caught))?.[1] ?? String(caught)

async function driver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const current = { issues: [] as Issue[] }
	const forms: ReturnType<typeof useStoredIssuesForm>[] = []
	function useStoredIssuesForm() {
		return kit.useForm(definition, {
			defaultValues: { a: "", b: "", g: { x: "" }, rows: [{ n: "" }] },
			actions: {
				save: {
					implicit: true,
					validate: () => toInput(current.issues),
					onSubmit: () => {},
				},
			},
		})
	}
	function View() {
		const form = useStoredIssuesForm()
		forms[0] = form
		return <kit.AutoForm form={form} />
	}
	const root = render(<View />).container
	try {
		const form = () => forms[0] as ReturnType<typeof useStoredIssuesForm>
		for (const [index, step] of history.steps.entries()) {
			let result: string | null = null
			await act(async () => {
				switch (step.kind) {
					case "set":
						try {
							form().setIssues(
								toInput(step.issues),
								step.focus === "none"
									? undefined
									: {
											focus:
												step.focus === "true" ? true : (step.focus as never),
										},
							)
							result = "done"
						} catch (caught) {
							result = errorCode(caught)
						}
						break
					case "edit": {
						const input = root.querySelector(`input[name="${step.path}"]`)
						fireEvent.change(input as Element, {
							target: { value: step.value },
						})
						break
					}
					case "submit": {
						current.issues = step.issues
						const outcome = await form().submit(form().actions.save)
						result = outcome.accepted ? "accepted" : outcome.reason
						break
					}
				}
			})
			// React renders the issues when the first act ends, before the
			// focus timer of the step runs in this one, as in a browser.
			await act(async () => {
				for (let tick = 0; tick < 5; tick += 1) await settle()
			})
			// A set, as the model: the merge of duplicate issues is not judged.
			const shown = [
				...new Set(
					[...root.querySelectorAll("[data-shown]")].map(
						(e) => e.getAttribute("data-shown") ?? "",
					),
				),
			].sort()
			const active = document.activeElement
			let focus: string | null = null
			if (
				active?.closest("[data-shown]") ||
				(active !== document.body && active?.querySelector("[data-shown]"))
			) {
				focus = "summary"
			} else if (active instanceof HTMLInputElement && active.name !== "") {
				focus = `field ${active.name}`
			}
			observe(`step ${index}`, { shown, focus, result } satisfies StepResult)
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
	display:
		"stored issues show at their field or in the summary until an edit or a submit clears them",
	focus: "focus goes to the requested field or the first invalid field",
	result: "each call returns the documented result",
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

const built =
	(steps: Step[]) =>
	(base: History): History => ({ steps: [...steps, ...base.steps].slice(0, 7) })
const set = (issues: Issue[], focus: Focus = "none"): Step => ({
	kind: "set",
	issues,
	focus,
})
const edit = (path: Field, value: "" | "x" | "bad"): Step => ({
	kind: "edit",
	path,
	value,
})
const submit = (issues: Issue[] = []): Step => ({ kind: "submit", issues })

const constructed = [
	{
		name: "an edit clears its path and parents and keeps the rest",
		enters: [
			"external-shown",
			"cleared-at-path",
			"cleared-at-parent",
			"pathless-kept",
			"unrelated-kept",
		],
		build: built([
			set([
				{ path: "rows", message: "e1" },
				{ path: "", message: "e2" },
				{ path: "rows.0.n", message: "e1" },
			]),
			edit("rows.0.n", "x"),
			set([
				{ path: "g", message: "e1" },
				{ path: "b", message: "e2" },
			]),
			edit("g.x", "x"),
		]),
	},
	{
		name: "a schema issue, then action issues, then an accepted submit",
		enters: [
			"schema-blocks-validate",
			"schema-and-stored",
			"empty-set-keeps-schema",
			"action-shown",
			"submit-clears",
			"accepted",
		],
		build: built([
			edit("a", "bad"),
			submit([{ path: "b", message: "v1" }]),
			set([{ path: "a", message: "e1" }]),
			set([]),
			edit("a", "x"),
			submit([{ path: "g", message: "v1" }]),
			submit(),
		]),
	},
	{
		name: "focus options and a root path",
		enters: ["focus-path", "focus-first", "focus-summary", "root-rejected"],
		build: built([
			set([{ path: "g.x", message: "e1" }], "rows.0.n"),
			set(
				[
					{ path: "b", message: "e1" },
					{ path: "a", message: "e2" },
				],
				"true",
			),
			set([{ path: "rows.0", message: "e1" }], "true"),
			set([{ path: "root", message: "e1" }], "a"),
		]),
	},
]

const STATES = [
	"external-shown",
	"cleared-at-path",
	"cleared-at-parent",
	"pathless-kept",
	"unrelated-kept",
	"schema-blocks-validate",
	"schema-and-stored",
	"empty-set-keeps-schema",
	"action-shown",
	"submit-clears",
	"accepted",
	"focus-path",
	"focus-first",
	"focus-summary",
	"root-rejected",
]
const AUTHORITY = "docs-site/src/pages/api.mdx"
const LIMITS =
	"Issues are compared as sets of path and message. Hidden and disabled fields, schema issues at other paths, a kit.Form reset, asynchronous validate results, a rejected onSubmit, a focus option without an issue to focus, focus on a summary whose items change, and the remap of stored issues by array operations are not judged."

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
		id: `stored-issues/${key}`,
		law: { statement, authority: AUTHORITY, limits: LIMITS },
		owns: [
			"src/form-issues.ts",
			"src/form-submission.ts#createFormSubmissionRuntime",
		],
		histories: {
			arbitrary: histories,
			runs: 40,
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

property(
	"display",
	"For every step, the shown issues equal the documented ones: an issue shows at its field or the array, and the summary shows each issue without a path or without an input; an edit clears the stored issues for its path and for its parent and child paths and keeps the others; setIssues replaces the external issues and keeps a schema issue; a submit clears the stored issues and stores action issues only when the schema passes.",
	{
		states: [
			"external-shown",
			"cleared-at-path",
			"cleared-at-parent",
			"pathless-kept",
			"unrelated-kept",
			"schema-blocks-validate",
			"schema-and-stored",
			"empty-set-keeps-schema",
			"action-shown",
			"submit-clears",
		],
		facet: (actual, owed) => [actual.shown, owed.shown],
		calibration: {
			history: "an edit clears its path and parents and keeps the rest",
			step: 1,
			change: (r) => ({ ...r, shown: [...r.shown, "S rows=e1"].sort() }),
		},
	},
)

property(
	"focus",
	"For every step, focus moves only for a focus option or an invalid submit: a path focuses that field; true and action issues focus the first field with an issue in registration order, or the summary when no field has one; a schema issue focuses its field; other steps keep focus.",
	{
		states: ["focus-path", "focus-first", "focus-summary", "action-shown"],
		facet: (actual, owed) =>
			owed.focus === "?" ? [null, null] : [actual.focus, owed.focus],
		calibration: {
			history: "focus options and a root path",
			step: 1,
			change: (r) => ({ ...r, focus: "field b" }),
		},
	},
)

property(
	"result",
	"For every step, setIssues returns, or throws FP206 for a path under root without changing anything, and a submit is invalid for schema or action issues and accepted otherwise.",
	{
		states: [
			"root-rejected",
			"accepted",
			"schema-blocks-validate",
			"action-shown",
		],
		facet: (actual, owed) => [actual.result, owed.result],
		calibration: {
			history: "focus options and a root path",
			step: 3,
			change: (r) => ({ ...r, result: "done" }),
		},
	},
)
