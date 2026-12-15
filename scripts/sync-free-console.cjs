#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const names = ['index.html', 'model.js', 'console.js', 'console.css']
const sourceDir = path.resolve(__dirname, '../frontend/src/free-console')
const usage = 'Usage: node scripts/sync-free-console.cjs <mobile-repo-path> [--check]'

function sync(args) {
  const [target, flag] = args
  if (!target || target.startsWith('-') || args.length > 2 || (flag !== undefined && flag !== '--check')) {
    throw new Error(usage)
  }
  const check = flag === '--check'
  const mobile = fs.realpathSync(target)
  if (!fs.statSync(mobile).isDirectory()) throw new Error(`Not a directory: ${target}`)

  const assets = path.join(mobile, 'assets')
  const dest = path.join(assets, 'free_console')
  for (const dir of [assets, dest]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error(`Not a regular directory: ${dir}`)
  }

  const missing = names.filter(name => !fs.existsSync(path.join(sourceDir, name)))
  if (missing.length) throw new Error(`Missing PC sources in ${sourceDir}: ${missing.join(', ')}`)

  // Validate and read all inputs before changing any destination.
  const pending = names.flatMap(name => {
    const file = path.join(dest, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) throw new Error(`Not a regular file: ${file}`)
    const data = fs.readFileSync(path.join(sourceDir, name))
    if (stat && data.equals(fs.readFileSync(file))) return []
    if (!check && stat?.nlink > 1) throw new Error(`Refusing to overwrite hard-linked file: ${file}`)
    return [{ file, data, missing: !stat }]
  })

  if (check) {
    for (const item of pending) console.error(`${item.missing ? 'Missing' : 'Different'}: ${item.file}`)
    if (pending.length) process.exitCode = 1
    else console.log('Free console assets are byte-identical.')
  } else if (pending.length) {
    fs.mkdirSync(dest, { recursive: true })
    for (const { file, data } of pending) fs.writeFileSync(file, data)
    console.log(`Synced ${pending.length} free console asset(s).`)
  } else {
    console.log('Free console assets are already up to date.')
  }
}

try {
  sync(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
