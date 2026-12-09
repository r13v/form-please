/**
 * This oracle owns how Standard Schema issues reach the user after a submit:
 * which generated field or array shows each issue, which issues the error
 * summary shows, and where focus goes after an invalid submit. It owns the
 * issue conversion in `src/standard-schema-resolver.ts` and the focus rule in
 * `src/form-focus.ts`.
 *
 * ```ts
 * issue { path: ["g", "message"] } // → the field g.message shows it; the summary does not
 * issue { path: ["g"] }            // → the summary shows it; focus does not go to g.ref or g.message
 * issue { path: ["rows", 0] }      // → the summary shows it; the fields of row 0 do not
 * issue { path: ["root", "x"] }    // → the summary shows it with its original path
 * issue at a disabled field first  // → the field shows it, the summary shows it, and the summary takes focus
 * ```
 *
 * A group `g` has the fields `g.ref` and `g.message`, whose names are also
 * keys of an RHF error object. The schema reports an issue for `g` and one
 * for the later field `z`. Where does focus go? To `z`: it is the first
 * invalid registered field, and `g.ref` has no issue even though the error
 * object of `g` has a `ref` key.
 *
 * For every submit, a rendered generated field, and the generated array,
 * shows exactly the issues whose path equals its path; the error summary
 * shows exactly the issues without a path, under `root`, or whose path is
 * not an enabled rendered input ("The summary contains each issue that no
 * enabled generated input can take focus for", docs-site/src/pages/
 * validation.mdx). Before the first submit, an edit shows nothing. After an
 * invalid submit, focus goes to the first mounted field with an issue; when
 * that field cannot
 * take focus, or no field has an issue, the first summary item takes it
 * ("Focus the first issue", the same page).
 *
 * The model normalizes each issue path to RHF dot notation and selects the
 * issues of each rendered path; it never calls production. The histories
 * generate which fields are hidden or disabled, zero to two rows, up to six
 * issues whose path comes from a pool (fields, the group, rows inside and
 * outside the array, the array, `root`, a path below a field, an unknown
 * path, and no path) with plain or `{ key }` segments, each active for one
 * value of the field `a` or always, and up to five steps: edits of `a` and
 * submits. The driver renders `kit.AutoForm` and reads the DOM.
 *
 * Limits: issues are compared as sets of path and message, so the order and
 * the merge of duplicate issues are not judged. An edit after the first
 * submit is not judged: RHF revalidates only the edited field, so issues at
 * other paths keep their state until the next submit. Action and external
 * issues, `errorDisplay`, and touched state before a submit are not
 * generated.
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
// Histories: field modes, rows, issues, and steps.

type Lit = "p" | "q"
type Mode = "normal" | "hidden" | "disabled"
/** The fields whose mode a history chooses, in definition order. */
const FIELDS = ["message", "type", "g.ref", "g.message", "z"] as const
type FieldKey = (typeof FIELDS)[number]
const ROW_FIELDS = ["type", "message"] as const
/** Issue paths in dot notation; "" is an issue without a path. */
const PATHS = [
	"",
	"a",
	"message",
	"type",
	"g",
	"g.ref",
	"g.message",
	"z",
	"rows",
	"rows.0",
	"rows.1",
	"rows.0.type",
	"rows.1.message",
	"rows.2.type",
	"root",
	"root.x",
	"message.deep",
	"nope",
] as const
type IssueSpec = {
	path: (typeof PATHS)[number]
	/** Writes each segment as `{ key }` instead of a plain key. */
	keyed: boolean
	/** Writes a `[]` path instead of no path for an issue without one. */
	empty: boolean
	message: "m1" | "m2" | "m3"
	/** Active when `a` equals this value, or always. */
	when: Lit | null
}
type Shape = {
	modes: Record<FieldKey, Mode>
	rows: number
	issues: IssueSpec[]
}
type Step = { kind: "submit" } | { kind: "setA"; value: Lit }
type History = { shape: Shape; steps: Step[] }

