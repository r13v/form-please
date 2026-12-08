import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		environment: "jsdom",
		include: ["src/**/*.oracle.tsx"],
		setupFiles: ["tests/setup.ts"],
	},
})
