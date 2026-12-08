import type { FieldValues } from "react-hook-form"

import { assertNever } from "./assert-never.js"
import { errorMessage } from "./error-codes.js"
import { areFormValuesEqual } from "./form-value.js"
import type {
	ControlDefinitionRegistry,
	ErrorDisplay,
	FormDefinition,
	FormInput,
	NormalizedNode,
	ReactUiContent,
	RenderNodeComponent,
	StandardSchema,
} from "./types.js"
import {
	type HiddenFieldDecisions,
	type HiddenFieldRound,
	type HiddenFieldWrite,
	isPromiseLike,
	readPatchTarget,
	sourcePolicies,
	type ValueTransaction,
} from "./value-middleware.js"

/** A supported UI node discriminator. */
type NodeKind = "array" | "field" | "render" | "section"

/**
 * Structural traits of each node kind. A new kind must be listed here, and
 * normalization reads these traits instead of comparing kind names.
 */
const nodeKindTraits = {
	array: { label: "Array", pathBound: true, container: true },
	field: { label: "Field", pathBound: true, container: false },
	render: { label: "Render", pathBound: false, container: false },
	section: { label: "Section", pathBound: false, container: true },
} as const satisfies Record<
	NodeKind,
	{
		/** The node name used in error messages. */
		readonly label: string
		/** Whether the node selects a schema input path. */
		readonly pathBound: boolean
		/** Whether the node requires a children list. */
		readonly container: boolean
	}
>
/** A normalized node used by the definition resolver. */
type RuntimeNode = NormalizedNode & {
	/** Preserves normalized node properties without widening their contracts. */
	readonly [key: string]: unknown
	readonly kind: NodeKind
	/** Normalized child templates for sections and arrays. */
	readonly children?: readonly RuntimeNode[]
}
/** Runtime shape of schema-bound node helpers after their generic types erase. */
type RuntimeUiBuilder = {
	readonly field: (path: unknown, options: unknown) => object
	readonly section: (id: unknown, options: unknown) => object
	readonly array: (path: unknown, options: unknown) => object
	readonly render: (id: unknown, options: unknown) => object
}
/** Private symbol that stores a fragment's immutable authoring template. */
const fragmentSource = Symbol("form-please.fragment-source")
/** Private symbol that identifies an opaque fragment placement. */
const fragmentPlacement = Symbol("form-please.fragment-placement")
/** Tests whether one fragment belongs to the form kit doing normalization. */
type OwnsFragment = (fragment: object) => boolean
/** Private source data retained by a reusable fragment. */
type RuntimeFragment = {
	/** The exact Standard Schema exposed by the fragment. */
	readonly schema: StandardSchema
	/** Creates one opaque source placement for this fragment. */
	readonly fields: (options?: unknown) => object
	/** The immutable application-authored UI template. */
	readonly [fragmentSource]: readonly unknown[]
}
/** Runtime data stored inside one opaque fragment placement. */
type RuntimeFragmentPlacement = {
	/** The fragment whose source nodes must be expanded. */
	readonly fragment: RuntimeFragment
	/** The relative object path, or the current scope when absent. */
	readonly at?: string
}
/** Locates the local value passed to resolvers authored by one fragment. */
type ResolverScope = {
	/** The path appended after leaving fragment-local array scopes. */
	readonly appendPath: string
	/** The number of path segments contributed by local arrays and indexes. */
	readonly trimSegments: number
}
/** Additional normalization state for fragment expansion. */
type NormalizeOptions = {
	/** Prefix added to field and array paths before the next array boundary. */
	readonly pathPrefix: string
	/** Namespace added to explicit IDs from placed fragments. */
	readonly idPrefix: string
	/** Local resolver scope inherited by ordinary fragment nodes. */
	readonly resolverScope?: ResolverScope
	/** Whether no ancestor of the nodes has a resolver function. */
	readonly staticScope: boolean
}
/** Shared state for one form or fragment normalization pass. */
type NormalizeState = {
	/** Controls available to field nodes. */
	readonly controls: ControlDefinitionRegistry
	/** Layout values accepted by this exact form kit. */
	readonly grid: readonly number[]
	/** Scoped IDs already claimed by normalized nodes. */
	readonly ids: Set<string>
	/** Tests exact runtime form-kit ownership for nested fragments. */
	readonly ownsFragment: OwnsFragment
	/** Flat destination for normalized nodes. */
	readonly nodes: RuntimeNode[]
}
/** Fragment-local resolver scopes without observable normalized-node metadata. */
const resolverScopes = new WeakMap<RuntimeNode, ResolverScope>()
/**
 * Nodes whose resolved subtree depends only on the definition, the context and
 * the form flags: no resolver function on the node, its ancestors or its
 * descendants, and no array in the subtree.
 */
const staticNodes = new WeakSet<RuntimeNode>()
/** Node properties that can hold a function that resolution does not call. */
const unresolvedFunctionKeys = new Set([
	"component",
	"itemDefault",
	"whenHidden",
])
/** The inputs that produced one resolved definition, besides its values. */
type ResolveInputs = {
	readonly definition: FormDefinition
	readonly context: unknown
	readonly disabled: boolean
	readonly readOnly: boolean
}
const resolveInputs = new WeakMap<ResolvedDefinition, ResolveInputs>()
/** Properties shared by every normalized UI node after resolution. */
type ResolvedNodeBase<Kind extends NodeKind> = {
	/** Preserves non-renderer properties from the normalized definition. */
	readonly [key: string]: unknown
	/** The unique runtime ID, including any array item prefix. */
	readonly id: string
	/** The node category used by the renderer. */
	readonly kind: Kind
	/** The containing section or array node ID, when one exists. */
	readonly parentId?: string
	/** The array path that contains relative field paths for this node. */
	readonly scopePath: string
	/** Whether the renderer includes this node. */
	readonly visible: boolean
	/** Whether user interaction with this node is disabled. */
	readonly disabled: boolean
	/** Whether value changes in this node are read-only. */
	readonly readOnly: boolean
	/** The runtime context supplied to controls and render nodes. */
	readonly context: unknown
	/** The resolved class name, when the definition supplies one. */
	readonly className: unknown
	/** The validated span in the parent grid. */
	readonly span: number | "full" | undefined
}