const lit = fc.constantFrom<Lit>("p", "q")
const mode = fc.constantFrom<Mode>("normal", "normal", "hidden", "disabled")
const issueArb: fc.Arbitrary<IssueSpec> = fc.record({
	path: fc.constantFrom(...PATHS),
	keyed: fc.boolean(),
	empty: fc.boolean(),
	message: fc.constantFrom<IssueSpec["message"]>("m1", "m2", "m3"),
	when: fc.option(lit, { nil: null }),
})
const shapeArb: fc.Arbitrary<Shape> = fc.record({
	modes: fc.record({
		message: mode,
		type: mode,
		"g.ref": mode,
		"g.message": mode,
		z: mode,
	}),
	rows: fc.integer({ min: 0, max: 2 }),
	issues: fc.array(issueArb, { maxLength: 6 }),
})
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	{ arbitrary: fc.record({ kind: fc.constant("submit" as const) }), weight: 2 },
	fc.record({ kind: fc.constant("setA" as const), value: lit }),
)
const histories: fc.Arbitrary<History> = fc.record({
	shape: shapeArb,
	steps: fc.array(stepArb, { minLength: 1, maxLength: 5 }),
})

// ---------------------------------------------------------------------------
// Model: the issues each rendered path shows, the summary, and focus.

/** What the DOM shows: "F path=message" for fields, "S path=message" for the summary. */
type StepResult = {
	shown: string[]
	focus: string | null
	error: null | string
}
type Expected = { steps: (StepResult | null)[]; states: string[] }

const isRoot = (path: string) => path === "root" || path.startsWith("root.")

/** The rendered input paths, in registration order, with their mode. */
function inputs(shape: Shape): [string, Mode][] {
	const top = FIELDS.filter((f) => f !== "z").map((f): [string, Mode] => [
		f,
		shape.modes[f],
	])
	const rows = Array.from({ length: shape.rows }, (_, i) =>
		ROW_FIELDS.map((f): [string, Mode] => [`rows.${i}.${f}`, "normal"]),
	).flat()
	return [["a", "normal"], ...top, ...rows, ["z", shape.modes.z]].filter(
		([, m]) => m !== "hidden",
	) as [string, Mode][]
}

function display(shape: Shape, a: Lit, states: Set<string>): StepResult {
	const active = shape.issues.filter((i) => i.when === null || i.when === a)
	const unique = [...new Set(active.map((i) => `${i.path}=${i.message}`))].map(
		(key) => {
			const [path = "", message = ""] = key.split("=")
			return { path, message }
		},
	)
	const rendered = inputs(shape)
	const enabled = new Set(
		rendered.filter(([, m]) => m === "normal").map(([p]) => p),
	)
	const fieldPaths = new Set([...rendered.map(([p]) => p), "rows"])
	const shown: string[] = []
	for (const { path, message } of unique) {
		if (fieldPaths.has(path)) shown.push(`F ${path}=${message}`)
		if (path === "" || isRoot(path) || !enabled.has(path)) {
			shown.push(`S ${path === "" ? "∅" : path}=${message}`)
		}
		if (
			path === "g" ||
			(path.startsWith("rows.") && path.split(".").length === 2)
		) {
			states.add("container-issue")
		}
		if (isRoot(path)) states.add("root-issue")
		if (path === "") states.add("pathless-issue")
		if (rendered.some(([p, m]) => p === path && m === "disabled")) {
			states.add("disabled-issue")
		}
	}
	const invalid = rendered.find(([p]) => unique.some((i) => i.path === p))
	const hasSummary = shown.some((s) => s.startsWith("S "))
	let focus: string | null = null
	if (invalid !== undefined && invalid[1] === "normal") {
		focus = `field ${invalid[0]}`
		states.add("field-focus")
	} else if (hasSummary) {
		focus = "summary"
		states.add("summary-focus")
	}
	// A valid submit is not judged for focus.
	if (unique.length === 0) focus = null
	return { shown: shown.sort(), focus, error: null }
}

function model(history: History): Expected {
	const states = new Set<string>()
	let a: Lit = "p"
	let submitted = false
	const steps = history.steps.map((step): StepResult | null => {
		if (step.kind === "setA") {
			a = step.value
			if (submitted) return null
			states.add("edit-before-submit")
			return { shown: [], focus: null, error: null }
		}
		submitted = true
		return display(history.shape, a, states)
	})
	return { steps, states: [...states] }
}

// ---------------------------------------------------------------------------
// Driver: a rendered AutoForm, read from the DOM.

type Values = {
	a: Lit
	message: string
	type: string
	g: { ref: string; message: string }
	rows: { type: string; message: string }[]
	z: string
}

