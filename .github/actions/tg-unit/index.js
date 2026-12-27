const { spawnSync } = require('node:child_process')
const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const { UNIT, COMMAND, VARIABLES, IDENTITY, RECIPIENT, RUNNER_TEMP } = process.env
const work = mkdtempSync(join(RUNNER_TEMP, 'tg-'))
const plan = join(work, 'tfplan')
const encrypted = join(RUNNER_TEMP, 'encrypted')
const env = { ...process.env }
delete env.IDENTITY
delete env.VARIABLES

function tofu(...args) {
  return run('terragrunt', ['run', '--working-dir', UNIT, '--tf-forward-stdout', '--no-auto-init', '--', ...args])
}

let operation = 'preflight'

function run(tool, args, input) {
  operation = tool === 'terragrunt' && args.includes('--') ? args[args.indexOf('--') + 1] : tool
  const result = spawnSync(tool, args, { env, input, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 })
  if (result.status !== 0 && !(args.includes('-detailed-exitcode') && result.status === 2)) {
    throw Error(tool + ' failed')
  }
  return result
}

function savePlan() {
  operation = 'recipient validation'
  if (!/^age1[a-z0-9]+$/.test(RECIPIENT)) throw Error('Missing age recipient')
  const result = tofu('plan', '-lock-timeout=5m', '-input=false', '-detailed-exitcode', '-out=' + plan)
  const data = JSON.parse(tofu('show', '-json', plan).stdout)
  const counts = { create: 0, update: 0, replace: 0, destroy: 0 }
  for (const change of data.resource_changes || []) {
    const actions = change.change.actions
    if (actions.includes('forget')) throw Error('State removal requires manual reconciliation')
    if (actions.includes('delete')) {
      if (actions.includes('create')) counts.replace++
      else counts.destroy++
    } else if (actions.includes('create')) counts.create++
    else if (actions.includes('update')) counts.update++
  }

  mkdirSync(encrypted)
  writeFileSync(plan + '.txt', tofu('show', '-no-color', plan).stdout)
  for (const file of ['tfplan', 'tfplan.txt']) {
    run('age', ['-r', RECIPIENT, '-o', join(encrypted, file + '.age'), join(work, file)])
  }
  const changes = result.status === 2
  const destructive = counts.destroy + counts.replace > 0
  const summary = { unit: UNIT, changes, ...counts }
  writeFileSync(join(RUNNER_TEMP, 'summary.json'), JSON.stringify(summary))
  appendFileSync(process.env.GITHUB_OUTPUT, 'changes=' + changes + '\ndestructive=' + destructive + '\n')
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### ' + UNIT + '\n\n' +
    Object.entries(counts).map(([key, value]) => key + ': ' + value).join(', ') + '\n')
}

function applyPlan() {
  operation = 'identity validation'
  if (!IDENTITY) throw Error('Missing age identity')
  run('age', ['-d', '-i', '-', '-o', plan, join(encrypted, 'tfplan.age')], IDENTITY + '\n')
  tofu('apply', '-lock-timeout=5m', '-input=false', plan)
}

try {
  if (!['plan', 'apply'].includes(COMMAND)) throw Error('Invalid command')
  for (const [key, value] of Object.entries(JSON.parse(VARIABLES))) {
    if (!/^TF_VAR_[A-Za-z0-9_]+$/.test(key) || typeof value !== 'string') throw Error('Invalid input')
    env[key] = value
  }
  const commands = process.env.REQUIRE_APPLY === 'true' ? ['plan', 'apply'] : [COMMAND]
  for (const command of commands) {
    const queue = JSON.parse(run('terragrunt', ['find', '--as', command, '--json', '--filter', './' + UNIT]).stdout)
    if (queue.length !== 1 || queue[0].path !== UNIT) throw Error('Unit excluded or missing')
  }
  tofu('init', '-input=false', '-lockfile=readonly')
  if (COMMAND === 'plan') savePlan()
  else applyPlan()
} catch {
  console.error('::error::Unit execution failed during %s. Raw output is private.', operation)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
