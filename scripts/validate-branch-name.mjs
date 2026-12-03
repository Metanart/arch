#!/usr/bin/env node
// Validates the current git branch name against Conventional Branch v1.1.0
// https://conventionalbranch.org/
//
// Usage: node scripts/validate-branch-name.mjs [branch-name]
// Without an argument, the current branch is used. Detached HEAD is skipped.

import { execSync } from 'node:child_process'
import console from 'node:console'
import process from 'node:process'

const TRUNK_BRANCHES = ['main', 'master', 'develop']

const TYPES = [
  'feature',
  'feat',
  'bugfix',
  'fix',
  'hotfix',
  'release',
  'chore',
  'ai',
  'copilot',
  'cursor',
  'claude',
  'codex'
]

const SEGMENT = '[a-z0-9]+(?:\\.[a-z0-9]+)*'
const BRANCH_REGEX = new RegExp(
  `^(?:${TRUNK_BRANCHES.join('|')}|(?:${TYPES.join('|')})/${SEGMENT}(?:-${SEGMENT})*)$`
)

function getCurrentBranch() {
  try {
    return execSync('git symbolic-ref --short -q HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return '' // detached HEAD (rebase, bisect, CI checkout)
  }
}

const branch = process.argv[2] ?? getCurrentBranch()

if (!branch) {
  process.exit(0)
}

if (!BRANCH_REGEX.test(branch)) {
  console.error(`
✖ Invalid branch name: "${branch}"

Branch names must follow Conventional Branch (https://conventionalbranch.org/):

  <type>/<description>

  type:        ${TYPES.join(', ')}
  description: lowercase a-z, 0-9, words separated by "-", dots only inside versions
               no leading, trailing or consecutive "-" / "."

  Trunk branches without a prefix: ${TRUNK_BRANCHES.join(', ')}

Examples:
  feature/add-login-page
  fix/issue-123-header-bug
  release/v1.2.0
  chore/upgrade-node-v20.11

Rename the current branch with:
  git branch -m <type>/<description>
`)
  process.exit(1)
}
