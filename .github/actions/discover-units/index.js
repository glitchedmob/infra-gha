const { execFileSync } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const { dirname } = require('node:path')

function run(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

function paths(...args) {
  return run('git', ...args).split('\0').filter(Boolean)
}

const { BASE, SCOPE, TARGET } = process.env
if (!/^[a-f0-9]{40}$/.test(BASE)) throw Error('Expected a full base commit SHA')
run('git', 'merge-base', '--is-ancestor', BASE, 'HEAD')

const unitPattern = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/
const units = JSON.parse(run('terragrunt', 'find', '--as', 'plan', '--json', '--dependencies', '--reading'))
const byPath = new Map(units.map(unit => [unit.path, unit]))
const configs = paths('ls-files', '-z', '**/terragrunt.hcl', 'terragrunt.hcl').map(dirname)
if (!configs.length || configs.length !== units.length || configs.some(path => !unitPattern.test(path) || !byPath.has(path))) {
  throw Error('Discovery must cover every tracked Terragrunt unit')
}

const consumers = new Map(configs.map(path => [path, new Set()]))
for (const unit of units) {
  for (const dependency of unit.dependencies || []) {
    if (!consumers.has(dependency)) throw Error('Unresolved dependency in ' + unit.path)
    consumers.get(dependency).add(unit.path)
  }
}

const changes = paths('diff', '--name-only', '--no-renames', '-z', BASE, 'HEAD')
if (process.env.RECONCILE === 'true') {
  const touched = paths('log', '--first-parent', '--diff-merges=first-parent', '--format=', '--name-only', '--no-renames', '-z', BASE + '..HEAD')
  changes.push(...new Set(touched))
}
if (changes.some(file => file.endsWith('/terragrunt.hcl') && !byPath.has(dirname(file)))) {
  throw Error('A unit was removed or moved. Reconcile state ownership manually.')
}

const selected = new Set()
function select(path) {
  if (selected.has(path)) return
  selected.add(path)
  for (const consumer of consumers.get(path)) select(consumer)
}

function selectChanged(file) {
  if (/(^|\/)(ansible|k8s|kubernetes)\/|^\.github\/|\.md$|(^|\/)\.gitkeep$/.test(file)) return
  const readers = units.filter(unit => unit.reading?.includes(file))
  for (const reader of readers) select(reader.path)

  for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) {
    if (byPath.has(dir)) return select(dir)
  }

  // A deleted file is no longer in the head revision's Terragrunt reading list.
  if (!readers.length && file.includes('/shared/')) {
    const prefix = file.split('/shared/')[0] + '/'
    const siblings = configs.filter(path => path.startsWith(prefix))
    if (siblings.length) return siblings.forEach(select)
  }
  if (!readers.length) configs.forEach(select)
}

switch (SCOPE) {
  case 'all': configs.forEach(select); break
  case 'affected': changes.forEach(selectChanged); break
  case 'unit':
  case 'directory':
    for (const path of configs) {
      if (SCOPE === 'unit' ? path === TARGET : path.startsWith(TARGET + '/')) select(path)
    }
    if (!selected.size) throw Error('No matching Terragrunt units')
    break
  default: throw Error('Invalid scope')
}

const waves = [[], [], []]
const pending = new Set(selected)
for (const wave of waves) {
  for (const path of pending) {
    const dependencies = byPath.get(path).dependencies || []
    if (!dependencies.some(dep => pending.has(dep))) wave.push(path)
  }
  for (const path of wave) pending.delete(path)
}
if (pending.size) throw Error('Cyclic dependencies or more than three deployment waves')
for (const [name, paths] of Object.entries({ units: waves.flat(), first: waves[0], second: waves[1], third: waves[2] })) {
  appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + JSON.stringify(paths.sort()) + '\n')
}
console.log('Selected %d of %d units', selected.size, configs.length)