/** A resolved field node ready for control and field-slot rendering. */
export type ResolvedFieldNode = ResolvedNodeBase<"field"> & {
	/** The absolute React Hook Form path for the field. */
	readonly path: string
	/** The registered control name. */
	readonly control: string
	/** The resolved field label. */
	readonly label: ReactUiContent | undefined
	/** The resolved field description. */
	readonly description: ReactUiContent | undefined
	/** The resolved field-slot configuration. */
	readonly slotOptions: unknown
	/** The resolved application-owned control props. */
	readonly props: unknown
	/** The static option list or resolver supplied by the definition. */
	readonly options: unknown
	/** The current value scope supplied to an option resolver. */
	readonly optionValues: unknown
	/** Whether the definition marks the field as required. */
	readonly required: boolean
	/** The field error display, when the definition supplies one. */
	readonly errorDisplay: ErrorDisplay | undefined
}

/** A resolved section node ready for structural rendering. */
type ResolvedSectionNode = ResolvedNodeBase<"section"> & {
	/** The validated number of grid columns. */
	readonly columns: number
	/** The resolved section title. */
	readonly title: ReactUiContent | undefined
	/** The resolved section description. */
	readonly description: ReactUiContent | undefined
	/** The resolved section-slot configuration. */
	readonly slotOptions: unknown
	/** The resolved child nodes. */
	readonly children: readonly ResolvedNode[]
}

/** A resolved array node ready for field-array rendering. */
export type ResolvedArrayNode = ResolvedNodeBase<"array"> & {
	/** The absolute React Hook Form path for the array. */
	readonly path: string
	/** The item value or factory used by append actions. */
	readonly itemDefault: unknown
	/** The resolved array label. */
	readonly label: ReactUiContent | undefined
	/** The resolved array description. */
	readonly description: ReactUiContent | undefined
	/** The resolved array-slot configuration. */
	readonly slotOptions: unknown
	/** The array error display, when the definition supplies one. */
	readonly errorDisplay: ErrorDisplay | undefined
	/** Resolved child nodes for each current array item. */
	readonly itemChildren: readonly (readonly ResolvedNode[])[]
}

/** A resolved custom render node ready for component rendering. */
type ResolvedRenderNode = ResolvedNodeBase<"render"> & {
	/** The React component inserted into the generated form tree. */
	readonly component: RenderNodeComponent
	/** The absolute array-item path that contains the node, or `""` at the form root. */
	readonly itemPath: string
}

/** A normalized UI node with all dynamic properties resolved. */
export type ResolvedNode =
	| ResolvedArrayNode
	| ResolvedFieldNode
	| ResolvedRenderNode
	| ResolvedSectionNode

/** Lists the child node lists of a resolved node: one per array item. */
export function resolvedChildLists(
	node: ResolvedNode,
): readonly (readonly ResolvedNode[])[] {
	switch (node.kind) {
		case "section":
			return [node.children]
		case "array":
			return node.itemChildren
		case "field":
		case "render":
			return []
		default:
			return assertNever(node, "Unsupported resolved node")
	}
}

/**
 * Selects one resolved node by its ID. A node in an array row has the row path
 * as its ID prefix, such as `rows.2.field:name`.
 */
export function findResolvedNode(
	resolved: ResolvedDefinition,
	id: string,
): ResolvedNode {
	const node = resolved.nodes.find((candidate) => candidate.id === id)
	if (node === undefined) {
		throw new TypeError(errorMessage("FP101", `Unknown UI node id "${id}"`))
	}

	return node
}

/** Lists the paths of the visible fields under one node, or of the whole UI tree, in render order. */
export function visibleFieldPaths(
	resolved: ResolvedDefinition,
	id?: string,
): string[] {
	const paths: string[] = []
	const visit = (node: ResolvedNode): void => {
		if (!node.visible) return
		if (node.kind === "field") {
			paths.push(node.path)
			return
		}
		for (const children of resolvedChildLists(node)) children.forEach(visit)
	}
	const roots =
		id === undefined ? resolved.ui : [findResolvedNode(resolved, id)]
	roots.forEach(visit)

	return paths
}

/** The root UI tree and flat index produced by definition resolution. */
export type ResolvedDefinition = {
	/** Resolved root nodes in render order. */
	readonly ui: readonly ResolvedNode[]
	/** All resolved nodes in depth-first order. */
	readonly nodes: readonly ResolvedNode[]
}

/** The default column and span scale for a form kit. */
const defaultGrid = Object.freeze([1, 2, 3, 4])
/** Path segments rejected to prevent prototype traversal. */
const reservedSegments = new Set(["__proto__", "constructor", "prototype"])

/**
 * The nodes that builder helpers created. Normalization accepts only these
 * nodes and fragment placements, so untyped code cannot pass a hand-written
 * node object through a builder.
 */
const builtNodes = new WeakSet<object>()

/** Records one helper-created node. */
function builtNode(node: Record<string, unknown>): object {
	builtNodes.add(node)

	return node
}

