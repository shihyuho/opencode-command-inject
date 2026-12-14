import { Plugin } from "@opencode/plugin"
import { collectInjectedCommands, injectCommandPrompt } from "./plugin/command-inject"
import type { CommandInfo, LoadedSkillCommandInput } from "./command-sources"
import { discoverSkills } from "./skills/discovery"
import { normalizeSkillName } from "./skills/normalize-skill-name"
import { loadPluginConfig } from "./config"

export interface CommandInjectPluginOptions {
  loadedSkills?: LoadedSkillCommandInput[]
  discoverSkills?: boolean
}

export type CommandInjectPluginDefinition = Plugin.Plugin

const PLUGIN_ID = "opencode-command-inject"

function mergeSkillInputs(
  manualSkills: LoadedSkillCommandInput[],
  discoveredSkills: LoadedSkillCommandInput[],
  logger: { warn: (msg: string) => void }
): LoadedSkillCommandInput[] {
  const merged: LoadedSkillCommandInput[] = []
  const seen = new Set<string>()

  for (const skill of manualSkills) {
    const normalized = normalizeSkillName(skill.name)
    seen.add(normalized)
    merged.push(skill)
  }

  for (const skill of discoveredSkills) {
    const normalized = normalizeSkillName(skill.name)
    if (seen.has(normalized)) {
      logger.warn(
        `[command-inject] duplicate discovered skill '${normalized}', keeping manually provided version`
      )
      continue
    }
    seen.add(normalized)
    merged.push(skill)
  }

  return merged
}

export function createCommandInjectPlugin(
  options: CommandInjectPluginOptions = {}
): CommandInjectPluginDefinition {
  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      const logger = { warn: (msg: string) => console.warn(msg) }
      const projectRoot = ctx.location.directory

      // Load config first to check if skill source is disabled
      const config = await loadPluginConfig(projectRoot)
      const skillDisabled = config.sources?.skill?.disable === true

      const hasManualSkills = (options.loadedSkills?.length ?? 0) > 0
      const shouldDiscover = options.discoverSkills ?? !hasManualSkills

      // Only discover skills if skill source is not disabled
      const discoveredSkills = shouldDiscover && !skillDisabled
        ? await discoverSkills({
            projectRoot,
            logger,
          })
        : []

      const loadedSkills = mergeSkillInputs(
        options.loadedSkills ?? [],
        discoveredSkills.map((skill) => ({
          name: skill.name,
          description: skill.description,
          template: skill.template,
          body: skill.body,
        })),
        logger
      )

      const existingCommands: CommandInfo[] = (await ctx.command.list()).data.map(
        (command) => ({
          name: command.name,
          description: command.description ?? "",
          template: "",
        })
      )

      const commands = await collectInjectedCommands({
        projectRoot,
        logger,
        existingCommands,
        loadedSkills,
        config,
      })

      if (commands.length === 0) {
        return
      }

      await ctx.command.transform((editor) => {
        for (const command of commands) {
          editor.add({
            name: command.name,
            description: command.description,
            execute: async ({ sessionID, prompt, delivery }) => {
              await ctx.session.prompt({
                ...injectCommandPrompt(command, prompt),
                sessionID,
                delivery,
              })
            },
          })
        }
      })
    },
  })
}

export const CommandInjectPlugin: CommandInjectPluginDefinition = createCommandInjectPlugin()
