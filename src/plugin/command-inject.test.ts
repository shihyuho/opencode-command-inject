import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import { collectInjectedCommands, injectCommandPrompt } from "./command-inject"
import type { CommandInfo } from "../command-sources"
import type { CommandInjectConfig } from "../config"
import type { LoadedSkillCommandInput } from "../command-sources"
import { withTempDir, writeText } from "../test-utils/temp-dir"

interface CollectOptions {
  projectRoot: string
  logger?: { warn: (message: string) => void }
  existingCommands?: CommandInfo[]
  loadedSkills?: LoadedSkillCommandInput[]
  config?: CommandInjectConfig
}

function collect(options: CollectOptions): Promise<CommandInfo[]> {
  return collectInjectedCommands({
    projectRoot: options.projectRoot,
    logger: options.logger ?? { warn: vi.fn() },
    existingCommands: options.existingCommands ?? [],
    loadedSkills: options.loadedSkills,
    config: options.config,
  })
}

function names(commands: CommandInfo[]): string[] {
  return commands.map((command) => command.name)
}

describe("collectInjectedCommands", () => {
  it("loads make and npm commands during startup", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }))

      const commands = await collect({ projectRoot: dir })

      expect(names(commands)).toEqual(expect.arrayContaining(["make:build", "npm:test"]))
    })
  })

  it("loads split Makefile declarations without duplicate warnings", async () => {
    await withTempDir(async (dir) => {
      await writeText(
        join(dir, "Makefile"),
        [
          ".PHONY: deploy-web",
          "deploy-web: COMPONENTS := config api",
          "deploy-web: deploy ## Deploy web components",
          "deploy:",
          "\t@echo deploying"
        ].join("\n")
      )
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({ projectRoot: dir, logger: { warn } })
      const deploy = commands.find((command) => command.name === "make:deploy-web")

      expect(deploy?.description).toBe("Deploy web components")
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining("duplicate command 'make:deploy-web'")
      )
    })
  })

  it("TEST-01 keeps canonical make, pnpm, and skill names when no prefix config is provided", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest" } }))

      const commands = await collect({
        projectRoot: dir,
        loadedSkills: [{ name: "review", description: "Review", template: "echo" }],
      })

      expect(names(commands)).toEqual(
        expect.arrayContaining(["make:build", "pnpm:test", "skill:review"])
      )
      expect(names(commands)).not.toContain("build")
      expect(names(commands)).not.toContain("test")
      expect(names(commands)).not.toContain("review")
    })
  })

  it("TEST-02 keeps source force-on behavior when global prefixing is disabled", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest" } }))

      const commands = await collect({
        projectRoot: dir,
        loadedSkills: [{ name: "review:security", description: "Security review", template: "echo" }],
        config: {
          command_name_prefix: {
            disable: true,
          },
          sources: {
            makefile: {
              command_name_prefix: {
                disable: false,
              },
            },
            skill: {
              command_name_prefix: {
                value: "custom",
              },
            },
          },
        },
      })

      expect(names(commands)).toEqual(
        expect.arrayContaining(["make:build", "test", "review:security"])
      )
      expect(names(commands)).not.toContain("pnpm:test")
      expect(names(commands)).not.toContain("skill:review:security")
      expect(names(commands)).not.toContain("custom:review:security")
    })
  })

  it("TEST-03 propagates per-source custom prefixes in prefix:name format, including nested skill names", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest" } }))

      const commands = await collect({
        projectRoot: dir,
        loadedSkills: [{ name: "review:security", description: "Security review", template: "echo" }],
        config: {
          command_name_prefix: {
            disable: true,
          },
          sources: {
            makefile: {
              command_name_prefix: {
                disable: false,
                value: "maker",
              },
            },
            skill: {
              command_name_prefix: {
                disable: false,
                value: "custom",
              },
            },
          },
        },
      })

      expect(names(commands)).toEqual(
        expect.arrayContaining(["maker:build", "test", "custom:review:security"])
      )
      expect(names(commands)).not.toContain("make:build")
      expect(names(commands)).not.toContain("skill:review:security")
    })
  })

  it("TEST-04 keeps existing command precedence for canonical-name collisions without customized fallback", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands: [{ name: "make:build", description: "existing", template: "custom build" }],
      })

      expect(names(commands)).not.toContain("make:build")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("make:build"))
    })
  })

  it("TEST-04 plugin-layer collisions against existing commands fall back to canonical names with [command-inject] warnings", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands: [{ name: "build", description: "existing", template: "existing build" }],
        config: {
          command_name_prefix: {
            disable: true,
          },
        },
      })

      expect(names(commands)).toContain("make:build")
      expect(names(commands)).not.toContain("build")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[command-inject]"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("customized command name collision on 'build'"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("makefile"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("make:build"))
    })
  })

  it("TEST-04 reports attempted canonical fallback and keeps existing precedence when fallback still collides", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands: [
          { name: "build", description: "existing raw", template: "existing build" },
          { name: "make:build", description: "existing canonical", template: "existing make build" },
        ],
        config: {
          command_name_prefix: {
            disable: true,
          },
        },
      })

      expect(names(commands)).not.toContain("build")
      expect(names(commands)).not.toContain("make:build")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("attempted canonical fallback"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping existing"))
    })
  })

  it("TEST-04 falls back only the actual collision group when existing commands block a customized name", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(
        join(dir, "package.json"),
        JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { build: "vite build", test: "vitest" } })
      )
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands: [{ name: "build", description: "external build", template: "external build" }],
        config: {
          command_name_prefix: {
            disable: true,
          },
          sources: {
            "npm-scripts": {
              command_name_prefix: {
                disable: false,
                value: "package",
              },
            },
          },
        },
      })

      expect(names(commands)).toEqual(
        expect.arrayContaining(["make:build", "package:build", "package:test"])
      )
      expect(names(commands)).not.toContain("build")
      expect(names(commands)).not.toContain("test")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("customized command name collision on 'build'"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("makefile"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("make:build"))
    })
  })

  it("TEST-04 keeps config-defined command precedence when canonical fallback also collides", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      const warn = vi.fn<(message: string) => void>()

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands: [
          { name: "build", description: "external build", template: "external build" },
          { name: "make:build", description: "external make build", template: "external make build" },
        ],
        config: {
          command_name_prefix: {
            disable: true,
          },
        },
      })

      expect(names(commands)).not.toContain("build")
      expect(names(commands)).not.toContain("make:build")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("attempted canonical fallback"))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("keeping existing"))
    })
  })

  it("normalizes skill names from loadedSkills (with/without prefix)", async () => {
    await withTempDir(async (dir) => {
      const loadedSkills = [
        { name: "skill: greet", description: "Greet with prefix", template: "echo hello $ARGUMENTS" },
        { name: "skill:farewell", template: "echo goodbye $ARGUMENTS" },
        { name: "hello", description: "Simple name", template: "echo hi $ARGUMENTS" },
      ]

      const commands = await collect({ projectRoot: dir, loadedSkills })
      const byName = new Map(commands.map((command) => [command.name, command]))

      expect(byName.get("skill:greet")?.description).toBe("Greet with prefix")
      expect(byName.get("skill:farewell")?.description).toBe("farewell")
      expect(byName.get("skill:hello")?.description).toBe("Simple name")
    })
  })

  it("injects all three sources with conflict handling", async () => {
    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app\ntest: ## Run tests")
      await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }))

      const warn = vi.fn<(message: string) => void>()
      const existingCommands: CommandInfo[] = [
        { name: "skill:greet", description: "existing greet", template: "custom greet $ARGUMENTS" },
      ]

      const loadedSkills = [
        { name: "greet", description: "new greet", template: "echo hello $ARGUMENTS" },
        { name: "farewell", description: "Say goodbye", template: "echo goodbye $ARGUMENTS" },
      ]

      const commands = await collect({
        projectRoot: dir,
        logger: { warn },
        existingCommands,
        loadedSkills,
      })
      const byName = new Map(commands.map((command) => [command.name, command]))

      expect(byName.has("make:build")).toBe(true)
      expect(byName.has("make:test")).toBe(true)
      expect(byName.has("npm:start")).toBe(true)
      expect(byName.has("skill:greet")).toBe(false)
      expect(byName.get("skill:farewell")?.description).toBe("Say goodbye")

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("skill:greet"))
    })
  })
})

describe("injectCommandPrompt", () => {
  const command: CommandInfo = {
    name: "skill:greet",
    description: "Greet someone",
    template: "echo hello $ARGUMENTS",
  }

  it("replaces $ARGUMENTS with the command arguments", () => {
    expect(injectCommandPrompt(command, { text: "world" }).text).toBe("echo hello world")
  })

  it("replaces $ARGUMENTS with an empty string when no arguments are supplied", () => {
    expect(injectCommandPrompt(command, { text: "" }).text).toBe("echo hello")
  })

  it("replaces every $ARGUMENTS placeholder", () => {
    const repeated: CommandInfo = {
      name: "skill:repeat",
      description: "Repeat",
      template: "$ARGUMENTS -> $ARGUMENTS",
    }

    expect(injectCommandPrompt(repeated, { text: "echo" }).text).toBe("echo -> echo")
  })

  it("preserves the other prompt fields", () => {
    const files = [{ uri: "file:///project/a.ts" }]

    expect(injectCommandPrompt(command, { text: "world", files })).toEqual({
      text: "echo hello world",
      files,
    })
  })
})
