"use client"

import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { kit } from "./test-fixtures.js"

describe("whenHidden in a mounted form", () => {
	it("resets a hidden field in the managed update that hides it", () => {
		const accountSchema = z.object({
			accountType: z.string(),
			companyName: z.string(),
		})
		const transactions: string[] = []
		const definition = kit.defineForm(
			accountSchema,
			(ui) => [
				ui.field("accountType", { control: "text", label: "Account type" }),
				ui.field("companyName", {
					control: "text",
					label: "Company name",
					visible: (values) => values.accountType === "company",
					whenHidden: "reset",
				}),
			],
			{
				middleware: [
					() => (next) => (transaction) => {
						transactions.push(JSON.stringify(transaction.nextValues))
						return next(transaction.patches)
					},
				],
			},
		)

		function View() {
			const form = kit.useForm(definition, {
				defaultValues: { accountType: "company", companyName: "" },
			})
			return <kit.AutoForm form={form} />
		}

		render(<View />)
		fireEvent.change(screen.getByLabelText("Company name"), {
			target: { value: "Acme" },
		})
		transactions.length = 0
		fireEvent.change(screen.getByLabelText("Account type"), {
			target: { value: "personal" },
		})

		expect(screen.queryByLabelText("Company name")).toBeNull()
		expect(transactions).toEqual([
			JSON.stringify({ accountType: "personal", companyName: "" }),
		])

		fireEvent.change(screen.getByLabelText("Account type"), {
			target: { value: "company" },
		})
		expect(
			(screen.getByLabelText("Company name") as HTMLInputElement).value,
		).toBe("")
	})

	it("resets a field to undefined after api.unregister removes its default value", () => {
		const profileSchema = z.object({ kind: z.string(), title: z.string() })
		const definition = kit.defineForm(profileSchema, (ui) => [
			ui.field("kind", { control: "text", label: "Kind" }),
			ui.field("title", {
				control: "text",
				label: "Title",
				visible: (values) => values.kind === "person",
				whenHidden: "reset",
			}),
		])
		let form: ReturnType<typeof useProfileForm> | undefined
		function useProfileForm() {
			return kit.useForm(definition, {
				defaultValues: { kind: "person", title: "Dr" },
			})
		}
		function View() {
			form = useProfileForm()
			return <kit.AutoForm form={form} />
		}

		render(<View />)
		// RHF unregister also removes the default value of the field.
		form?.api.unregister("title")
		fireEvent.change(screen.getByLabelText("Kind"), {
			target: { value: "company" },
		})

		expect(form?.api.getValues()).toEqual({ kind: "company", title: undefined })
	})
})