/** Stateless node helpers shared by every schema-bound definition builder. */
const uiBuilder: RuntimeUiBuilder = Object.freeze({
	field(path: unknown, options: unknown): object {
		return builtNode({
			...readBuilderOptions("Field", options),
			kind: "field",
			path,
		})
	},
	section(id: unknown, options: unknown): object {
		return builtNode({
			...readBuilderOptions("Section", options),
			id,
			kind: "section",
		})
	},
	array(path: unknown, options: unknown): object {
		const { children: buildChildren, ...nodeOptions } = readBuilderOptions(
			"Array",
			options,
		)
		if (typeof buildChildren !== "function") {
			throw new TypeError(
				errorMessage("FP102", "Array builder children must be a function"),
			)
		}
		const children = buildChildren(uiBuilder) as unknown
		if (!Array.isArray(children)) {
			throw new TypeError(
				errorMessage("FP103", "Array builder children must return a ui array"),
			)
		}
		return builtNode({
			...nodeOptions,
			children,
			kind: "array",
			path,
		})
	},
	render(id: unknown, options: unknown): object {
		return builtNode({
			...readBuilderOptions("Render", options),
			id,
			kind: "render",
		})
	},
})

/** Validates, sorts, and freezes a form kit grid scale. */
export function normalizeGrid(
	grid: readonly unknown[] | undefined,
	owner: "createFormKit",
): readonly number[] {
	if (grid === undefined) {
		return defaultGrid
	}
	if (!Array.isArray(grid) || grid.length === 0) {
		throw new TypeError(
			errorMessage("FP104", `${owner} grid must be a non-empty array`),
		)
	}

	const unique = new Set<number>()
	for (const value of grid) {
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
			throw new TypeError(
				errorMessage("FP105", `${owner} grid values must be positive integers`),
			)
		}
		if (unique.has(value)) {
			throw new TypeError(
				errorMessage(
					"FP106",
					`${owner} grid cannot contain duplicate ${value}`,
				),
			)
		}
		unique.add(value)
	}
	if (!unique.has(1)) {
		throw new TypeError(errorMessage("FP107", `${owner} grid must include 1`))
	}

	return Object.freeze([...unique].sort((left, right) => left - right))
}

/** Runs the schema-bound builder of one definition or fragment. */
function buildUi(build: unknown, owner: "Form" | "Fragment"): unknown[] {
	if (typeof build !== "function") {
		throw new TypeError(
			errorMessage(
				"FP141",
				`${owner} definition requires a builder function, such as (ui) => [ui.field(...)]`,
			),
		)
	}
	const ui = (build as (builder: RuntimeUiBuilder) => unknown)(uiBuilder)
	if (!Array.isArray(ui)) {
		throw new TypeError(
			errorMessage(
				"FP108",
				`${owner} definition builder must return a ui array`,
			),
		)
	}

	return ui
}

/** Validates the configuration object supplied to one node helper. */
function readBuilderOptions(
	owner: "Array" | "Field" | "Render" | "Section",
	options: unknown,
): Record<string, unknown> {
	if (!isRecord(options)) {
		throw new TypeError(
			errorMessage("FP109", `${owner} builder options must be an object`),
		)
	}
	return options
}

/** Validates and freezes one reusable schema-owned UI fragment. */
export function createFormFragment(
	schema: StandardSchema,
	build: unknown,
	controls: ControlDefinitionRegistry,
	grid: readonly number[],
	ownsFragment: OwnsFragment,
): object {
	assertStandardSchema(schema, "Fragment")
	const ui = snapshotSourceNodes(buildUi(build, "Fragment"))
	normalizeNodes(
		ui,
		{
			controls,
			grid,
			ids: new Set<string>(),
			nodes: [],
			ownsFragment,
		},
		"",
		undefined,
		{
			idPrefix: "",
			pathPrefix: "",
			resolverScope: { appendPath: "", trimSegments: 0 },
			staticScope: true,
		},
	)

	let fragment: RuntimeFragment
	const fields = (options?: unknown): object => {
		const at = normalizeFragmentPlacementOptions(options)
		const placement = Object.freeze({
			fragment,
			...(at === undefined ? {} : { at }),
		})
		return Object.freeze({ [fragmentPlacement]: placement })
	}
	fragment = Object.freeze({
		fields,
		schema,
		[fragmentSource]: ui,
	})
	return fragment
}

/** Validates and freezes a user-authored form definition. */
export function normalizeDefinition<Schema extends StandardSchema>(
	schema: Schema,
	build: unknown,
	controls: ControlDefinitionRegistry,
	grid: readonly number[],
	ownsFragment: OwnsFragment,
	updates?: unknown,
): FormDefinition<Schema> {
	assertStandardSchema(schema, "Form")
	const source = buildUi(build, "Form")
	const normalizedUpdates = normalizeDefinitionUpdates(updates)

	const state = {
		controls,
		grid,
		ids: new Set<string>(),
		ownsFragment,
		nodes: [] as RuntimeNode[],
	}
	const ui = normalizeNodes(source, state, "", undefined, {
		idPrefix: "",
		pathPrefix: "",
		staticScope: true,
	})

	return Object.freeze({
		...normalizedUpdates,
		schema,
		grid,
		ui,
		nodes: Object.freeze([...state.nodes]),
	}) as FormDefinition<Schema>
}

