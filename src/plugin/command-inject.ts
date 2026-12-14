import {
  SkillCommandSource,
  aggregateCommandSources,
  MakefileCommandSource,
  NpmScriptsCommandSource,
  type CommandInfo,
  type CommandSource,
  type Logger,
  type LoadedSkillCommandInput,
} from "../command-sources"
import type { CommandInjectConfig } from "../config"
import { injectCommandArguments } from "../command-sources/template"

export interface CommandInjectOptions {
  projectRoot: string
  logger: Logger
  existingCommands: CommandInfo[]
  loadedSkills?: LoadedSkillCommandInput[]
  config?: CommandInjectConfig
}

function resolveDynamicCommandCollisions(
  commands: readonly CommandInfo[],
  reservedNames: ReadonlySet<string>,
  logger: Logger
): CommandInfo[] {
  const groups = new Map<string, CommandInfo[]>()
  for (const command of commands) {
    const group = groups.get(command.name)
    if (group) {
      group.push(command)
      continue
    }
    groups.set(command.name, [command])
  }

  const resolved: CommandInfo[] = []
  const takenNames = new Set(reservedNames)
  const processedNames = new Set<string>()

  for (const command of commands) {
    if (processedNames.has(command.name)) {
      continue
    }
    processedNames.add(command.name)

    const group = groups.get(command.name) ?? [command]
    const collidesWithReserved = reservedNames.has(command.name)
    const hasCustomizedCommand = group.some((item) => item.usedCustomizedName === true)
    const fallbackNames = group.map((item) => item.canonicalName ?? item.name)
    const fallbackNamesAreUnique = new Set(fallbackNames).size === fallbackNames.length
    const fallbackNamesAvailable = fallbackNames.every((name) => !takenNames.has(name))

    if (collidesWithReserved && hasCustomizedCommand && fallbackNamesAreUnique && fallbackNamesAvailable) {
      const fallbackCommands = group.map((item, index) => ({
        ...item,
        name: fallbackNames[index]!,
      }))

      for (const fallbackCommand of fallbackCommands) {
        takenNames.add(fallbackCommand.name)
        resolved.push(fallbackCommand)
      }

      logger.warn(
        `[command-inject] customized command name collision on '${command.name}' with existing command; falling back to canonical names: ${fallbackCommands
          .map((fallbackCommand) => `${fallbackCommand.sourceId ?? "dynamic"} -> ${fallbackCommand.name}`)
          .join(", ")}`
      )
      continue
    }

    if (collidesWithReserved) {
      if (hasCustomizedCommand) {
        logger.warn(
          `[command-inject] customized command name collision on '${command.name}' with existing command; attempted canonical fallback but names still collide, keeping existing`
        )
      } else {
        logger.warn(
          `[command-inject] duplicate command '${command.name}' from dynamic sources, keeping existing`
        )
      }
      continue
    }

    for (const item of group) {
      if (takenNames.has(item.name)) {
        logger.warn(`[command-inject] duplicate command '${item.name}' from dynamic sources, keeping existing`)
        continue
      }

      takenNames.add(item.name)
      resolved.push(item)
    }
  }

  return resolved
}

function createDynamicSources(options: CommandInjectOptions): CommandSource[] {
  const dynamicSources: CommandSource[] = []

  if (!options.config?.sources?.makefile?.disable) {
    dynamicSources.push(
      new MakefileCommandSource(
        options.config?.sources?.makefile,
        options.config?.command_name_prefix
      )
    )
  }

  if (!options.config?.sources?.["npm-scripts"]?.disable) {
    dynamicSources.push(
      new NpmScriptsCommandSource(
        options.config?.sources?.["npm-scripts"],
        options.config?.command_name_prefix
      )
    )
  }

  if (
    !options.config?.sources?.skill?.disable &&
    options.loadedSkills &&
    options.loadedSkills.length > 0
  ) {
    dynamicSources.push(
      new SkillCommandSource(
        options.loadedSkills,
        options.config?.sources?.skill,
        options.config?.command_name_prefix
      )
    )
  }

  return dynamicSources
}

/**
 * Loads every enabled source and returns only the commands that do not collide
 * with commands already registered in OpenCode.
 */
export async function collectInjectedCommands(
  options: CommandInjectOptions
): Promise<CommandInfo[]> {
  const dynamicCommands = await aggregateCommandSources(createDynamicSources(options), {
    rootDir: options.projectRoot,
    logger: options.logger,
  })

  return resolveDynamicCommandCollisions(
    dynamicCommands,
    new Set(options.existingCommands.map((command) => command.name)),
    options.logger
  )
}

/**
 * Replaces `$ARGUMENTS` in the command template with the text supplied after
 * the command name.
 */
export function injectCommandPrompt<P extends { text: string }>(
  command: CommandInfo,
  prompt: P
): P {
  return {
    ...prompt,
    text: injectCommandArguments(command.template, prompt.text),
  }
}
