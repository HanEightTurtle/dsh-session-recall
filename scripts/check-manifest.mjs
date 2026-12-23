// Repository check: package boundaries, exports, bundle patch, locale metadata,
// icon, tracked documentation and JS/MJS syntax. Run by `npm run check`; it
// never imports the plugin or touches DSH profile state.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const at = name => join(root, name)
const fail = message => { throw new Error(message) }
const insidePackage = value => typeof value === 'string' && value.length > 0
  && !value.startsWith('/') && !value.split(/[\\/]/).includes('..')
const expand = (pattern) => {
  if (!pattern.includes('*')) return existsSync(at(pattern)) ? [pattern] : []
  const dir = dirname(pattern)
  const base = pattern.slice(pattern.lastIndexOf('/') + 1)
  if (!existsSync(at(dir))) return []
  const matcher = new RegExp('^' + base.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  return readdirSync(at(dir)).filter(name => matcher.test(name)).map(name => dir === '.' ? name : `${dir}/${name}`)
}
const mustExist = (pattern, label) => {
  if (expand(pattern).length === 0) fail(`${label} has no match for ${pattern}`)
}

const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'))
if (pkg.name !== 'dsh-session-recall') fail('package name must be dsh-session-recall')
if (pkg.private !== true) fail('this GitHub-distributed plugin must keep package.json private: true')
if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
  fail('package version must be semver')
}
if (pkg.type !== 'module') fail('package type must be module')
if (pkg.main !== 'index.js') fail('main must be index.js')
if (pkg.license !== 'MIT') fail('license must be MIT')
if (typeof pkg.description !== 'string' || pkg.description.trim() === '') fail('description is missing')
if (pkg.repository?.url !== `git+https://github.com/HanEightTurtle/${pkg.name}.git`) {
  fail('repository URL does not point at this package')
}
if (pkg.homepage !== `https://github.com/HanEightTurtle/${pkg.name}#readme`) fail('homepage does not match the repository')
if (pkg.bugs !== `https://github.com/HanEightTurtle/${pkg.name}/issues`) fail('bugs URL does not match the repository')
if (typeof pkg.engines?.node !== 'string') fail('engines.node is missing')
if (pkg.engines?.dsh !== '>=0.3.0-rc.3 <0.4.0-0') fail('engines.dsh must cover DSH 0.3')
if (Object.keys(pkg.dependencies || {}).length > 0) fail('runtime dependencies are not allowed')
if (!pkg.dsh?.bundle?.patch) fail('dsh.bundle.patch is missing')
if (pkg.dsh?.client !== undefined) fail('this host-only plugin must not declare dsh.client')
if (existsSync(at('client.js'))) fail('this host-only plugin must not ship client.js')

const exportsMap = pkg.exports || {}
if (typeof exportsMap !== 'object' || Array.isArray(exportsMap) || Object.keys(exportsMap).length === 0) {
  fail('package exports must declare at least one subpath')
}
for (const required of ['./locale/*.json', './icon']) {
  if (typeof exportsMap[required] !== 'string') fail(`package exports must declare ${required}`)
}
for (const [key, target] of Object.entries(exportsMap)) {
  if (!insidePackage(target)) fail(`invalid export target for ${key}`)
  mustExist(target, `exports[${key}]`)
}

const dsh = pkg.dsh || {}
if (!insidePackage(dsh.bundle.patch)) fail('dsh.bundle.patch must stay inside the package')
mustExist(dsh.bundle.patch, 'dsh.bundle.patch')
const patchText = readFileSync(at(dsh.bundle.patch), 'utf8')
const rows = []
let current = null
for (const rawLine of patchText.split(/\r?\n/)) {
  const line = rawLine.replace(/\s+#.*$/, '')
  const idMatch = /^\s*-\s+id:\s*(.+?)\s*$/.exec(line)
  if (idMatch) {
    current = { id: idMatch[1].replace(/^['"]|['"]$/g, ''), name: null }
    rows.push(current)
    continue
  }
  const nameMatch = /^\s+name:\s*(.+?)\s*$/.exec(line)
  if (nameMatch && current && current.name === null) {
    current.name = nameMatch[1].replace(/^['"]|['"]$/g, '')
  }
}
if (rows.length !== 1) fail(`bundle patch must mount exactly one row, found ${rows.length}`)
if (rows[0].id !== 'session-recall') fail('bundle patch must mount id session-recall')
if (rows[0].name !== pkg.name) fail(`bundle patch row name must be ${pkg.name}`)

for (const locale of ['en', 'zh']) {
  const file = `locale/${locale}.json`
  mustExist(file, 'manifest locale')
  const document = JSON.parse(readFileSync(at(file), 'utf8'))
  if (typeof document.meta?.title !== 'string' || document.meta.title.length === 0) fail(`${file} has no meta.title`)
  if (typeof document.meta?.description !== 'string' || document.meta.description.length === 0) {
    fail(`${file} has no meta.description`)
  }
}

const icon = pkg.icon || exportsMap['./icon']
if (typeof icon !== 'string') fail('package has no icon')
if (!insidePackage(icon)) fail('package icon must stay inside the package')
mustExist(icon, 'icon')
const iconText = readFileSync(at(icon), 'utf8').trim()
if (iconText.length === 0) fail(`${icon} is empty`)
if (icon.endsWith('.svg') && !iconText.startsWith('<svg') && !iconText.startsWith('<?xml')) fail(`${icon} is not SVG`)
if (statSync(at(icon)).size > 256 * 1024) fail(`${icon} exceeds 256 KiB`)

for (const entry of [
  'index.js',
  'cordis.patch.yml',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'docs/README.md',
  'docs/project.md',
  'docs/architecture.md',
  'README.md',
  'LICENSE',
]) {
  mustExist(entry, 'repository file')
}

const runtimeFiles = ['index.js', ...expand('lib/*.js')]
for (const file of runtimeFiles) {
  const text = readFileSync(at(file), 'utf8')
  if (/from\s+['"]@deepseek-ai\/|import\s+['"]@deepseek-ai\/|require\s*\(\s*['"]@deepseek-ai\//.test(text)) {
    fail(`${file} imports a host package directly; use ctx services only`)
  }
}

const jsFiles = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) jsFiles.push(full)
  }
}
walk(root)
for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
}
console.log(`dsh-session-recall ${pkg.version}: repository check ok (${jsFiles.length} files)`)
