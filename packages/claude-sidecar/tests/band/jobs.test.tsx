import { expect, test, mock } from 'claude-code/testing'

const TOOL = 'mcp__claude-sidecar__sidecar'
const DIR = '/fake-home/.cache/claude-sidecar/jobs/sc-pane-1'

// An in-memory state directory; scripts/sidecar-job is a recorded process.run.
function setup(on, faults: { quiet?: boolean; read?: (path: string) => boolean; submit?: (text: string) => string | undefined; write?: (path: string) => boolean; strays?: string } = {}) {
  const files: Record<string, string> = {}
  const runs: string[][] = []
  const submitted: string[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
	on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/fake-home' : e.name === 'HERDR_PANE_ID' ? 'PANE:1' : e.name === 'SIDECAR_QUIET_QUEUED' && faults.quiet ? '1' : undefined }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__claude-sidecar__${e.name}` } }))
  on('fs.list', (_, e) => ({
    value: Object.keys(files)
      .filter(path => path.startsWith(`${e.path}/`))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file', size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.read', (_, e) => (e.path in files && !faults.read?.(e.path) ? { value: files[e.path] } : { deny: 'missing' }))
  on('fs.write', (_, e) => {
    if (faults.write?.(e.path)) return { deny: 'full' }
    files[e.path] = e.text
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    const stdout = e.argv[1]?.endsWith('scripts/sidecar-strays') ? (faults.strays ?? '') : 'status: idle\n'
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('prompt.submit', (_, e) => {
    const drop = faults.submit?.(e.text)
    if (drop !== undefined) return { text: e.text, drop }
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: 'ran' }))
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 12, 9, 0, 0) })
  const job = () => Object.keys(files).find(path => /\.json$/.test(path))!.slice(DIR.length + 1, -'.json'.length)
  const finish = (code: number, out: string) => {
    const id = job()
    files[`${DIR}/${id}.out`] = out
    files[`${DIR}/${id}.err`] = 'sidecar: x still working (1m0s)\nsidecar: blocked on a question\n'
    files[`${DIR}/${id}.done`] = `{"code":${code},"finished":1}`
    return id
  }
  return { files, runs, submitted, clock, finish }
}

test('a request starts a detached job whose result arrives as a prompt once idle', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const started = await $.tool.call({ tool: TOOL, args: ['--slot', '2', 'ask', 'Fix it'], cwd: '/repo' })
  expect(started.result).toMatch(/^Started job 20261112090000-2-ask-[0-9a-f]{8}; its result arrives as a message/)
  const run = s.runs.at(-1)!
  expect(run[1]).toMatch(/scripts\/sidecar-job$/)
  expect(run.slice(2)).toEqual([DIR, expect.stringMatching(/-2-ask-/), '--slot', '2', 'ask', 'Fix it'])
  const id = s.finish(3, 'NEEDS_ANSWER: Keep the old API?\n')
  expect(s.submitted).toEqual([])
  await s.clock.advance(3000)
  expect(s.submitted.length).toBe(1)
  expect(s.submitted[0]).toMatch(`Sidecar job ${id} exited 3: the sidecar asks a question`)
  expect(s.submitted[0]).toMatch(/NEEDS_ANSWER: Keep the old API\?/)
  expect(s.submitted[0]).toMatch(/blocked on a question/)
  expect(s.submitted[0]).not.toMatch(/still working/)
  expect(`${DIR}/${id}.delivered` in s.files).toBe(true)
  await s.clock.advance(30000)
  expect(s.submitted.length).toBe(1)
})

const receipt = "steered: queued for the sidecar's next tool round\n"

for (const [enabled, requested] of [[false, true], [true, false], [true, true]]) {
	test(`queued steer: session trial ${enabled}, explicit quiet request ${requested}`, async ($, on) => {
		const s = setup(on, { quiet: enabled })
		await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
		await $.tool.call({ tool: TOOL, args: ['--slot', '2', 'steer', 'redirect'], quietQueued: requested })
		const id = s.finish(0, receipt)
		s.files[`${DIR}/${id}.err`] = ''
		await s.clock.advance(3000)
		if (enabled && requested) {
			expect(s.submitted).toEqual([])
			expect(s.files[`${DIR}/${id}.delivered`]).toMatch(/steer queued/)
			expect((await $.tool.call({ tool: 'Read', file_path: 'x' })).context).toBe(undefined)
		} else {
			expect(s.submitted.length).toBe(1)
			expect(s.submitted[0]).toMatch(/receipt only/)
		}
	})
}

