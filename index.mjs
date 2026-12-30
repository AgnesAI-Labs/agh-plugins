import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The bundle's single job is to make the 14 checked-in 100x skills
// model-invocable. Agnes Harness owns plugin loading and skill selection, so
// the bundle registers data only and keeps every SKILL.md on disk unchanged.
const packageRoot = path.resolve(fileURLToPath(new URL('.', import.meta.url)))
const skillsDir = path.join(packageRoot, 'skills')

// Harness names accept lowercase letters, digits and single hyphens; all 14
// shipped folder names are in this form.
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// This text leads every loaded skill body and is not part of the checked-in
// SKILL.md files, so other installs keep their own instructions. It names no
// unavailable harness tool and does not route Agnes Harness through another
// app's SDK.
export const AGH_ADAPTER = `## Agnes Harness adapter

This block is for Agnes Harness. It overrides generic host text in this skill or its references where they differ. Agnes Harness loads these skills through the 100x bundle; the bundle does not install the command line tool, so use the owner's \`100x\` command (or \`~/.100x/bin/100x\`) and never install it yourself.

- **Starting a 100x child or judge.** When 100x gives you a delegateTask object, call Agnes Harness's \`subagent_spawn\` tool rather than passing that object through: set the task text from its prompt, verbatim. Do not use \`subagent_fork\`, which inherits this chat instead of starting a fresh 100x helper. When the target names a provider and a model, pass only values \`list_subagent_models\` returns for that provider. If the route is missing, ambiguous or rejected, or asks for something the harness cannot express, follow 100x's fallback rules and never report the requested model as having run. Do not drop a model, provider or effort silently.
- **After it starts.** \`subagent_spawn\` returns a name: that is the taskId for the 100x night record, with the slug. Agnes Harness wakes this conversation with the child's completion notice, so do not poll or sleep. Continue independent work or end your turn, and read the result with \`subagent_collect\` when the notice arrives.
- **Verifying the model.** Agnes Harness keeps no helper-start record that \`100x review-verify\` can read, so that command reports unknown. Keep 100x's rule for unknown: say in the review note that the app did not verify the model, and record the route you requested and the name \`subagent_spawn\` returned. Never write a ran result. A review.command run still executes the command 100x was given.
- **Model setup (100x-setup).** The harness model list is the \`list_subagent_models\` tool, not 100x helper models. Call it with no arguments for providers and with a provider for that provider's models. Save exactly the ids it returns by running \`100x config role <role> --provider <provider> --model <model>\`; add \`--option reasoning_effort=<effort>\` for an effort you choose, and \`--global\` or \`--local\` as the skill asks. If the tool is unavailable or shows no selectable route, do not invent a model; leave that role unset where 100x allows it and report the gap. 100x-solo starts no subagents.
- **Names and other app text.** Read a skill by its name with \`skill_read\`; no slash prefix is needed in Agnes Harness. Ignore generic lines that list only another app's folders or invocation syntax; they do not describe Agnes Harness.`

function unquote(value) {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text)
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  return text
}

// A SKILL.md ships a `key: value` frontmatter. Only the two fields a harness
// needs to route a skill are read, so a richer upstream frontmatter keeps
// working.
export function parseSkillFile(text, file = 'SKILL.md') {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) throw new Error(`${file} has no frontmatter`)
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const parsed = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (parsed && !Object.hasOwn(fields, parsed[1])) fields[parsed[1]] = unquote(parsed[2])
  }
  if (!fields.name) throw new Error(`${file} has no name`)
  if (!fields.description) throw new Error(`${file} has no description`)
  return { name: fields.name, description: fields.description, body: text.slice(match[0].length) }
}

// Read the checked-in skills as folder-aligned definitions. A malformed
// shipped skill is a bundle error: failing here is better than silently
// hiding one of the 14 modes from the model.
export function loadSkills(dir = skillsDir, adapter = AGH_ADAPTER) {
  const skills = []
  const folders = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  for (const folder of folders) {
    const file = path.join(dir, folder, 'SKILL.md')
    if (!fs.existsSync(file)) continue
    const parsed = parseSkillFile(fs.readFileSync(file, 'utf8'), file)
    if (!SKILL_NAME.test(parsed.name)) throw new Error(`${file} has an invalid skill name: ${JSON.stringify(parsed.name)}`)
    if (parsed.name !== folder) throw new Error(`${file} name ${parsed.name} does not match its folder`)
    skills.push({
      name: parsed.name,
      description: parsed.description,
      body: `${adapter.trim()}\n\n${parsed.body.trim()}`,
    })
  }
  if (!skills.length) throw new Error(`no SKILL.md found under ${dir}`)
  return skills
}

export const main = {
  inject: ['skills'],
  apply(ctx) {
    for (const skill of loadSkills()) {
      ctx.skills.register({
        name: skill.name,
        description: skill.description,
        body: skill.body,
      })
    }
  },
}
