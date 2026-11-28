import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import type { ProviderUsage } from '../src/providers/common.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-quota-interface-'))
const plugin = await import('../src/index.js')

const member = { provider: 'claude', account: 'fixture-account', model: 'claude-opus-fixture' } as const
const usage: ProviderUsage = {
  supported: true,
  plan: 'private fixture',
  credits: { hasCredits: true, unlimited: false, balance: '3' },
  windows: [
    { kind: 'session', usedPercent: 20 },
    { kind: 'weekly', scope: 'Opus', usedPercent: 100 },
    { kind: 'weekly', scope: 'Sonnet', usedPercent: 90 },
  ],
}

test('given_cached_account_windows_when_read_then_only_applicable_observations_are_returned_without_fetching', async () => {
  let calls = 0
  const tracker = new PoolUsageTracker((provider, account) =>
    provider === member.provider && account === member.account ? async () => { calls++; return usage } : undefined)
  assert.deepEqual(tracker.readCachedQuota(member), { status: 'unknown' })
  assert.equal(calls, 0)
  await tracker.snapshotFor(member.provider, member.account)
  const snapshot = tracker.readCachedQuota(member)
  assert.equal(snapshot.status, 'fresh')
  if (snapshot.status !== 'fresh') assert.fail('expected cached windows')
  assert.deepEqual(snapshot.windows, [usage.windows![0], usage.windows![1]])
  assert.deepEqual(Object.keys(snapshot).sort(), ['fetchedAt', 'staleAt', 'status', 'windows'])
  assert.equal(tracker.readCachedQuota({ ...member, account: 'other-account' }).status, 'unknown')
  assert.equal(calls, 1)
})

test('given_expired_or_invalidated_windows_when_read_then_no_fresh_snapshot_is_reported', async () => {
  const tracker = new PoolUsageTracker(() => async () => usage)
  await tracker.snapshotFor(member.provider, member.account)
  tracker.expire(member.provider, member.account)
  assert.equal(tracker.readCachedQuota(member).status, 'stale')
  tracker.invalidate(member.provider, member.account)
  assert.equal(tracker.readCachedQuota(member).status, 'unknown')
})

test('given_a_window_reset_before_cache_expiry_when_read_then_freshness_ends_at_reset', async () => {
  const resetsAt = Date.now() + 60_000
  const tracker = new PoolUsageTracker(() => async () => ({
    supported: true, windows: [{ kind: 'session', usedPercent: 50, resetsAt }],
  }))
  await tracker.snapshotFor(member.provider, member.account)
  const snapshot = tracker.readCachedQuota(member)
  assert.equal(snapshot.status, 'fresh')
  if (snapshot.status !== 'fresh') assert.fail('expected fresh windows')
  assert.equal(snapshot.staleAt, resetsAt)
})

test('given_cached_quota_when_refresh_fails_then_the_reader_returns_stale_without_the_error', async () => {
  let refreshFailed = false
  const tracker = new PoolUsageTracker(() => async () => {
    if (refreshFailed) throw new Error('private upstream detail')
    return usage
  })
  await tracker.snapshotFor(member.provider, member.account)
  refreshFailed = true
  await tracker.snapshotFor(member.provider, member.account, true)
  assert.deepEqual(tracker.readCachedQuota(member), { status: 'stale' })
})

test('given_an_inflight_snapshot_when_account_is_invalidated_then_its_late_result_does_not_republish_quota', async () => {
  const deferred = Promise.withResolvers<ProviderUsage>()
  const tracker = new PoolUsageTracker(() => () => deferred.promise)
  const reading = tracker.snapshotFor(member.provider, member.account)
  tracker.invalidate(member.provider, member.account)
  deferred.resolve(usage)
  await reading
  assert.equal(tracker.readCachedQuota(member).status, 'unknown')
})

test('given_headless_plugin_without_accounts_or_web_when_mounted_then_host_can_read_unknown_quota', async () => {
  const ctx = new Context()
  ctx.provide('llm', { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) })
  const ready = Promise.withResolvers<import('../src/index.js').SubscriptionQuotaV1>()
  ctx.plugin(plugin, { providers: ['copilot'] })
  ctx.inject(['subscriptionQuotaV1'], child => { ready.resolve(child.subscriptionQuotaV1) })
  const quota = await ready.promise
  assert.equal(quota.version, 1)
  assert.deepEqual(quota.readCached({ provider: 'copilot', account: 'fixture-account', model: 'fixture-model' }), { status: 'unknown' })
})