test('quiet steer mid-turn leaves the original job report and messages for the next tool result', async ($, on) => {
	const s = setup(on, { quiet: true })
	await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
	await $.turn.start({ text: 'go', turnId: 't1' })
	await $.tool.call({ tool: TOOL, args: ['steer', 'redirect'], quietQueued: true })
	const id = s.finish(0, receipt)
	s.files[`${DIR}/${id}.err`] = ''
	const original = `${DIR}/20261112085900-1-ask-1234abcd`
	s.files[`${original}.json`] = JSON.stringify({ argv: ['ask', 'work'], started: 1 })
	s.files[`${original}.out`] = 'original report'
	s.files[`${original}.err`] = ''
	s.files[`${original}.done`] = '{"code":0,"finished":2}'
	s.files[`${DIR}/message-0000000001-1234abcd.txt`] = 'Please check the commit'
	await s.clock.advance(3000)
	const next = await $.tool.call({ tool: 'Read', file_path: 'x' })
	expect(next.context?.length).toBe(2)
	expect(next.context?.[0]).toMatch(/Please check the commit/)
	expect(next.context?.[1]).toMatch(/original report/)
	await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: false, reason: 'completed' })
	expect(s.submitted).toEqual([])
})

test('quiet mode keeps failures, reports, questions, extra streams, unknowns and action-bearing receipts', async ($, on) => {
	const s = setup(on, { quiet: true, read: path => path.endsWith('00000006.err') })
	const cases = [
		[1, receipt, 'failed'], [3, 'NEEDS_ANSWER: Which?', ''], [0, '# Sidecar report (path)\nDone', ''],
		[0, receipt + 'Run checks now', ''], [0, receipt, 'call a tool'], [0, '', ''], [0, receipt, 'unreadable'],
		[0, receipt, ''], [0, receipt, ''], [0, receipt, 'sidecar: x still working (1m0s)'],
	]
	for (const [i, [code, out, err]] of cases.entries()) {
		const path = `${DIR}/20261112085900-3-steer-${String(i).padStart(8, '0')}`
		s.files[`${path}.json`] = JSON.stringify({ argv: [i === 7 ? 'ask' : 'steer', 'x'], started: 1, quietQueued: i === 8 ? undefined : true })
		s.files[`${path}.out`] = out
		s.files[`${path}.err`] = err
		s.files[`${path}.done`] = JSON.stringify({ code, finished: 2 })
	}
	await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
	expect(s.submitted.length).toBe(cases.length)
	for (const text of ['Which?', '# Sidecar report', 'Run checks now', 'call a tool', 'stderr unavailable'])
		expect(s.submitted.join('\n')).toMatch(text)
})

test('a delivered report with failed checks is announced as validation failure', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, args: ['--role', 'implementer', 'ask', '--accept', 'false', 'Fix it'] })
  s.finish(6, '## Launcher checks: FAIL\n\n- Acceptance `false`: **FAIL, exit 1**\n')
  await s.clock.advance(3000)
  expect(s.submitted[0]).toMatch(/exited 6: report delivered but launcher checks failed[\s\S]*## Launcher checks: FAIL/)
})

test('a job that finishes mid-turn rides on the next main-thread tool result', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: TOOL, args: ['diff', 'main'] })
  s.finish(0, 'report body\n')
  await s.clock.advance(3000)
  expect(s.submitted).toEqual([])
  const subagent = await $.tool.call({ tool: 'Read', file_path: 'a', agentId: 'a1' })
  expect(subagent.context).toBe(undefined)
  const main = await $.tool.call({ tool: 'Read', file_path: 'a' })
  expect(main.context?.[0]).toMatch(/exited 0: report delivered[\s\S]*report body/)
  const next = await $.tool.call({ tool: 'Read', file_path: 'b' })
  expect(next.context).toBe(undefined)
  expect(s.submitted).toEqual([])
})