/** Validates and snapshots managed-update policy owned by one definition. */
function normalizeDefinitionUpdates(updates: unknown): Readonly<{
	beforeUpdate?: unknown
	afterUpdate?: unknown
	middleware: readonly unknown[]
}> {
	if (updates !== undefined && !isRecord(updates)) {
		throw new TypeError(
			errorMessage("FP112", "Form definition update options must be an object"),
		)
	}
	const beforeUpdate = updates?.beforeUpdate
	if (beforeUpdate !== undefined && typeof beforeUpdate !== "function") {
		throw new TypeError(
			errorMessage("FP113", "Form definition beforeUpdate must be a function"),
		)
	}
	const afterUpdate = updates?.afterUpdate
	if (afterUpdate !== undefined && typeof afterUpdate !== "function") {
		throw new TypeError(
			errorMessage("FP114", "Form definition afterUpdate must be a function"),
		)
	}
	const middleware = updates?.middleware
	if (middleware !== undefined && !Array.isArray(middleware)) {
		throw new TypeError(
			errorMessage("FP115", "Form definition middleware must be an array"),
		)
	}
	if (middleware?.some((candidate) => typeof candidate !== "function")) {
		throw new TypeError(
			errorMessage(
				"FP116",
				"Form definition middleware must contain functions",
			),
		)
	}

	return Object.freeze({
		...(beforeUpdate === undefined ? {} : { beforeUpdate }),
		...(afterUpdate === undefined ? {} : { afterUpdate }),
		middleware: Object.freeze([...(middleware ?? [])]),
	})
}

/** Validates and normalizes one nested list of UI nodes. */
function normalizeNodes(
	source: readonly unknown[],
	state: NormalizeState,
	scopePath: string,
	parentId: string | undefined,
	options: NormalizeOptions,
): readonly RuntimeNode[] {
	const normalized: RuntimeNode[] = []
	for (const candidate of source) {
		if (!isRecord(candidate)) {
			throw new TypeError(errorMessage("FP117", "UI nodes must be objects"))
		}

		const placement = readFragmentPlacement(candidate)
		if (placement !== undefined) {
			if (!state.ownsFragment(placement.fragment)) {
				throw new TypeError(
					errorMessage(
						"FP118",
						"Fragment placement must come from this exact form kit",
					),
				)
			}
			const at = placement.at ?? ""
			const pathPrefix = joinPath(options.pathPrefix, at)
			const idPrefix =
				placement.at === undefined
					? options.idPrefix
					: joinId(options.idPrefix, placement.at)
			normalized.push(
				...normalizeNodes(
					placement.fragment[fragmentSource],
					state,
					scopePath,
					parentId,
					{
						idPrefix,
						pathPrefix,
						resolverScope: { appendPath: pathPrefix, trimSegments: 0 },
						staticScope: options.staticScope,
					},
				),
			)
			continue
		}

		if (!builtNodes.has(candidate)) {
			throw new TypeError(
				errorMessage(
					"FP119",
					"UI nodes must come from a builder helper, such as ui.field, or from fragment.fields",
				),
			)
		}
		const kind = candidate.kind as NodeKind
		const traits = nodeKindTraits[kind]

		const path = traits.pathBound
			? joinPath(options.pathPrefix, normalizePath(candidate.path))
			: undefined
		if (kind === "field") {
			if (
				typeof candidate.control !== "string" ||
				!Object.hasOwn(state.controls, candidate.control)
			) {
				throw new TypeError(
					errorMessage(
						"FP120",
						`Unknown control "${String(candidate.control)}"`,
					),
				)
			}
			if (typeof candidate.whenHidden !== "function") {
				readWhenHidden(candidate.whenHidden, String(path))
			}
		}
		if (kind === "array" && !("itemDefault" in candidate)) {
			throw new TypeError(
				errorMessage("FP121", `Array "${path}" requires itemDefault`),
			)
		}
		if (traits.pathBound && typeof candidate.errorDisplay !== "function") {
			readErrorDisplay(candidate.errorDisplay, `${traits.label} "${path}"`)
		}

		const fallbackId =
			path === undefined ? `${kind}:${state.nodes.length}` : `${kind}:${path}`
		const hasExplicitId = candidate.id !== undefined
		const localId = normalizeId(hasExplicitId ? candidate.id : fallbackId)
		const id = hasExplicitId ? joinId(options.idPrefix, localId) : localId
		const scopedId = scopePath.length === 0 ? id : `${scopePath}:${id}`
		if (state.ids.has(scopedId)) {
			throw new TypeError(errorMessage("FP122", `Duplicate UI node id "${id}"`))
		}
		state.ids.add(scopedId)

		const rawChildren = candidate.children
		if (traits.container && !Array.isArray(rawChildren)) {
			throw new TypeError(
				errorMessage("FP123", `${kind} node "${id}" requires children`),
			)
		}
		validateStaticLayout(candidate, kind, state.grid)
		const staticScope =
			options.staticScope &&
			!Object.entries(candidate).some(
				([key, value]) =>
					typeof value === "function" && !unresolvedFunctionKeys.has(key),
			)
		const childScope =
			kind === "array" && path !== undefined
				? joinPath(scopePath, path)
				: scopePath
		const childOptions =
			kind === "array" && path !== undefined
				? {
						idPrefix: options.idPrefix,
						pathPrefix: "",
						staticScope,
						...(options.resolverScope === undefined
							? {}
							: {
									resolverScope: {
										appendPath: options.resolverScope.appendPath,
										trimSegments:
											options.resolverScope.trimSegments +
											path.split(".").length +
											1,
									},
								}),
					}
				: { ...options, staticScope }
		const children = Array.isArray(rawChildren)
			? normalizeNodes(rawChildren, state, childScope, id, childOptions)
			: undefined
		const node = Object.freeze({
			...candidate,
			id,
			kind,
			...(path === undefined ? {} : { path }),
			...(parentId === undefined ? {} : { parentId }),
			scopePath,
			...(children === undefined ? {} : { children }),
		}) as RuntimeNode
		if (options.resolverScope !== undefined) {
			resolverScopes.set(node, options.resolverScope)
		}
		if (
			staticScope &&
			kind !== "array" &&
			(children ?? []).every((child) => staticNodes.has(child))
		) {
			staticNodes.add(node)
		}
		state.nodes.push(node)
		normalized.push(node)
	}
	return Object.freeze(normalized)
}

