import { execFileSync } from 'node:child_process'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkerOptions } from 'node:worker_threads'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { zipSync } from 'fflate'
import { createMcpServer } from '../src/mcp'
import { registerTools, type GarminToolAccount } from '../src/tools'
import { GarminToolService, type GarminDataClient } from '../src/tool-service'
import * as splits from '../src/activity-splits'
import type { RuntimeAccount } from '../src/account-registry'
import type { Context } from '@deepseek-ai/cordis'

// Jest transforms the main thread only. Run the actual worker from source, even on a clean checkout.
jest.mock('node:worker_threads', () => {
  const { Worker } = jest.requireActual<typeof import('node:worker_threads')>('node:worker_threads')
  return {
    Worker: class extends Worker {
      constructor(path: string, options: WorkerOptions) {
        super(path, { ...options, execArgv: ['--require', require.resolve('tsx/cjs')] })
      }
    },
  }
})

// Encode locally with the ESM SDK outside Jest's CJS runtime. No login, shared fixtures or GPS files.
function fixture(withLaps = true) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { Encoder } from '@garmin/fitsdk'
    const encoder = new Encoder()
    if (!${withLaps}) encoder.writeMesg({ mesgNum: 18, totalDistance: 2000, totalTimerTime: 504 })
    else {
      encoder.writeMesg({ mesgNum: 19, totalDistance: 1000, totalTimerTime: 259.036,
        totalElapsedTime: 270, totalAscent: 10, totalDescent: 2, avgPower: 391, avgHeartRate: 142,
        startPositionLat: 1234567, endPositionLong: 7654321 })
      encoder.writeMesg({ mesgNum: 19, totalDistance: 1000, totalTimerTime: 244.779,
        totalAscent: 6, totalDescent: 6, avgPower: 389 })
    }
    process.stdout.write(Buffer.from(encoder.close()))
  `])
}

let validFit: Buffer
beforeAll(() => { validFit = fixture() })

const summary = {
  activityId: '42', distance: 2000, lapCount: 2, splitSummaries: [{ distance: 2000 }],
  fitSplits: { status: 'ok', laps: [{ lap: 99 }] },
}

function offlineService(bytes: Buffer, activityDetail: 'compact' | 'full' = 'compact') {
  const list = jest.fn<Promise<unknown[]>, [number, number]>().mockResolvedValue([summary])
  const download = jest.fn(async (id: number, dir: string) => {
    await writeFile(join(dir, id + '.zip'), zipSync({ 'nested/watch.fit': bytes }))
    return join(dir, 'untrusted-alternate.zip')
  })
  const provider = { getActivities: list, downloadOriginalActivityZip: download }
  const service = new GarminToolService(provider as unknown as GarminDataClient, {
    activityDetail, fitDownloadDir: '', accountRegion: 'cn', accountUsername: 'test@example.org',
  })
  return { service, download, list, provider }
}

it('reads a single full result once even with a lap count and split summaries', async () => {
  const { service, download, list } = offlineService(validFit)
  const [row] = await service.getActivities({ detail: 'full', limit: 1, offset: 3 })
  expect(list).toHaveBeenCalledWith(3, 1)
  expect(download).toHaveBeenCalledTimes(1)
  expect(download).toHaveBeenCalledWith(42, expect.any(String))
  expect(row).toMatchObject({
    id: '42', splitSummaries: summary.splitSummaries,
    fitSplits: { status: 'ok', source: 'fit', activityId: 42, laps: [
      { lap: 1, pacePerKm: '4:19' }, { lap: 2, pacePerKm: '4:05' },
    ] },
  })
  expect(JSON.stringify(row)).not.toMatch(/1234567|7654321|example.org|\.zip/i)
  await expect(stat(download.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reports no_laps for a session-only FIT and still rejects explicit requests for missing laps', async () => {
  const { service, download } = offlineService(fixture(false), 'full')
  await expect(service.getActivities({ limit: 1 })).resolves.toMatchObject([
    { distanceMeters: 2000, fitSplits: { status: 'no_laps' } },
  ])
  await expect(service.getActivitySplits({ activityId: 42 })).rejects.toBeInstanceOf(splits.NoLapRecordsError)
  await expect(stat(download.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' })
  expect(download).toHaveBeenCalledTimes(2)
  await expect(stat(download.mock.calls[1][1])).rejects.toMatchObject({ code: 'ENOENT' })
})

it('decodes the actual ZIP and FIT on demand, preserving power and elevation without coordinates or export', async () => {
  const { service, download } = offlineService(validFit)
  const result = await service.getActivitySplits({ activityId: 42, ranges: [{ fromLap: 1, toLap: 2 }] })
  expect(download).toHaveBeenCalledTimes(1)
  expect(result.laps).toMatchObject([
    { pacePerKm: '4:19', elapsedSeconds: 270, ascentMeters: 10, descentMeters: 2, averagePowerWatts: 391 },
    { pacePerKm: '4:05', ascentMeters: 6, descentMeters: 6, averagePowerWatts: 389 },
  ])
  expect(result.ranges[0]).toMatchObject({ timerSeconds: 503.815, ascentMeters: 16, descentMeters: 8 })
  expect(JSON.stringify(result)).not.toMatch(/1234567|7654321|position|latitude|longitude|example.org|\.zip/i)
  await expect(stat(download.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects invalid input before downloading and discards a bad CRC instead of returning partial laps', async () => {
  const bytes = Buffer.from(validFit)
  bytes[bytes.length - 1] ^= 1
  const { service, download } = offlineService(bytes)
  await expect(service.getActivitySplits({ activityId: 42, ranges: [{ fromLap: 0, toLap: 1 }] }))
    .rejects.toThrow('ranges')
  expect(download).not.toHaveBeenCalled()
  await expect(service.getActivitySplits({ activityId: 42 })).rejects.toThrow('CRC')
  const [row] = await service.getActivities({ limit: 1, detail: 'full' })
  expect(row.fitSplits).toEqual({ status: 'failed', message: expect.any(String) })
  expect(row.distanceMeters).toBe(2000)
  await expect(stat(download.mock.calls[1][1])).rejects.toMatchObject({ code: 'ENOENT' })
  expect(download).toHaveBeenCalledTimes(2)
  await expect(stat(download.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' })
})

it('returns a range error from the decoder without truncating laps or leaving the archive behind', async () => {
  const { service, download } = offlineService(validFit)
  await expect(service.getActivitySplits({
    activityId: 42, ranges: [{ fromLap: 1, toLap: 3 }],
  })).rejects.toThrow('exceeds the recorded lap count: 2')
  await expect(stat(download.mock.calls[0][1])).rejects.toMatchObject({ code: 'ENOENT' })
})

it('exposes laps through MCP and reports a failed FIT as a usable summary without private errors', async () => {
  const { service, download, list } = offlineService(validFit, 'full')
  list.mockResolvedValue([{ activityId: 73, distance: 2000 }])
  const server = createMcpServer(service)
  const client = new Client({ name: 'offline-lap-review', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  const name = 'get_garmin_activities'
  async function query() {
    const result = await client.callTool({ name, arguments: { limit: 1 } })
    expect(result.isError).not.toBe(true)
    const [block] = result.content as Array<{ type: string; text: string }>
    expect(block.type).toBe('text')
    expect(block.text).not.toMatch(/1234567|7654321|private URL|example.org|\.zip/i)
    return JSON.parse(block.text)
  }
  try {
    const { tools } = await client.listTools()
    const activities = tools.find(tool => tool.name === name)
    expect(activities?.description).toContain('get_garmin_activity_splits')
    expect(activities?.description).toContain('limit=1')
    expect(client.getInstructions()).toContain('fitSplits.laps')
    expect(list).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(await query()).toMatchObject([{
      id: 73, fitSplits: { status: 'ok', activityId: 73, laps: [
        { lap: 1, pacePerKm: '4:19', averageHeartRate: 142 }, { lap: 2, pacePerKm: '4:05' },
      ] },
    }])
    expect(download).toHaveBeenCalledTimes(1)
    download.mockRejectedValueOnce(new Error('private URL for test@example.org'))
    expect(await query()).toMatchObject([{ id: 73, distanceMeters: 2000, fitSplits: { status: 'failed' } }])
    expect(download).toHaveBeenCalledTimes(2)
    await expect(stat(download.mock.calls[1][1])).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await client.close()
    await server.close()
  }
})

it('renders the full review for Harness and reads just the chosen activity after a list query', async () => {
  const { provider, download } = offlineService(validFit)
  type Tool = {
    name: string
    execute(args: object): Promise<unknown>
    output: { render(args: object, value: unknown): Array<{ text: string }> }
  }
  const tools = new Map<string, Tool>()
  const context = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    logger: { info: jest.fn() },
  } as unknown as Parameters<typeof registerTools>[0]
  registerTools(context, [{
    accountId: 'offline', region: 'cn', slot: 1, configured: true,
    client: provider as unknown as GarminToolAccount['client'],
    config: {
      username: 'test@example.org', region: 'cn', cacheTtl: 0,
      logLevel: 'error', activityDetail: 'compact', fitDownloadDir: '',
    },
  }])
  async function call(name: string, args: object) {
    const tool = tools.get(name)!
    const [block] = tool.output.render(args, await tool.execute(args))
    expect(block.text).not.toMatch(/1234567|7654321|example.org|\.zip/i)
    return JSON.parse(block.text)
  }
  const [selected] = await call('get_garmin_activities', { limit: 5, detail: 'full' })
  expect(selected).not.toHaveProperty('fitSplits')
  expect(download).not.toHaveBeenCalled()
  const report = await call('get_garmin_activity_splits', {
    activityId: Number(selected.id), ranges: [{ fromLap: 1, toLap: 2 }],
  })
  expect(report.ranges).toMatchObject([{ distanceMeters: 2000, pacePerKm: '4:12' }])
  expect(download).toHaveBeenCalledTimes(1)
  const [review] = await call('get_garmin_activities', { limit: 1, detail: 'full' })
  expect(review.fitSplits).toMatchObject({ status: 'ok', laps: report.laps, total: report.total })
  expect(download).toHaveBeenCalledTimes(2)
})

it.each([
  ['get_garmin_activities', { limit: 1 }, 'replace'],
  ['get_garmin_activity_splits', { activityId: 42 }, 'remove'],
] as const)('discards %s results if the account changes during local decoding', async (name, args, change) => {
  const { provider, download } = offlineService(validFit)
  const accounts: RuntimeAccount[] = [{
    accountId: 'runner', alias: 'runner', region: 'cn', slot: 1, configured: true, revision: 'v1',
    client: provider as unknown as RuntimeAccount['client'],
    config: { username: '', region: 'cn', cacheTtl: 0, logLevel: 'error', activityDetail: 'full', fitDownloadDir: '' },
  }]
  let notify: () => void
  type Tool = { name: string; execute(args: object): Promise<unknown> }
  const tools = new Map<string, Tool>()
  registerTools({
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    logger: { info: jest.fn() },
    effect: (setup: () => unknown) => setup(),
  } as unknown as Context, {
    ready: async () => {},
    list: () => accounts,
    subscribe: listener => { notify = listener; return () => {} },
  })
  const decode = jest.spyOn(splits, 'decodeActivitySplits').mockImplementationOnce(async () => {
    if (change === 'remove') accounts.pop()
    else accounts[0] = { ...accounts[0], revision: 'v2' }
    notify()
    return splits.summarizeLaps([{ totalDistance: 1000, totalTimerTime: 300 }])
  })
  try {
    const response = await tools.get(name)!.execute(args)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
    expect(response).toEqual({ error: true, message: expect.stringContaining('account configuration changed') })
  } finally {
    decode.mockRestore()
  }
})