const segments = (spec: IssueSpec): StandardSchemaV1.Issue["path"] => {
	if (spec.path === "") return spec.empty ? [] : undefined
	return spec.path.split(".").map((s) => {
		const key = /^\d+$/.test(s) ? Number(s) : s
		return spec.keyed ? { key } : key
	})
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

function defineShape(shape: Shape) {
	const schema: StandardSchemaV1<Values> = {
		"~standard": {
			version: 1,
			vendor: "issues",
			validate: (raw) => {
				const values = raw as Values
				const issues = shape.issues
					.filter((i) => i.when === null || i.when === values.a)
					.map((i) => {
						const path = segments(i)
						return path === undefined
							? { message: i.message }
							: { message: i.message, path }
					})
				return issues.length > 0 ? { issues } : { value: values }
			},
		},
	}
	const options = (key: FieldKey) => ({
		control: "text" as const,
		label: key,
		...(shape.modes[key] === "hidden" ? { visible: () => false } : {}),
		...(shape.modes[key] === "disabled" ? { disabled: true } : {}),
	})
	return kit.defineForm(schema, (ui) => [
		ui.field("a", { control: "text", label: "a" }),
		ui.field("message", options("message")),
		ui.field("type", options("type")),
		ui.field("g.ref", options("g.ref")),
		ui.field("g.message", options("g.message")),
		ui.array("rows", {
			label: "rows",
			itemDefault: { type: "", message: "" },
			children: (row) => [
				row.field("type", { control: "text", label: "row type" }),
				row.field("message", { control: "text", label: "row message" }),
			],
		}),
		ui.field("z", options("z")),
	])
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function driver(
	history: History,
	observe: (checkpoint: string, value: unknown) => void,
) {
	const definition = defineShape(history.shape)
	function View() {
		const form = kit.useForm(definition, {
			defaultValues: {
				a: "p",
				message: "",
				type: "",
				g: { ref: "", message: "" },
				rows: Array.from({ length: history.shape.rows }, () => ({
					type: "",
					message: "",
				})),
				z: "",
			},
		})
		return (
			<kit.AutoForm form={form}>
				<kit.Submit>Submit</kit.Submit>
			</kit.AutoForm>
		)
	}
	let root: HTMLElement
	try {
		root = render(<View />).container
	} catch (caught) {
		// A form that fails to render is an observation, not a crash.
		observe("setup", { error: String(caught) })
		cleanup()
		return
	}
	try {
		for (const [index, step] of history.steps.entries()) {
			let error: string | null = null
			try {
				await act(async () => {
					if (step.kind === "setA") {
						const input = root.querySelector('input[name="a"]') as HTMLElement
						fireEvent.change(input, { target: { value: step.value } })
					} else {
						fireEvent.click(
							root.querySelector('button[type="submit"]') as HTMLElement,
						)
					}
					for (let tick = 0; tick < 5; tick += 1) await settle()
				})
			} catch (caught) {
				error = String(caught)
			}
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
			if (active?.hasAttribute("data-shown")) focus = "summary"
			else if (active instanceof HTMLInputElement && active.name !== "") {
				focus = `field ${active.name}`
			}
			observe(`step ${index}`, { shown, focus, error } satisfies StepResult)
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
		const setup = observations.find((o) => o.checkpoint === "setup")
		if (setup !== undefined) {
			return differs("setup", law, setup.value, { error: null }) ?? pass
		}
		for (const index of history.steps.keys()) {
			const checkpoint = `step ${index}`
			const owed = expected.steps[index]
			if (owed === null || owed === undefined) continue
			const actual = observations.find((o) => o.checkpoint === checkpoint)
				?.value as StepResult | undefined
			if (actual === undefined) {
				return differs(checkpoint, law, "no observation", owed) ?? pass
			}
			// Every step of a valid form returns; an error fails each law.
			const [a, b] =
				actual.error === null ? facet(actual, owed) : [actual.error, null]
			const verdict = differs(checkpoint, law, a, b)
			if (verdict !== undefined) return verdict
		}
		return pass
	}
}

const LAWS = {
	display: "each issue shows at its field or in the summary",
	focus: "focus goes to the first invalid field or the summary",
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

const normal: Shape["modes"] = {
	message: "normal",
	type: "normal",
	"g.ref": "normal",
	"g.message": "normal",
	z: "normal",
}
const issue = (
	path: IssueSpec["path"],
	message: IssueSpec["message"] = "m1",
	extra: Partial<IssueSpec> = {},
): IssueSpec => ({
	path,
	keyed: false,
	empty: false,
	message,
	when: null,
	...extra,
})
const built =
	(shape: Partial<Shape>, steps: Step[]) =>
	(base: History): History => ({
		shape: { modes: normal, rows: 1, issues: [], ...shape },
		steps: [...steps, ...base.steps].slice(0, 5),
	})
const submit: Step = { kind: "submit" }

const constructed = [
	{
		name: "a group issue before a later field",
		enters: ["container-issue", "field-focus"],
		build: built({ issues: [issue("g"), issue("z", "m2")] }, [submit]),
	},
	{
		name: "a row issue before a later field",
		enters: ["container-issue", "field-focus"],
		build: built(
			{ issues: [issue("rows.0", "m1", { keyed: true }), issue("z", "m2")] },
			[submit],
		),
	},
	{
		name: "root and pathless issues",
		enters: ["root-issue", "pathless-issue", "summary-focus"],
		build: built(
			{
				issues: [
					issue("root.x"),
					issue("root", "m2"),
					issue("", "m3", { empty: true }),
				],
			},
			[submit],
		),
	},
	{
		name: "a disabled field is the first invalid field",
		enters: ["disabled-issue", "summary-focus"],
		build: built(
			{
				modes: { ...normal, message: "disabled" },
				issues: [issue("message"), issue("z", "m2")],
			},
			[submit],
		),
	},
	{
		name: "an edit before the first submit",
		enters: ["edit-before-submit"],
		build: built({ issues: [issue("a", "m1", { when: "q" })] }, [
			{ kind: "setA", value: "q" },
			submit,
		]),
	},
]

const STATES = [
	"container-issue",
	"root-issue",
	"pathless-issue",
	"disabled-issue",
	"field-focus",
	"summary-focus",
	"edit-before-submit",
]
const AUTHORITY = "docs-site/src/pages/validation.mdx"
const LIMITS =
	"Issues compare as sets of path and message. Edits after the first submit, action and external issues, errorDisplay, and touched state are not generated."

function property(
	key: keyof typeof LAWS,
	statement: string,
	authority: string,
	states: string[],
	facet: Facet,
	calibration: {
		history: string
		step: number
		change: (r: StepResult) => StepResult
	},
) {
	oracleProperty({
		id: `form-issues/${key}`,
		law: { statement, authority, limits: LIMITS },
		owns: [
			"src/standard-schema-resolver.ts#issuesToFieldErrors",
			"src/standard-schema-resolver.ts#fieldErrorsToIssues",
			"src/standard-schema-resolver.ts#fieldErrorToIssues",
			"src/standard-schema-resolver.ts#hasFieldError",
			"src/standard-schema-resolver.ts#standardPath",
			"src/form-focus.ts#focusIssue",
			"src/form-focus.ts#focusField",
		],
		histories: {
			arbitrary: histories,
			runs: 25,
			fixedSeeds: [20261208],
			states,
			measured: STATES.filter((s) => !states.includes(s)),
			constructed: constructed.map((c) => ({
				...c,
				enters: c.enters.filter((state) => states.includes(state)),
			})),
			bases: 2,
		},
		resolve: (history: History) => history,
		model,
		reached: (_history, _trace, expected) => expected.states,
		driver,
		check: checkFacet(LAWS[key], facet),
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

property(
	"display",
	"For every submit, a rendered generated field and the generated array show exactly the issues whose path equals their path, and the error summary shows exactly the issues without a path, under root, or whose path is not an enabled rendered input; before the first submit, nothing shows.",
	`${AUTHORITY} § Display issues ("A generated control receives all current issues in meta.errors", "The summary contains each issue that no enabled generated input can take focus for: issues without a path, under root, for a group, an array, or an array row, and for hidden or disabled controls", "A schema issue for an input path under root shows in the error summary with its original path"), § Understand validation timing ("Edit before the first submit | The form does not run change validation").`,
	[
		"container-issue",
		"root-issue",
		"pathless-issue",
		"disabled-issue",
		"edit-before-submit",
	],
	(actual, owed) => [actual.shown, owed.shown],
	{
		history: "a group issue before a later field",
		step: 0,
		change: (r) => ({ ...r, shown: [...r.shown, "F g.ref=m1"] }),
	},
)

property(
	"focus",
	"For every invalid submit, focus goes to the first mounted field that has an issue at its path; when that field is disabled, or no field has an issue, the first summary item takes focus.",
	`${AUTHORITY} § Focus the first issue ("Form, Please focuses the first mounted field that has an issue", "If that field cannot take focus, for example because it is disabled, or no field has an issue, the error summary … receives focus on its first item").`,
	["field-focus", "summary-focus", "container-issue", "disabled-issue"],
	(actual, owed) =>
		owed.focus === null ? [null, null] : [actual.focus, owed.focus],
	{
		history: "a group issue before a later field",
		step: 0,
		change: (r) => ({ ...r, focus: "field g.ref" }),
	},
)