/** Retains one immutable shallow snapshot of fragment-authored source nodes. */
function snapshotSourceNodes(source: readonly unknown[]): readonly unknown[] {
	return Object.freeze(
		source.map((candidate) => {
			if (!isRecord(candidate) || !builtNodes.has(candidate)) {
				return candidate
			}
			const snapshot = Object.freeze({
				...candidate,
				...(Array.isArray(candidate.children)
					? { children: snapshotSourceNodes(candidate.children) }
					: {}),
			})
			builtNodes.add(snapshot)

			return snapshot
		}),
	)
}

/** Reads private runtime data from an opaque fragment placement. */
function readFragmentPlacement(
	candidate: Record<string, unknown>,
): RuntimeFragmentPlacement | undefined {
	const placement = (candidate as Record<PropertyKey, unknown>)[
		fragmentPlacement
	]
	if (placement === undefined) {
		return undefined
	}
	return placement as RuntimeFragmentPlacement
}

/** Validates the optional object path supplied to `fragment.fields`. */
function normalizeFragmentPlacementOptions(
	options: unknown,
): string | undefined {
	if (options === undefined) {
		return undefined
	}
	if (!isRecord(options) || !("at" in options)) {
		throw new TypeError(
			errorMessage(
				"FP124",
				"Fragment placement options must contain an at path",
			),
		)
	}
	return normalizePath(options.at)
}

/** Resolves all dynamic definition values for the current input and context. */
export function resolveDefinition<Schema extends StandardSchema, Context>(
	definition: FormDefinition<Schema>,
	values: FormInput<Schema>,
	context: Context,
	options: {
		/** Disables all nodes in the resolved definition. */
		readonly disabled?: boolean
		/** Makes all nodes in the resolved definition read-only. */
		readonly readOnly?: boolean
	},
	previous?: ResolvedDefinition,
): ResolvedDefinition {
	const inputs: ResolveInputs = {
		definition,
		context,
		disabled: options.disabled === true,
		readOnly: options.readOnly === true,
	}
	const previousInputs =
		previous === undefined ? undefined : resolveInputs.get(previous)
	// A static node resolves to the same result while these inputs stay equal.
	const reuseStatic =
		previousInputs !== undefined &&
		previousInputs.definition === definition &&
		Object.is(previousInputs.context, context) &&
		previousInputs.disabled === inputs.disabled &&
		previousInputs.readOnly === inputs.readOnly
	const resolvedNodes: ResolvedNode[] = []
	/** Adds a reused subtree to the flat list in the order of a visit. */
	const pushResolvedSubtree = (node: ResolvedNode): void => {
		for (const children of resolvedChildLists(node)) {
			for (const child of children) pushResolvedSubtree(child)
		}
		resolvedNodes.push(node)
	}
	const resolveNodes = (
		nodes: readonly RuntimeNode[],
		pathPrefix: string,
		idPrefix: string,
		parent: {
			readonly visible: boolean
			readonly disabled: boolean
			readonly readOnly: boolean
			/** The parent grid column count, when it defines a grid. */
			readonly columns?: number
		},
		previousNodes?: readonly ResolvedNode[],
	): readonly ResolvedNode[] => {
		const nextNodes = nodes.map((node, index) => {
			const id = idPrefix.length === 0 ? node.id : `${idPrefix}.${node.id}`
			const previousCandidate = previousNodes?.[index]
			const previousNode =
				previousCandidate?.id === id && previousCandidate.kind === node.kind
					? previousCandidate
					: undefined
			if (reuseStatic && previousNode !== undefined && staticNodes.has(node)) {
				pushResolvedSubtree(previousNode)
				return previousNode
			}
			const { children: _templateChildren, ...nodeShell } = node
			const resolverValues = getResolverValues(node, values, pathPrefix)
			const visible =
				parent.visible &&
				resolveValue(node.visible, true, resolverValues, context)
			const disabled =
				parent.disabled ||
				resolveValue(node.disabled, false, resolverValues, context)
			const readOnly =
				parent.readOnly ||
				resolveValue(node.readOnly, false, resolverValues, context)
			const common = {
				...nodeShell,
				id,
				visible,
				disabled,
				readOnly,
				context,
				className: resolveOptional(node.className, resolverValues, context),
				span: validateSpan(
					resolveOptional(node.span, resolverValues, context),
					definition.grid,
					parent.columns,
				),
			}

			let resolved: ResolvedNode
			switch (node.kind) {
				case "field": {
					const path = joinPath(pathPrefix, String(node.path))
					resolved = Object.freeze({
						...common,
						kind: "field",
						path,
						control: String(node.control),
						label: resolveOptional<ReactUiContent | undefined>(
							node.label,
							resolverValues,
							context,
						),
						description: resolveOptional<ReactUiContent | undefined>(
							node.description,
							resolverValues,
							context,
						),
						slotOptions: resolveOptional(
							node.slotOptions,
							resolverValues,
							context,
						),
						required: resolveValue(
							node.required,
							false,
							resolverValues,
							context,
						),
						props: resolveOptional(node.props, resolverValues, context),
						errorDisplay: readErrorDisplay(
							resolveOptional(node.errorDisplay, resolverValues, context),
							`Field "${path}"`,
						),
						options: node.options,
						optionValues:
							typeof node.options === "function" ? resolverValues : undefined,
					})
					break
				}
				case "section": {
					const previousSection =
						previousNode?.kind === "section" ? previousNode : undefined
					const columns = validateColumns(
						resolveValue(node.columns, 1, resolverValues, context),
						definition.grid,
					)
					const children = resolveNodes(
						node.children ?? [],
						pathPrefix,
						idPrefix,
						{ visible, disabled, readOnly, columns },
						previousSection?.children,
					)
					resolved = Object.freeze({
						...common,
						kind: "section",
						columns,
						title: resolveOptional<ReactUiContent | undefined>(
							node.title,
							resolverValues,
							context,
						),
						description: resolveOptional<ReactUiContent | undefined>(
							node.description,
							resolverValues,
							context,
						),
						slotOptions: resolveOptional(
							node.slotOptions,
							resolverValues,
							context,
						),
						children,
					})
					break
				}
				case "array": {
					const previousArray =
						previousNode?.kind === "array" ? previousNode : undefined
					const path = joinPath(pathPrefix, String(node.path))
					const arrayValue = getPathValue(values, path)
					const itemChildren = Array.isArray(arrayValue)
						? reuseResolvedItems(
								previousArray?.itemChildren,
								arrayValue.map((_item, index) =>
									resolveNodes(
										node.children ?? [],
										`${path}.${index}`,
										// The absolute row path already contains the outer row prefix.
										`${path}.${index}`,
										{ visible, disabled, readOnly },
										previousArray?.itemChildren[index],
									),
								),
							)
						: reuseResolvedItems(previousArray?.itemChildren, [])
					resolved = Object.freeze({
						...common,
						kind: "array",
						path,
						itemDefault: node.itemDefault,
						label: resolveOptional<ReactUiContent | undefined>(
							node.label,
							resolverValues,
							context,
						),
						description: resolveOptional<ReactUiContent | undefined>(
							node.description,
							resolverValues,
							context,
						),
						slotOptions: resolveOptional(
							node.slotOptions,
							resolverValues,
							context,
						),
						errorDisplay: readErrorDisplay(
							resolveOptional(node.errorDisplay, resolverValues, context),
							`Array "${path}"`,
						),
						itemChildren,
					})
					break
				}
				case "render":
					resolved = Object.freeze({
						...common,
						kind: "render",
						component: node.component as RenderNodeComponent,
						itemPath: pathPrefix,
					})
					break
			}
			if (
				previousNode !== undefined &&
				hasEqualResolvedProperties(previousNode, resolved)
			) {
				resolved = previousNode
			}
			resolvedNodes.push(resolved)
			return resolved
		})
		return reuseResolvedItems(previousNodes, nextNodes)
	}

	const ui = resolveNodes(
		definition.ui as readonly RuntimeNode[],
		"",
		"",
		{
			visible: true,
			disabled: inputs.disabled,
			readOnly: inputs.readOnly,
		},
		previous?.ui,
	)
	const nodes = reuseResolvedItems(previous?.nodes, resolvedNodes)
	const resolved =
		previous !== undefined && ui === previous.ui && nodes === previous.nodes
			? previous
			: Object.freeze({ ui, nodes })
	resolveInputs.set(resolved, inputs)
	return resolved
}

