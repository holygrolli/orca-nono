import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = path.join(rootDir, 'orca-plugin.json')
const schemaPath = process.env.ORCA_PLUGIN_SCHEMA || '/tmp/orca-nono-e2e/orca-plugin.v2.schema.json'

const errors = []
const warnings = []

function fail(msg) {
  errors.push(msg)
}

function compareSemver(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

// Minimal JSON Schema validator covering the constructs used by orca-plugin.v2.schema.json
function resolveRef(schema, root) {
  if (!schema || !schema.$ref) return schema
  const parts = schema.$ref.replace(/^#\//, '').split('/')
  let cur = root
  for (const part of parts) {
    cur = cur?.[part]
  }
  return cur || schema
}

function validateAgainstSchema(value, rawSchema, root, loc = '$', minOrca = { version: '0.0.0', source: '' }) {
  const schema = resolveRef(rawSchema, root)
  if (!schema || typeof schema !== 'object') return

  if (schema['x-orca-since'] && compareSemver(schema['x-orca-since'], minOrca.version) > 0) {
    minOrca.version = schema['x-orca-since']
    minOrca.source = loc
  }

  if (schema.const !== undefined && value !== schema.const) {
    fail(`${loc}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
    return
  }

  if (schema.enum && !schema.enum.includes(value)) {
    fail(`${loc}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`)
    return
  }

  if (schema.anyOf) {
    const matched = schema.anyOf.some((sub) => {
      const prevLen = errors.length
      validateAgainstSchema(value, sub, root, loc, { version: '0.0.0', source: '' })
      const ok = errors.length === prevLen
      errors.length = prevLen
      return ok
    })
    if (!matched) {
      fail(`${loc}: value did not match any allowed schema variant`)
    }
    return
  }

  if (schema.type) {
    const actual = Array.isArray(value)
      ? 'array'
      : value === null
        ? 'null'
        : typeof value
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type]
    const typeOk = allowedTypes.some((t) =>
      t === 'integer' ? typeof value === 'number' && Number.isInteger(value) : actual === t
    )
    if (!typeOk) {
      fail(`${loc}: expected type ${allowedTypes.join('|')}, got ${actual}`)
      return
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail(`${loc}: string length ${value.length} < minLength ${schema.minLength}`)
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      fail(`${loc}: string length ${value.length} > maxLength ${schema.maxLength}`)
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      fail(`${loc}: string ${JSON.stringify(value)} does not match pattern /${schema.pattern}/`)
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail(`${loc}: array length ${value.length} < minItems ${schema.minItems}`)
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail(`${loc}: array length ${value.length} > maxItems ${schema.maxItems}`)
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateAgainstSchema(value[i], schema.items, root, `${loc}[${i}]`, minOrca)
      }
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.required) {
      for (const req of schema.required) {
        if (!(req in value)) {
          fail(`${loc}: missing required field '${req}'`)
        }
      }
    }
    if (schema.properties) {
      for (const [k, v] of Object.entries(value)) {
        if (!(k in schema.properties)) {
          if (schema.additionalProperties === false) {
            fail(`${loc}.${k}: unknown property (not allowed in manifest v2)`)
          }
          continue
        }
        validateAgainstSchema(v, schema.properties[k], root, `${loc}.${k}`, minOrca)
      }
    }
  }
}

if (!fs.existsSync(manifestPath)) {
  console.error(`Manifest not found: ${manifestPath}`)
  process.exit(1)
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

// Core catalog & safety rules.
if (manifest.manifestVersion !== 2) {
  fail('manifestVersion must be 2')
}
if (typeof manifest.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.id)) {
  fail(`id '${manifest.id}' must be kebab-case`)
}
if (typeof manifest.id === 'string' && manifest.id.startsWith('orca-')) {
  fail(`id '${manifest.id}' cannot start with reserved prefix 'orca-'`)
}
if ('publisher' in manifest) {
  fail('publisher is deprecated and should be omitted for manifest v2 catalog plugins')
}
if (!fs.existsSync(path.join(rootDir, 'LICENSE'))) {
  fail('LICENSE file missing at repository root')
}

// Verify referenced entry files exist.
if (manifest.main) {
  const mainFile = path.join(rootDir, manifest.main)
  if (!fs.existsSync(mainFile)) {
    fail(`main entry not found: ${manifest.main}`)
  }
}
for (const panel of manifest.contributes?.panels || []) {
  const entryFile = path.join(rootDir, panel.entry)
  if (!fs.existsSync(entryFile)) {
    fail(`panel '${panel.id}' entry not found: ${panel.entry}`)
  }
}

// Check statusBar item command references and command uniqueness.
const commandIds = new Set()
for (const cmd of manifest.contributes?.commands || []) {
  if (commandIds.has(cmd.id)) {
    fail(`duplicate command id: ${cmd.id}`)
  }
  commandIds.add(cmd.id)
}
for (const item of manifest.contributes?.statusBarItems || []) {
  if (item.command && !commandIds.has(item.command)) {
    fail(`statusBarItem '${item.id}' references unknown command '${item.command}'`)
  }
}

// Validate against official Orca v2 JSON Schema if available.
const minOrca = { version: '1.4.245', source: 'manifestVersion' }
if (fs.existsSync(schemaPath)) {
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))
  validateAgainstSchema(manifest, schema, schema, '$', minOrca)
} else {
  warnings.push(`Schema file not found at ${schemaPath}; skipped full JSON Schema check`)
}

// Check engines.orca version gate.
const engineReq = manifest.engines?.orca || ''
const match = /^>=(\d+\.\d+\.\d+)$/.exec(engineReq)
if (!match) {
  fail(`engines.orca '${engineReq}' must be >=x.y.z`)
} else if (compareSemver(match[1], minOrca.version) < 0) {
  fail(`engines.orca '${engineReq}' is older than required '>==${minOrca.version}' (from ${minOrca.source})`)
}

// Check shim file exists and is executable on POSIX.
const shimPath = path.join(rootDir, 'bin', 'orca-nono-pi')
if (!fs.existsSync(shimPath)) {
  fail('bin/orca-nono-pi not found')
} else if (process.platform !== 'win32') {
  try {
    fs.accessSync(shimPath, fs.constants.X_OK)
  } catch {
    fail('bin/orca-nono-pi is not executable')
  }
}

for (const w of warnings) {
  console.warn(`WARN: ${w}`)
}

if (errors.length > 0) {
  console.error(`Manifest validation FAILED (${errors.length} error(s)):`)
  for (const e of errors) {
    console.error(`  - ${e}`)
  }
  process.exit(1)
}

console.log(
  `Manifest OK: ${manifest.id}@${manifest.version} (v${manifest.manifestVersion}, execution=${manifest.execution}, engines.orca=${manifest.engines.orca}, minRequired>=${minOrca.version})`
)