test('a job held at turn end is submitted then', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: TOOL, args: ['plan', 'p.md'] })
  s.finish(2, '')
  await s.clock.advance(3000)
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: false, reason: 'completed' })
  expect(s.submitted.length).toBe(1)
  expect(s.submitted[0]).toMatch(/exited 2: no report submitted; check stderr for the reason before retrying/)
})

test('a finished job left by an earlier plugin copy is delivered at session start', async ($, on) => {
  const s = setup(on)
  s.files[`${DIR}/20261112085900-3-ask-abcdef12.json`] = '{"argv":["--slot","3","ask","x"],"started":1}'
  s.files[`${DIR}/20261112085900-3-ask-abcdef12.out`] = 'late report\n'
  s.files[`${DIR}/20261112085900-3-ask-abcdef12.done`] = '{"code":0,"finished":2}'
  s.files[`${DIR}/20261112085800-4-ask-abcdef13.json`] = '{"argv":["--slot","4","ask","y"],"started":1}'
  s.files[`${DIR}/20261112085800-4-ask-abcdef13.done`] = '{"code":0,"finished":2}'
  s.files[`${DIR}/20261112085800-4-ask-abcdef13.delivered`] = '1'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(s.submitted.length).toBe(1)
  expect(s.submitted[0]).toMatch(/-3-ask-abcdef12 exited 0[\s\S]*late report/)
})

test('a job whose worker stopped beating is reported lost with its partial output', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, args: ['ask', 'x'] })
  const id = Object.keys(s.files).find(path => path.endsWith('.json'))!.slice(DIR.length + 1, -'.json'.length)
  s.files[`${DIR}/${id}.out`] = 'partial output\n'
  await s.clock.advance(90000)
  expect(s.submitted).toEqual([])
  await s.clock.advance(6000)
  expect(s.submitted.length).toBe(1)
  expect(s.submitted[0]).toMatch(/exited -1: the job runner died[\s\S]*partial output/)
})

test('a job from a worker without heartbeats is waited for, not reported lost', async ($, on) => {
  const s = setup(on)
  s.files[`${DIR}/20261112085900-3-ask-abcdef12.json`] = '{"argv":["--slot","3","ask","x"],"started":1}'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await s.clock.advance(300000)
  expect(s.submitted).toEqual([])
  s.files[`${DIR}/20261112085900-3-ask-abcdef12.done`] = '{"code":0,"finished":2}'
  await s.clock.advance(3000)
  expect(s.submitted[0]).toMatch(/exited 0: report delivered/)
})

test('quick commands answer inline; hook entries are refused', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const status = await $.tool.call({ tool: TOOL, args: ['--slot', '2', 'status'] })
  expect(status.result).toMatch(/status: idle\nexit 0/)
  expect(s.runs.at(-1)!.slice(1)).toEqual([expect.stringMatching(/scripts\/sidecar$/), '--slot', '2', 'status'])
  const internal = await $.tool.call({ tool: TOOL, args: ['push-gate'] })
  expect(internal.deny).toMatch(/hook entry/)
})

test('invalid global options are refused before announcing or creating a job', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const [args, deny] of [
    [['--slot', '5', '--fresh', 'diff', '96ed7f18f6', '-'], '--fresh belongs to stop: use a new slot for a fresh conversation, or run "--slot N stop --fresh" first'],
    [['--force', 'diff', 'HEAD'], '--force belongs to stop: use "--slot N stop --force" to stop a running request'],
    [['--unknown', 'value', 'diff', 'HEAD'], '--unknown is not supported'],
    [['--model'], '--model needs a value'],
    [['--slot', 'abc', 'diff', 'HEAD'], '--slot takes a number'],
    [['--role', 'bogus', 'ask', 'x'], '--role must be one of reviewer, adversarial-reviewer, implementer, researcher, explorer'],
    [['--agent', 'gpt', 'ask', 'x'], '--agent must be pi or claude'],
    [['--slot', '2', '--model', '--thinking', 'high', 'ask', 'x'], 'high is not a sidecar command'],
    [['--machine', '--slot', '5', 'diff', 'HEAD'], '5 is not a sidecar command'],
  ] as const) {
    const reply = await $.tool.call({ tool: TOOL, args: [...args] })
    expect(reply.deny).toBe(deny)
    expect(reply.result).toBe(undefined)
  }
  expect(s.runs).toEqual([])
  expect(Object.keys(s.files)).toEqual([])
})

