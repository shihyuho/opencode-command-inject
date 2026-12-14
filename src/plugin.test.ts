import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandInjectPlugin,
  createCommandInjectPlugin,
  type CommandInjectPluginDefinition,
  type CommandInjectPluginOptions,
} from "./plugin"
import { withTempDir, writeText } from "./test-utils/temp-dir"

vi.mock("./skills/discovery", () => ({
  discoverSkills: vi.fn(),
}))

vi.mock("./config", () => ({
  loadPluginConfig: vi.fn(),
}))

import { discoverSkills } from "./skills/discovery"
import { loadPluginConfig } from "./config"
import DefaultCommandInjectPlugin from "../index"

type PluginContext = Parameters<CommandInjectPluginDefinition["setup"]>[0]

interface AddedCommand {
  name: string
  description?: string
  execute: (input: {
    sessionID: string
    prompt: { text: string; files?: Array<{ uri: string }>; [key: string]: unknown }
    delivery: "steer" | "queue"
  }) => Promise<void>
}

interface ExistingCommand {
  name: string
  description?: string
}

function createPluginContext(
  directory: string,
  existing: ExistingCommand[] = []
): {
  context: PluginContext
  added: AddedCommand[]
  prompts: Array<Record<string, unknown>>
  list: ReturnType<typeof vi.fn>
  transform: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
} {
  const added: AddedCommand[] = []
  const prompts: Array<Record<string, unknown>> = []

  const list = vi.fn(async () => ({
    location: { directory },
    data: existing,
  }))

  const transform = vi.fn(
    async (callback: (editor: { add: (definition: AddedCommand) => void }) => void) => {
      callback({ add: (definition) => added.push(definition) })
      return { dispose: async () => {} }
    }
  )

  const prompt = vi.fn(async (input: Record<string, unknown>) => {
    prompts.push(input)
  })

  const context = {
    location: { directory },
    command: { list, transform },
    session: { prompt },
  }

  return {
    context: context as unknown as PluginContext,
    added,
    prompts,
    list,
    transform,
    prompt,
  }
}

async function setupPlugin(
  directory: string,
  options?: CommandInjectPluginOptions,
  existing: ExistingCommand[] = []
) {
  const fake = createPluginContext(directory, existing)
  const plugin = createCommandInjectPlugin(options)
  await plugin.setup(fake.context)
  return fake
}

afterEach(() => {
  vi.clearAllMocks()
})

beforeEach(() => {
  vi.mocked(loadPluginConfig).mockResolvedValue({})
  vi.mocked(discoverSkills).mockResolvedValue([])
})

describe("CommandInjectPlugin", () => {
  it("is a V2 plugin definition", () => {
    expect(CommandInjectPlugin.id).toBe("opencode-command-inject")
    expect(typeof CommandInjectPlugin.setup).toBe("function")
  })

  it("is the package default export", () => {
    expect(DefaultCommandInjectPlugin).toBe(CommandInjectPlugin)
  })
})