/** A field with a `whenHidden` action and its visibility for one value set. */
type WhenHiddenField = {
	/** The normalized field node that declares `whenHidden`. */
	readonly node: RuntimeNode
	/** Whether the field and all its ancestors are visible. */
	readonly visible: boolean
	/** The value scope supplied to the field resolvers. */
	readonly resolverValues: unknown
	/** The array item path that contains the field, or an empty string. */
	readonly pathPrefix: string
}

/** Reports whether any field in a definition declares `whenHidden`. */
export function hasWhenHidden(definition: FormDefinition): boolean {
	return (definition.nodes as readonly RuntimeNode[]).some(
		(node) => node.kind === "field" && node.whenHidden !== undefined,
	)
}

/**
 * Resolves one round of the `whenHidden` cascade: the fields that the
 * transaction hides and that no earlier round decided, and their writes.
 */
export function resolveHiddenFieldWrites<Input extends FieldValues, Context>(
	definition: FormDefinition,
	transaction: ValueTransaction<Input, Context>,
	initialValues: unknown,
	round: HiddenFieldRound,
): HiddenFieldDecisions {
	const { context, source } = transaction
	const previous = collectWhenHiddenFields(
		definition,
		transaction.previousValues,
		context,
	)
	const next = collectWhenHiddenFields(
		definition,
		transaction.nextValues,
		context,
	)
	const pairings: RowPairings = new Map()
	const decided: string[] = []
	const writes: HiddenFieldWrite[] = []
	for (const [path, field] of next) {
		if (field.visible || round.decided.has(path)) continue
		const previousPath = previousRowPath(
			path,
			transaction.previousValues,
			round.proposal,
			pairings,
		)
		if (previousPath === undefined) continue
		if (previous.get(previousPath)?.visible !== true) continue
		// Array paths use item positions, and a structural change moves items.
		if (
			sourcePolicies[source.type].reshapesSourceArray &&
			"path" in source &&
			path.startsWith(`${source.path}.`)
		) {
			continue
		}

		decided.push(path)
		const action = readWhenHidden(
			resolveOptional(field.node.whenHidden, field.resolverValues, context),
			path,
		)
		if (action === "keep") continue
		if (action !== "reset") {
			writes.push({ path, value: action.value })
			continue
		}
		const initial = readPatchTarget(initialValues, path.split("."))
		if (!initial.exists && field.pathPrefix.length > 0) {
			throw new TypeError(
				errorMessage(
					"FP125",
					`Field "${path}" has no initial value for whenHidden "reset". Use whenHidden { value } instead.`,
				),
			)
		}
		writes.push({ path, value: initial.value })
	}
	return { decided, writes }
}

/** The row pairing of each proposed array, by its previous array. */
type RowPairings = Map<unknown, Map<unknown, readonly (number | undefined)[]>>