test('invalid plan stdin calls are refused before announcing or creating a job', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const [args, input] of [
    [['--slot', '2', '--role', 'reviewer', 'plan', '-'], 'Review the plan at p.md. Check its assumptions.'],
    [['plan', '-'], undefined],
    [['plan'], undefined],
    [['plan', ''], undefined],
    [['plan', 'p.md'], 'Check assumptions'],
    [['plan', 'p.md'], ''],
  ] as const) {
    const reply = await $.tool.call({ tool: TOOL, args: [...args], ...(input === undefined ? {} : { input }) })
    expect(reply.deny).toMatch(/plan FILE \[CONTEXT\]/)
    expect(reply.deny).toMatch(/put the review context in args, not input/)
    expect(reply.deny).not.toMatch(/ask/)
    expect(reply.result).toBe(undefined)
  }
  expect(s.runs).toEqual([])
  expect(Object.keys(s.files)).toEqual([])
})

test('a global option value starting with -- still starts a job', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const args = ['--profile-file', '--x.json', 'ask', 'x']
  const reply = await $.tool.call({ tool: TOOL, args })
  expect(reply.deny).toBe(undefined)
  expect(reply.result).toMatch(/^Started job/)
  expect(s.runs.at(-1)!.slice(-args.length)).toEqual(args)
})

test('plan file and context arguments and ask stdin still start jobs', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const plan = await $.tool.call({ tool: TOOL, args: ['--slot', '2', '--role', 'reviewer', 'plan', 'p.md', 'Check assumptions'] })
  expect(plan.result).toMatch(/^Started job/)
  expect(s.runs.at(-1)!.slice(-3)).toEqual(['plan', 'p.md', 'Check assumptions'])
  const ask = await $.tool.call({ tool: TOOL, args: ['ask', '-'], input: 'Review p.md and check assumptions' })
  expect(ask.result).toMatch(/^Started job/)
  expect(Object.values(s.files)).toContain('Review p.md and check assumptions')
})

test('Bash launches of job commands are refused; other launcher and unrelated commands run', async ($, on) => {
  setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const command of [
    '"${CLAUDE_PLUGIN_ROOT}/scripts/sidecar" --slot 2 ask "Fix it" &',
    'cd ../wt && ~/p/scripts/sidecar --slot 4 --role implementer ask --accept x y',
    'sidecar answer yes',
    'sidecar --slot 2 \\\n ask x',
    "bash -c 'sidecar --slot 3 diff main'",
    'if true; then sidecar ask x; fi',
    'for s in 2 3; do sidecar --slot $s ask x; done',
    'echo "$(sidecar ask x)"',
    'x=`sidecar plan p.md`',
    '>out 2>&1 sidecar ask x',
    'timeout 600 env A=1 sidecar ask x',
    'cat <<EOF\n$(sidecar ask x)\nEOF',
    'cat <<EOF\n$(\nsidecar ask x\n)\nEOF',
    "printf '%s\\n' 'example <<EOF'\nsidecar ask x",
    'echo "$(echo "nested" && sidecar ask x)"',
    'echo "$(echo foo # don\'t (\n)"; sidecar ask x',
    'echo `echo "\\$(sidecar ask x)"`',
    '0<<EOF sidecar ask x\ninput\nEOF',
  ]) expect((await $.tool.call({ tool: 'Bash', command })).deny).toMatch(/mcp__claude-sidecar__sidecar/)
  for (const command of [
    '"${CLAUDE_PLUGIN_ROOT}/scripts/sidecar" --slot 2 status',
    'git commit -m "sidecar ask now a tool"',
    'ls sidecar; echo sidecar ask # sidecar ask',
    'ls 2>&1 | grep sidecar',
    "python3 - <<'EOF'\nrun(\"bash -c 'sidecar ask x'\")\nsidecar ask x\nEOF\necho done",
    'cat <<-EOF\n\tsidecar ask x\n\tEOF',
    "printf '%s\\n' '$(sidecar ask x)'",
    '# $(sidecar ask x)\nprintf ok',
  ])
    expect((await $.tool.call({ tool: 'Bash', command })).deny).toBe(undefined)
})