describe("CommandInjectPlugin discovery integration", () => {
  it("discovers skills and registers skill aliases by default", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Run review",
        template: "Use skill review",
        body: "Use skill review",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir)

      expect(discoverSkills).toHaveBeenCalledWith({
        projectRoot: dir,
        logger: expect.objectContaining({ warn: expect.any(Function) }),
      })

      const review = fake.added.find((command) => command.name === "skill:review")
      expect(review?.description).toBe("Run review")
    })
  })

  it("registers make and package commands when discovery finds no skills", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([])

    await withTempDir(async (dir) => {
      await writeText(join(dir, "Makefile"), "build: ## Build app")
      await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }))

      const fake = await setupPlugin(dir)
      const commandNames = fake.added.map((command) => command.name)

      expect(commandNames).toEqual(expect.arrayContaining(["make:build", "npm:start"]))
      expect(commandNames.filter((name) => name.startsWith("skill:"))).toEqual([])
    })
  })

  it("keeps manual loadedSkills in compatibility mode without discovery by default", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Discovered review",
        template: "discovered $ARGUMENTS",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, {
        loadedSkills: [{ name: "review", description: "Manual review", template: "manual $ARGUMENTS" }],
      })

      expect(discoverSkills).not.toHaveBeenCalled()
      const review = fake.added.find((command) => command.name === "skill:review")
      expect(review?.description).toBe("Manual review")
    })
  })

  it("lets manual loadedSkills opt into discovery and win duplicate conflicts", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Discovered review",
        template: "discovered $ARGUMENTS",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, {
        discoverSkills: true,
        loadedSkills: [{ name: "review", description: "Manual review", template: "manual $ARGUMENTS" }],
      })

      expect(discoverSkills).toHaveBeenCalled()
      const review = fake.added.find((command) => command.name === "skill:review")
      expect(review?.description).toBe("Manual review")
      expect(warnSpy).toHaveBeenCalledWith(
        "[command-inject] duplicate discovered skill 'review', keeping manually provided version"
      )
    })

    warnSpy.mockRestore()
  })

  it("lets compatibility mode opt out of discovery entirely", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Discovered review",
        template: "discovered $ARGUMENTS",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, {
        discoverSkills: false,
        loadedSkills: [{ name: "manual", description: "Manual only", template: "manual $ARGUMENTS" }],
      })
      const commandNames = fake.added.map((command) => command.name)

      expect(discoverSkills).not.toHaveBeenCalled()
      expect(commandNames).toContain("skill:manual")
      expect(commandNames).not.toContain("skill:review")
    })
  })

  it("still uses discovery when loadedSkills is an empty array", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Discovered review",
        template: "discovered $ARGUMENTS",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, { loadedSkills: [] })

      expect(discoverSkills).toHaveBeenCalled()
      expect(fake.added.map((command) => command.name)).toContain("skill:review")
    })
  })

  it("skips commands that already exist in OpenCode", async () => {
    vi.mocked(discoverSkills).mockResolvedValue([
      {
        name: "review",
        description: "Discovered review",
        template: "discovered $ARGUMENTS",
        sourcePath: "/tmp/review/SKILL.md",
      },
    ])
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, {}, [{ name: "skill:review", description: "existing" }])

      expect(fake.added).toEqual([])
      expect(fake.transform).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("skill:review"))
    })

    warnSpy.mockRestore()
  })

  it("executes registered commands with the command template and arguments", async () => {
    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir, {
        discoverSkills: false,
        loadedSkills: [{ name: "greet", description: "Greet", template: "echo hello $ARGUMENTS" }],
      })
      const greet = fake.added.find((command) => command.name === "skill:greet")
      expect(greet).toBeDefined()

      await greet?.execute({
        sessionID: "ses_test",
        prompt: { text: "world", files: [{ uri: "file:///project/a.ts" }] },
        delivery: "steer",
      })

      expect(fake.prompt).toHaveBeenCalledWith({
        sessionID: "ses_test",
        text: "echo hello world",
        files: [{ uri: "file:///project/a.ts" }],
        delivery: "steer",
      })
    })
  })

  it("registers no commands when all sources are disabled", async () => {
    vi.mocked(loadPluginConfig).mockResolvedValue({
      sources: {
        makefile: { disable: true },
        "npm-scripts": { disable: true },
        skill: { disable: true },
      },
    })

    await withTempDir(async (dir) => {
      const fake = await setupPlugin(dir)

      expect(fake.added).toEqual([])
      expect(fake.transform).not.toHaveBeenCalled()
    })
  })

  describe("config integration", () => {
    it("loads config and passes to sources", async () => {
      vi.mocked(loadPluginConfig).mockResolvedValue({
        sources: {
          makefile: { prompt: "make {name}" },
          "npm-scripts": {},
        },
      })

      await withTempDir(async (dir) => {
        await writeText(join(dir, "Makefile"), "build: ## Build app\ntest: ## Run tests")
        await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }))

        const fake = await setupPlugin(dir)

        expect(loadPluginConfig).toHaveBeenCalledWith(dir)
        expect(fake.added.map((command) => command.name)).toEqual(
          expect.arrayContaining(["make:build", "npm:start"])
        )
      })
    })

    it("skips disabled sources", async () => {
      vi.mocked(loadPluginConfig).mockResolvedValue({
        sources: {
          makefile: { disable: true },
          "npm-scripts": { disable: false },
        },
      })

      await withTempDir(async (dir) => {
        await writeText(join(dir, "Makefile"), "build: ## Build app")
        await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }))

        const fake = await setupPlugin(dir)
        const commandNames = fake.added.map((command) => command.name)

        expect(commandNames).not.toContain("make:build")
        expect(commandNames).toContain("npm:start")
      })
    })

    it("skips skill source when disabled in config", async () => {
      vi.mocked(loadPluginConfig).mockResolvedValue({
        sources: {
          skill: { disable: true },
        },
      })
      vi.mocked(discoverSkills).mockResolvedValue([
        {
          name: "review",
          description: "Run review",
          template: "Use skill review $ARGUMENTS",
          sourcePath: "/tmp/review/SKILL.md",
        },
      ])

      await withTempDir(async (dir) => {
        const fake = await setupPlugin(dir)

        expect(fake.added.map((command) => command.name)).not.toContain("skill:review")
      })
    })

    it("uses default disable when config is empty", async () => {
      vi.mocked(loadPluginConfig).mockResolvedValue({})

      await withTempDir(async (dir) => {
        await writeText(join(dir, "Makefile"), "build: ## Build app")
        await writeText(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node index.js" } }))

        const fake = await setupPlugin(dir)
        const commandNames = fake.added.map((command) => command.name)

        expect(commandNames).toEqual(expect.arrayContaining(["make:build", "npm:start"]))
      })
    })
  })
})
