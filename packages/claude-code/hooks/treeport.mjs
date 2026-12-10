import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

let input = ''

for await (const chunk of process.stdin) {
  input += chunk
}

if (!process.env.TREEPORT_TERMINAL_ID) {
  process.exit(0)
}

function writeOsc7577(body) {
  const token = process.env.OSC7577_TOKEN?.trim()

  if (!token) {
    return
  }

  const mac = crypto
    .createHash('sha256')
    .update(`${body}:${token}`)
    .digest('hex')

  try {
    const fd = fs.openSync('/dev/tty', 'w')

    try {
      fs.writeSync(fd, `\x1b]7577;${body}:mac=${mac}\x1b\\`)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // EXTERNAL: Claude Code hooks may execute without a controlling tty.
  }
}

if (process.argv[2] === 'context') {
  try {
    const payload = JSON.parse(input)

    const sessionId = payload?.session_id?.trim?.() ?? ''

    if (sessionId) {
      const encodedArgv = ['claude', '--resume', sessionId]
        .map((arg) => Buffer.from(arg, 'utf8').toString('base64'))
        .join(',')

      const cwdPath = payload?.cwd?.trim?.() ?? ''

      const cwd =
        cwdPath && path.isAbsolute(cwdPath)
          ? `:cwd=${Buffer.from(cwdPath, 'utf8').toString('base64')}`
          : ''

      writeOsc7577(
        `pid=${process.ppid}:time=${Math.floor(Date.now() / 1000)}:argv=${encodedArgv}${cwd}`
      )
    }
  } catch {
    // EXTERNAL: Hook stdin may be empty or non-JSON in some Claude Code invocations.
  }

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext:
          'You are running in a Treeport-managed terminal. Use the treeport skill for persistent terminals, shared browser tabs, projects, and separate trees. Run treeport context before Treeport operations to read the current tree, assigned task, and target instance. Only act on a tree task when the user asks. Do not stop the inherited Treeport daemon or delete this terminal.'
      }
    }) + '\n'
  )
} else if (process.argv[2] === 'end') {
  writeOsc7577(
    `pid=${process.ppid}:time=${Math.floor(Date.now() / 1000)}:clear=1`
  )
} else if (JSON.parse(input).tool_input?.run_in_background === true) {
  // EXTERNAL: Background shells are hidden from the user and die with this session.
  // Only add guidance; omitting permissionDecision keeps Claude Code's normal permission flow.
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext:
          'In Treeport, start long-running processes such as servers and watchers in a persistent Treeport terminal instead of a background shell: treeport terminal create --worktree . --name "<name>" -- <program> <arg> ... Observe it with treeport terminal capture or treeport terminal wait, and delete it once it is no longer needed. See the treeport skill.'
      }
    }) + '\n'
  )
}