/**
 * Maps a field path in the proposed values to the same row in the previous
 * values, or `undefined` for a row that has no previous row.
 */
function previousRowPath(
	path: string,
	previousValues: unknown,
	proposal: unknown,
	pairings: RowPairings,
): string | undefined {
	let previous = previousValues
	let next = proposal
	const segments: string[] = []
	for (const segment of path.split(".")) {
		let previousSegment = segment
		if (Array.isArray(previous) && Array.isArray(next)) {
			let byPrevious = pairings.get(next)
			if (byPrevious === undefined) {
				byPrevious = new Map()
				pairings.set(next, byPrevious)
			}
			let pairs = byPrevious.get(previous)
			if (pairs === undefined) {
				pairs = pairRows(previous, next)
				byPrevious.set(previous, pairs)
			}
			const index = pairs[Number(segment)]
			if (index === undefined) return undefined
			previousSegment = String(index)
		}
		previous = readChild(previous, previousSegment)
		next = readChild(next, segment)
		segments.push(previousSegment)
	}
	return segments.join(".")
}

/**
 * Pairs each proposed row with the previous row it is, one to one. A row
 * unchanged at its index is itself. Each other row, in order, is the first
 * unpaired previous row with an equal value: that row moved. The remaining
 * rows are the remaining previous rows, edited, in order.
 */
function pairRows(
	previous: readonly unknown[],
	next: readonly unknown[],
): readonly (number | undefined)[] {
	const pairs = next.map((row, index) =>
		index < previous.length && areFormValuesEqual(previous[index], row)
			? index
			: undefined,
	)
	const paired = new Set(pairs)
	next.forEach((row, index) => {
		if (pairs[index] !== undefined) return
		const match = previous.findIndex(
			(candidate, candidateIndex) =>
				!paired.has(candidateIndex) && areFormValuesEqual(candidate, row),
		)
		if (match === -1) return
		pairs[index] = match
		paired.add(match)
	})
	const rest = previous.flatMap((_, index) =>
		paired.has(index) ? [] : [index],
	)
	next.forEach((_, index) => {
		if (pairs[index] === undefined) pairs[index] = rest.shift()
	})
	return pairs
}

/** Reads one property of an object value; other values have no properties. */
function readChild(value: unknown, segment: string): unknown {
	return value !== null && typeof value === "object"
		? (value as Record<string, unknown>)[segment]
		: undefined
}

/** Resolves the visibility of every field that declares `whenHidden`. */
function collectWhenHiddenFields(
	definition: FormDefinition,
	values: unknown,
	context: unknown,
): ReadonlyMap<string, WhenHiddenField> {
	const fields = new Map<string, WhenHiddenField>()
	const visit = (
		nodes: readonly RuntimeNode[],
		pathPrefix: string,
		parentVisible: boolean,
	): void => {
		for (const node of nodes) {
			const resolverValues = getResolverValues(node, values, pathPrefix)
			const visible =
				parentVisible &&
				resolveValue(node.visible, true, resolverValues, context)
			switch (node.kind) {
				case "field":
					if (node.whenHidden === undefined) break
					fields.set(joinPath(pathPrefix, String(node.path)), {
						node,
						visible,
						resolverValues,
						pathPrefix,
					})
					break
				case "section":
					visit(node.children ?? [], pathPrefix, visible)
					break
				case "array": {
					const path = joinPath(pathPrefix, String(node.path))
					const items = getPathValue(values, path)
					if (!Array.isArray(items)) break
					for (let index = 0; index < items.length; index++) {
						visit(node.children ?? [], `${path}.${index}`, visible)
					}
					break
				}
				case "render":
					break
				default:
					assertNever(node.kind, 'Unsupported UI node kind "%s"')
			}
		}
	}
	visit(definition.ui as readonly RuntimeNode[], "", true)
	return fields
}

/** Validates one static or resolved `whenHidden` action. */
function readWhenHidden(
	value: unknown,
	path: string,
): "keep" | "reset" | { readonly value: unknown } {
	if (value === undefined) return "keep"
	if (value === "keep" || value === "reset") return value
	if (isRecord(value) && Object.hasOwn(value, "value")) {
		return value as { readonly value: unknown }
	}
	throw new TypeError(
		errorMessage(
			"FP126",
			`Field "${path}" whenHidden must be "keep", "reset", or an object with a value property`,
		),
	)
}

/** Validates one static or resolved error display. */
export function readErrorDisplay(
	value: unknown,
	owner: string,
): ErrorDisplay | undefined {
	if (value === undefined || value === "all" || value === "first") {
		return value
	}
	throw new TypeError(
		errorMessage("FP127", `${owner} errorDisplay must be "all" or "first"`),
	)
}

/** Reuses a frozen resolved list when each item retains its reference. */
function reuseResolvedItems<Value>(
	previous: readonly Value[] | undefined,
	next: Value[],
): readonly Value[] {
	return previous !== undefined &&
		previous.length === next.length &&
		next.every((item, index) => Object.is(item, previous[index]))
		? previous
		: Object.freeze(next)
}

/** Compares one resolved node after its child lists have been reconciled. */
function hasEqualResolvedProperties(
	previous: ResolvedNode,
	next: ResolvedNode,
): boolean {
	const keys = Object.keys(next)
	return (
		Object.keys(previous).length === keys.length &&
		keys.every((key) => hasEqualResolvedValue(previous[key], next[key]))
	)
}

