import { act, renderHook } from "@testing-library/react"
import { useFieldArray, useForm } from "react-hook-form"
import { describe, expect, it } from "vitest"

/**
 * Each test pins one React Hook Form behavior that Form Please relies on. A
 * failure after an RHF upgrade names the assumption to revisit.
 */
describe("React Hook Form contract", () => {
	type Values = { rows: { name: string }[]; title: string }
	const defaultValues: Values = {
		rows: [{ name: "a" }, { name: "b" }],
		title: "",
	}

	function useRows() {
		const form = useForm<Values>({ defaultValues })
		const rows = useFieldArray({ control: form.control, name: "rows" })
		return { form, rows }
	}

	it("setValue of a row leaf keeps useFieldArray row IDs (managed commit of array roots)", () => {
		const { result } = renderHook(useRows)
		const ids = result.current.rows.fields.map((field) => field.id)
		act(() => {
			result.current.form.setValue("rows.1.name", "B")
		})
		expect(result.current.rows.fields.map((field) => field.id)).toEqual(ids)
		expect(result.current.form.getValues().rows[1]?.name).toBe("B")
	})

	it("getValues is a shallow copy whose nested objects change on setValue (coordinator previousValues)", () => {
		const { result } = renderHook(useRows)
		const before = result.current.form.getValues()
		act(() => {
			result.current.form.setValue("rows.1.name", "B")
		})
		expect(before.rows[1]?.name).toBe("B")
	})

	it("setValues shallow-merges top-level keys (topLevelUpdates)", () => {
		const { result } = renderHook(useRows)
		act(() => {
			result.current.form.setValues({ title: "Next" } as Values)
		})
		expect(result.current.form.getValues()).toEqual({
			rows: defaultValues.rows,
			title: "Next",
		})
	})

	it("native row operations remap only array-shaped error branches (commitRowOperation)", () => {
		const { result } = renderHook(useRows)
		act(() => {
			result.current.form.setError("rows.1.name", { message: "Second" })
		})
		act(() => {
			result.current.rows.remove(0)
		})
		expect(
			result.current.form.getFieldState("rows.0.name").error?.message,
		).toBe("Second")
	})

	it("handleSubmit rethrows a truthy rejection and marks the submit unsuccessful (submission errors)", async () => {
		const { result } = renderHook(() => useForm<Values>({ defaultValues }))
		const marker = { rejected: true }
		await act(async () => {
			await expect(
				result.current.handleSubmit(() => {
					throw marker
				})(),
			).rejects.toBe(marker)
		})
		expect(result.current.formState.isSubmitSuccessful).toBe(false)
	})

	it("control._names.mount lists registered fields (error focus)", () => {
		const { result } = renderHook(() => useForm<Values>({ defaultValues }))
		act(() => {
			result.current.register("title")
		})
		expect([...result.current.control._names.mount]).toContain("title")
	})

	it("control._fields marks a mounted field with _f.mount, and an array name without _f (error focus)", () => {
		const { result } = renderHook(useRows)
		let ref!: (element: HTMLInputElement | null) => void
		act(() => {
			ref = result.current.form.register("rows.0.name").ref
			ref(document.createElement("input"))
		})
		const fields = result.current.form.control._fields
		const row = () =>
			(fields.rows as unknown as { name: { _f: { mount: boolean } } }[])[0]
		expect(fields.rows?._f).toBeUndefined()
		expect(row()?.name._f.mount).toBe(true)
		act(() => ref(null))
		expect(row()?.name._f.mount).toBe(false)
	})

	it("control._formState.errors holds the submit errors in onInvalid, before a render (error focus)", async () => {
		const { result } = renderHook(() =>
			useForm<Values>({
				defaultValues,
				resolver: async () => ({
					errors: { title: { message: "Enter a title", type: "x" } },
					values: {},
				}),
			}),
		)
		let seen: unknown
		await act(async () => {
			await result.current.handleSubmit(
				() => {},
				() => {
					seen = result.current.control._formState.errors.title?.message
				},
			)()
		})
		expect(seen).toBe("Enter a title")
	})

	it("subscribe reports isSubmitted changes (managed revalidation)", async () => {
		const { result } = renderHook(() => useForm<Values>({ defaultValues }))
		const seen: (boolean | undefined)[] = []
		const unsubscribe = result.current.subscribe({
			formState: { isSubmitted: true },
			callback: ({ isSubmitted }) => {
				seen.push(isSubmitted)
			},
		})
		await act(() => result.current.handleSubmit(() => {})())
		unsubscribe()
		expect(seen).toContain(true)
	})

	it("reset with keepDefaultValues keeps the default baseline (history and persistence restore)", () => {
		const { result } = renderHook(() => useForm<Values>({ defaultValues }))
		act(() => {
			result.current.reset(
				{ ...defaultValues, title: "Restored" },
				{ keepDefaultValues: true },
			)
		})
		expect(result.current.formState.defaultValues?.title).toBe("")
		expect(result.current.getValues().title).toBe("Restored")
	})

	it("control._defaultValues is the current baseline at once (whenHidden reset)", () => {
		const { result } = renderHook(() => useForm<Values>({ defaultValues }))
		act(() => {
			result.current.reset({ ...defaultValues, title: "Loaded" })
			expect(result.current.control._defaultValues.title).toBe("Loaded")
			result.current.reset(
				{ ...defaultValues, title: "Restored" },
				{ keepDefaultValues: true },
			)
			expect(result.current.control._defaultValues.title).toBe("Loaded")
		})
	})
})
