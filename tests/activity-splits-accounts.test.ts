import type { Context } from '@deepseek-ai/cordis'
import { registerTools, type GarminToolAccount } from '../src/tools'
import { GarminAccountChangedError } from '../src/utils/errors'

type Tool = { name: string; execute(args: Record<string, unknown>): Promise<unknown> }

function setup() {
  const tools = new Map<string, Tool>()
  const accounts: GarminToolAccount[] = []
  function add(accountId: string, provider: 'connect-web' | 'personal') {
    const client = {
      getActivities: jest.fn().mockResolvedValue([{ activityId: 42, activityName: accountId }]),
      downloadOriginalActivityZip: jest.fn().mockRejectedValue(new Error('offline')),
    }
    accounts.push({
      accountId, slot: accounts.length + 1, configured: true, region: 'cn',
      client: client as unknown as GarminToolAccount['client'],
      config: {
        provider, username: '', region: 'cn', cacheTtl: 0, logLevel: 'error',
        activityDetail: 'full', fitDownloadDir: '',
      },
    })
    return client
  }
  const web = add('runner', 'connect-web')
  const personal = add('cyclist', 'personal')
  registerTools({
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    logger: { info: jest.fn() },
  } as unknown as Context, accounts)
  return {
    web, personal,
    list: tools.get('get_garmin_activities')!,
    splits: tools.get('get_garmin_activity_splits')!,
  }
}

it('rejects missing, ambiguous and unknown accounts before any list or FIT request', async () => {
  const { web, personal, list, splits } = setup()
  for (const account of [undefined, 'cn', 'unknown']) {
    await expect(list.execute({ account, limit: 1 })).resolves.toMatchObject({ error: true })
    await expect(splits.execute({ account, activityId: 42 })).resolves.toMatchObject({ error: true })
  }
  for (const client of [web, personal]) {
    expect(client.getActivities).not.toHaveBeenCalled()
    expect(client.downloadOriginalActivityZip).not.toHaveBeenCalled()
  }
})

it('keeps a Personal review and its automatic FIT download on the selected account', async () => {
  const { web, personal, list } = setup()
  await expect(list.execute({ account: 'cyclist', limit: 1, offset: 2 })).resolves.toMatchObject([
    { id: 42, name: 'cyclist', fitSplits: { status: 'failed' } },
  ])
  expect(personal.getActivities).toHaveBeenCalledWith(2, 1)
  expect(personal.downloadOriginalActivityZip).toHaveBeenCalledTimes(1)
  expect(personal.downloadOriginalActivityZip).toHaveBeenCalledWith(42, expect.any(String))
  expect(web.getActivities).not.toHaveBeenCalled()
  expect(web.downloadOriginalActivityZip).not.toHaveBeenCalled()
})

it('fetches only the selected FIT after choosing an activity from a list', async () => {
  const { web, personal, list, splits } = setup()
  await expect(list.execute({ account: 'runner', limit: 5 })).resolves.toMatchObject([
    { id: 42, name: 'runner' },
  ])
  expect(web.downloadOriginalActivityZip).not.toHaveBeenCalled()
  await expect(splits.execute({ account: 'runner', activityId: 42 })).resolves.toMatchObject({ error: true })
  expect(web.getActivities).toHaveBeenCalledTimes(1)
  expect(web.downloadOriginalActivityZip).toHaveBeenCalledWith(42, expect.any(String))
  expect(personal.getActivities).not.toHaveBeenCalled()
  expect(personal.downloadOriginalActivityZip).not.toHaveBeenCalled()
})

it('isolates concurrent downloads with identical activity IDs when one account changes', async () => {
  const { web, personal, list } = setup()
  web.downloadOriginalActivityZip.mockRejectedValueOnce(new GarminAccountChangedError('Account changed'))
  const [runner, cyclist] = await Promise.all([
    list.execute({ account: 'runner', limit: 1 }),
    list.execute({ account: 'cyclist', limit: 1 }),
  ])
  expect(runner).toEqual({ error: true, message: 'Account changed' })
  expect(cyclist).toMatchObject([{ id: 42, name: 'cyclist', fitSplits: { status: 'failed' } }])
  const directories = [web, personal].map(client => {
    expect(client.downloadOriginalActivityZip).toHaveBeenCalledTimes(1)
    expect(client.downloadOriginalActivityZip).toHaveBeenCalledWith(42, expect.any(String))
    return client.downloadOriginalActivityZip.mock.calls[0][1]
  })
  expect(directories[0]).not.toEqual(directories[1])
})