test('outside Herdr there is no tool and Bash is untouched', async ($, on) => {
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('tool.call', () => ({ result: 'ran' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'sidecar ask x' })).deny).toBe(undefined)
})

test('orphaned requests are looked for every minute while a request over a minute old shows as running', async ($, on) => {
  const s = setup(on)
  const request = '/fake-home/.cache/claude-sidecar/sc-pane-1-2.request.json'
  const started = Date.UTC(2026, 10, 12, 9, 0, 0) / 1000
  const checks = () => s.runs.filter(argv => argv.at(-1) === 'finish-orphans').length
  s.files[request] = JSON.stringify({ id: '20261112-090000-ask-sc-pane-1-2.x', started })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await s.clock.advance(57000)
  expect(checks()).toBe(0)
  await s.clock.advance(3000)
  expect(checks()).toBe(1)
  await s.clock.advance(60000)
  expect(checks()).toBe(2)
  s.files[request] = JSON.stringify({ id: '20261112-090000-ask-sc-pane-1-2.x', started, finished: started + 120 })
  await s.clock.advance(180000)
  expect(checks()).toBe(2)
})

test('a running sidecar\'s messages arrive at once and in order, each delivered once and before its report', async ($, on) => {
  const s = setup(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, args: ['ask', 'x'] })
  const id = Object.keys(s.files).find(path => path.endsWith('.json'))!.slice(DIR.length + 1, -'.json'.length)
  expect(JSON.parse(s.files[`${DIR}/${id}.json`]!).messages).toBe(true)
  s.files[`${DIR}/message-0000000001-aaaaaaaa.txt`] = 'Contract ready\n'
  s.files[`${DIR}/message-0000000002-aaaaaaaa.txt.tmp`] = 'half'
  await s.clock.advance(3000)
  expect(s.submitted).toEqual(['Contract ready'])
  await $.turn.start({ text: 'go', turnId: 't1' })
  s.files[`${DIR}/message-0000000002-aaaaaaaa.txt`] = 'Schema changed\n'
  s.finish(0, 'report body\n')
  await s.clock.advance(3000)
  const main = await $.tool.call({ tool: 'Read', file_path: 'a' })
  expect(main.context?.length).toBe(2)
  expect(main.context?.[0]).toBe('Schema changed')
  expect(main.context?.[1]).toMatch(/exited 0[\s\S]*report body/)
  await s.clock.advance(30000)
  expect(s.submitted.length).toBe(1)
})

test('a message is marked only once Claude has it, and one that cannot be read is tried again', async ($, on) => {
  const path = `${DIR}/message-0000000001-aaaaaaaa`
  let unreadable = 1
  let busy = true
  const marked: boolean[] = []
  const s = setup(on, {
    read: file => file === `${path}.txt` && unreadable-- > 0,
    submit: () => {
      marked.push(`${path}.delivered` in s.files)
      return busy ? 'busy' : undefined
    },
  })
  s.files[`${path}.txt`] = 'Contract ready\n'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(marked).toEqual([])
  await s.clock.advance(3000)
  expect(marked).toEqual([false])
  expect(`${path}.delivered` in s.files).toBe(false)
  busy = false
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: false, reason: 'completed' })
  await s.clock.advance(0)
  expect(marked).toEqual([false, false])
  expect(s.submitted).toEqual(['Contract ready'])
  expect(`${path}.delivered` in s.files).toBe(true)
})