/** Compares opaque resolved values without traversing nested configuration. */
export function hasEqualResolvedValue(
	previous: unknown,
	next: unknown,
): boolean {
	if (Object.is(previous, next)) return true
	if (previous === null || next === null) return false
	if (typeof previous !== "object" || typeof next !== "object") return false

	const prototype = Object.getPrototypeOf(next)
	if (
		prototype !== Object.getPrototypeOf(previous) ||
		(prototype !== null &&
			prototype !== Object.prototype &&
			prototype !== Array.prototype)
	) {
		return false
	}
	const keys = Reflect.ownKeys(next)
	return (
		Reflect.ownKeys(previous).length === keys.length &&
		keys.every(
			(key) =>
				Object.hasOwn(previous, key) &&
				Object.is(
					(previous as Record<PropertyKey, unknown>)[key],
					(next as Record<PropertyKey, unknown>)[key],
				),
		)
	)
}

/** Selects the local value for fragment resolvers or the complete form input. */
function getResolverValues(
	node: RuntimeNode,
	values: unknown,
	pathPrefix: string,
): unknown {
	const scope = resolverScopes.get(node)
	if (scope === undefined) {
		return values
	}
	const prefixSegments = pathPrefix.length === 0 ? [] : pathPrefix.split(".")
	if (scope.trimSegments > prefixSegments.length) {
		throw new TypeError(
			errorMessage("FP128", "Fragment resolver scope is invalid"),
		)
	}
	const basePath = prefixSegments
		.slice(0, prefixSegments.length - scope.trimSegments)
		.join(".")
	const localPath = joinPath(basePath, scope.appendPath)
	return localPath.length === 0 ? values : getPathValue(values, localPath)
}

/** Resolves a value or uses its default when it is absent. */
function resolveValue<Value, Context>(
	value: unknown,
	fallback: Value,
	values: unknown,
	context: Context,
): Value {
	return value === undefined
		? fallback
		: resolveOptional<Value>(value, values, context)
}

/** Resolves a synchronous UI value when it is a function. */
function resolveOptional<Value = unknown, Context = unknown>(
	value: unknown,
	values: unknown,
	context: Context,
): Value {
	if (typeof value !== "function") {
		return value as Value
	}
	const result = (
		value as (
			resolverValues: unknown,
			details: {
				readonly context: Readonly<Context>
			},
		) => unknown
	)(values, { context })
	if (isPromiseLike(result)) {
		throw new TypeError(
			errorMessage("FP129", "UI resolvers must be synchronous"),
		)
	}
	return result as Value
}

/** Reads a value from an object by a validated dot path. */
function getPathValue(value: unknown, path: string): unknown {
	if (path.length === 0) return value
	return path.split(".").reduce(readChild, value)
}

/** Validates a relative field or array path. */
function normalizePath(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new TypeError(
			errorMessage("FP130", "Field and array paths must be non-empty strings"),
		)
	}
	if (!/^[^.[\]]+(?:\.[^.[\]]+)*$/.test(value)) {
		throw new TypeError(
			errorMessage(
				"FP131",
				`Path "${value}" uses invalid React Hook Form syntax`,
			),
		)
	}
	const segments = value.split(".")
	for (const [index, segment] of segments.entries()) {
		if (segment.length === 0 || reservedSegments.has(segment)) {
			throw new TypeError(
				errorMessage("FP132", `Path "${value}" contains an invalid segment`),
			)
		}
		if (index === 0 && /^\d+$/.test(segment)) {
			throw new TypeError(
				errorMessage("FP133", `Path "${value}" starts with an array index`),
			)
		}
	}
	return value
}

/** Validates a non-empty UI node ID. */
function normalizeId(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new TypeError(
			errorMessage("FP134", "UI node ids must be non-empty strings"),
		)
	}
	return value
}

/** Rejects invalid static layout before the definition reaches React. */
function validateStaticLayout(
	candidate: Record<string, unknown>,
	kind: NodeKind,
	grid: readonly number[],
): void {
	if (typeof candidate.span !== "function") {
		validateSpan(candidate.span, grid)
	}
	if (kind === "section" && typeof candidate.columns !== "function") {
		validateColumns(
			candidate.columns === undefined ? 1 : candidate.columns,
			grid,
		)
	}
}

/** Joins a path scope and relative path. */
function joinPath(prefix: string, path: string): string {
	if (prefix.length === 0) {
		return path
	}
	if (path.length === 0) {
		return prefix
	}
	return `${prefix}.${path}`
}

/** Joins deterministic fragment placement and explicit node ID namespaces. */
function joinId(prefix: string, id: string): string {
	if (prefix.length === 0) {
		return id
	}
	if (id.length === 0) {
		return prefix
	}
	return `${prefix}:${id}`
}

/** Validates a section column count against the kit grid. */
function validateColumns(value: unknown, grid: readonly number[]): number {
	if (typeof value !== "number" || !grid.includes(value)) {
		throw new TypeError(
			errorMessage("FP135", `Section layout columns must use the kit grid`),
		)
	}
	return value
}

/** Validates a node span against the kit grid and its parent grid. */
function validateSpan(
	value: unknown,
	grid: readonly number[],
	parentColumns?: number,
): number | "full" | undefined {
	if (value === undefined || value === "full") {
		return value
	}
	if (
		typeof value !== "number" ||
		!grid.includes(value) ||
		(parentColumns !== undefined && value > parentColumns)
	) {
		throw new TypeError(
			errorMessage("FP136", "Layout span must use the kit grid"),
		)
	}
	return value
}

/** Asserts that a value implements the Standard Schema validation contract. */
function assertStandardSchema(
	value: unknown,
	owner: "Form" | "Fragment",
): asserts value is StandardSchema {
	if (
		!isRecord(value) ||
		!isRecord(value["~standard"]) ||
		typeof value["~standard"].validate !== "function"
	) {
		throw new TypeError(
			errorMessage(
				"FP137",
				`${owner} schema must implement Standard Schema validate`,
			),
		)
	}
}

/** Tests whether a value is a non-array object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}