test('a message whose marker could not be written is marked later, not delivered again after a reload', async ($, on) => {
  const path = `${DIR}/message-0000000001-aaaaaaaa`
  let full = 3
  const s = setup(on, { write: file => file === `${path}.delivered` && full-- > 0 })
  s.files[`${path}.txt`] = 'Contract ready\n'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await s.clock.advance(12000)
  expect(`${path}.delivered` in s.files).toBe(true)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await s.clock.advance(12000)
  expect(s.submitted).toEqual(['Contract ready'])
})

test("a job this conversation started under another owner's name is delivered once it finishes", async ($, on) => {
  const other = '/fake-home/.cache/claude-sidecar/jobs/sc-hc-t1'
  const id = '20261112085900-42-ask-a991dc2d'
  const s = setup(on, { strays: `${other}/${id}.json\n` })
  on('session.info', () => ({ value: { transcriptPath: '/fake-home/t.jsonl' } }))
  s.files[`${other}/${id}.json`] = '{"argv":["ask"],"started":1,"beats":true}'
  s.files[`${other}/${id}.alive`] = ''
  // Another session's job there stays untouched.
  s.files[`${other}/20261112085900-1-ask-bbbbbbbb.json`] = '{"argv":["ask"],"started":1}'
  s.files[`${other}/20261112085900-1-ask-bbbbbbbb.done`] = '{"code":0,"finished":1}'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(s.submitted).toEqual([])
  s.files[`${other}/${id}.out`] = 'the report\n'
  s.files[`${other}/${id}.done`] = '{"code":0,"finished":2}'
  // Another session took it for its own.
  s.files[`${other}/${id}.delivered`] = '1\n'
  await s.clock.advance(3000)
  expect(s.submitted.length).toBe(1)
  expect(s.submitted[0]).toMatch(`Sidecar job ${id} exited 0`)
  expect(s.submitted[0]).toMatch(`Output (${other}/${id}.out):\nthe report`)
  expect(`${DIR}/${id}.delivered` in s.files).toBe(true)
  // Back in that terminal, the conversation finds it delivered.
  expect(s.files[`${other}/${id}.delivered`]).not.toBe('1\n')
  await s.clock.advance(30000)
  expect(s.submitted.length).toBe(1)
})

test('a quiet steer recovered in another terminal still delivers its question', async ($, on) => {
	const other = '/fake-home/.cache/claude-sidecar/jobs/sc-hc-t1'
	const id = '20261112085900-42-steer-a991dc2d'
	const s = setup(on, { quiet: true, strays: `${other}/${id}.json\n` })
	on('session.info', () => ({ value: { transcriptPath: '/fake-home/t.jsonl' } }))
	s.files[`${other}/${id}.json`] = JSON.stringify({ argv: ['steer', 'redirect'], started: 1, quietQueued: true })
	s.files[`${other}/${id}.done`] = '{"code":3,"finished":2}'
	s.files[`${other}/${id}.out`] = 'NEEDS_ANSWER: Which branch?'
	s.files[`${other}/${id}.err`] = ''
	await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
	expect(s.submitted.length).toBe(1)
	expect(s.submitted[0]).toMatch(/exited 3[\s\S]*Which branch/)
})

test('a recovered report that could not be handed over stays owed in both directories', async ($, on) => {
  const other = '/fake-home/.cache/claude-sidecar/jobs/sc-hc-t1'
  const id = '20261112085900-42-ask-a991dc2d'
  let refuse = true
  const s = setup(on, { strays: `${other}/${id}.json\n`, submit: () => (refuse ? 'busy' : undefined), write: path => path === `${other}/${id}.delivered` })
  on('session.info', () => ({ value: { transcriptPath: '/fake-home/t.jsonl' } }))
  s.files[`${other}/${id}.json`] = '{"argv":["ask"],"started":1}'
  s.files[`${other}/${id}.done`] = '{"code":0,"finished":1}'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(`${other}/${id}.delivered` in s.files).toBe(false)
  refuse = false
  await $.turn.start({ text: 'go', turnId: 't1' })
  const result = await $.tool.call({ tool: 'Read', file_path: 'a' })
  // The source marker cannot be written; the report still arrives.
  expect(result.context?.[0]).toMatch(`Sidecar job ${id} exited 0`)
})
